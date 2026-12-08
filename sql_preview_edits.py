"""人が確認したプレビュー差分だけを、既存表へ原子的に反映する。"""

from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, time, timezone
from decimal import Decimal, InvalidOperation, localcontext
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
from threading import Lock
import time as clock
from typing import Any, Literal
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.dialects import mssql

from config import IDENTIFIER
from generation import GenerationError, generate_record, resolve
from preset_editor import clean_secrets


COOKIE = "factory_preview_edit_session"
PREVIEW_SECONDS = 30 * 60
PLAN_SECONDS = 120
MAX_PENDING = 64
MAX_BYTES = 128 * 1024
MAX_EDIT_ROWS = 100
# アプリ自身が管理する予約名。一般列の id / record_key は実主キー等でなければ許可する。
INTERNAL_COLUMNS = frozenset({
    "runid", "runkey", "jobid", "historyid", "internalid", "systemid",
    "connectionid", "connectionrevision", "profileid", "profilerevision",
})
PRIVATE_COLUMN = re.compile(
    r"password|passwd|credential|secret|token|privatekey|apikey|accesskey|"
    r"connectionstring|authorization|sessionid|cookie",
    re.IGNORECASE,
)


class EditRequest(BaseModel):
    """追加キーを黙って無視せず、操作パラメータの誤りを拒否する。"""

    model_config = ConfigDict(extra="forbid")


class BaselineRequest(EditRequest):
    preview_token: str = Field(min_length=32, max_length=64)


class ChangedRow(EditRequest):
    id: str = Field(min_length=1, max_length=16)
    changes: dict[str, Any] = Field(min_length=1, max_length=100)


class PlanRequest(EditRequest):
    baseline_token: str = Field(min_length=32, max_length=64)
    mode: Literal["update", "upsert"]
    rows: list[ChangedRow] = Field(min_length=1, max_length=MAX_EDIT_ROWS)


class WriteRequest(EditRequest):
    token: str = Field(min_length=32, max_length=64)


@dataclass
class Preview:
    spec: Any
    profile_revision: int
    records: dict
    fields: dict
    keys: tuple[str, ...]


@dataclass
class Baseline:
    preview: Preview
    mapping: dict
    meta: dict
    database: str
    schema: str
    table: str
    signature: tuple
    rows: dict
    columns: dict


@dataclass
class Plan:
    baseline: Baseline
    operation: str
    mutations: dict
    summary: dict


class EditConflict(Exception):
    """比較した状態が一致しないため、一切コミットしない。"""

    def __init__(self, reason, row_id=None):
        self.reason = reason
        self.row_id = row_id


def fail(status, message):
    """運転環境の例外本文やデータを、HTTPエラーに含めない。"""
    raise HTTPException(status, message)


def compact(value):
    """サイズ計測および厳密な型の比較に、共通のJSON形式を使用する。"""
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode()


@dataclass(frozen=True)
class JsonText:
    """DBのJSON列へ丸めずに渡す検証済みテキスト。"""

    text: str
    mode: str
    fallback: Any = None


def json_text(value):
    """有限のJSONを桁落ちなしで検証し、重複キーと機微名を拒否する。"""
    if not isinstance(value, str) or len(value.encode()) > MAX_BYTES:
        raise ValueError

    def finite(number):
        raise ValueError

    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs) or any(
            PRIVATE_COLUMN.search(re.sub(r"[^a-z0-9]", "", key.lower()))
            for key in result
        ):
            raise ValueError
        return result

    parsed = json.loads(
        value, parse_float=Decimal, parse_constant=finite, object_pairs_hook=unique
    )
    if clean_secrets(parsed) != parsed:
        raise ValueError
    return parsed


def safe_json_numbers(value):
    """浮動小数の独自実装を持つDBでは、正確に往復できない値を先に拒否する。"""
    if isinstance(value, Decimal):
        converted = float(value)
        if (
            not math.isfinite(converted)
            or Decimal.from_float(converted) != value
            or Decimal(str(converted)) != value
        ):
            raise ValueError
        return converted
    if type(value) is int and abs(value) > 2**53 - 1:
        raise ValueError
    if isinstance(value, dict):
        return {key: safe_json_numbers(item) for key, item in value.items()}
    if isinstance(value, list):
        return [safe_json_numbers(item) for item in value]
    return value


def precise_json_numbers(value):
    """PostgreSQL JSONBの数値範囲とアプリ側のサイズ上限内に収める。"""
    if isinstance(value, Decimal) and (
        abs(value.adjusted()) > 10000 or abs(value.as_tuple().exponent) > 10000
    ):
        raise ValueError
    if isinstance(value, (dict, list)):
        for item in value.values() if isinstance(value, dict) else value:
            precise_json_numbers(item)


def generated_json_text(value):
    """生成値をAPI用のJSONテキストへ変換する。SQL NULLは別に維持する。"""
    return None if value is None else compact(value).decode()


def screen_value(value):
    """整数と小数をJavaScriptが丸めない形式にし、日時はUTCへ正規化する。"""
    if isinstance(value, datetime):
        aware = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value
        return aware.astimezone(timezone.utc).isoformat()
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, (UUID, Decimal)) or type(value) is int:
        return str(value)
    return value


def snapshot_hash(row):
    """全列の比較証跡を得る。非表示列の値そのものは保持しない。"""

    def part(value):
        if isinstance(value, (bytes, bytearray, memoryview)):
            return ["bytes", hashlib.sha256(value).hexdigest()]
        if isinstance(value, dict):
            return ["object", {key: part(item) for key, item in value.items()}]
        if isinstance(value, (tuple, list)):
            return ["array", [part(item) for item in value]]
        return [type(value).__name__, screen_value(value)]

    if row is None:
        return None
    return hashlib.sha256(compact(part(dict(row)))).hexdigest()


def edit_type(field, column=None):
    """生成型を尊重し、実列から判別できる型はより具体的に扱う。"""
    t = column.type if column is not None else None
    if isinstance(t, sa.Enum) or field.generator == "choice":
        return "choice"
    if isinstance(t, sa.DateTime) or field.data_type == "datetime":
        return "datetime"
    if isinstance(t, sa.Date):
        return "date"
    if isinstance(t, sa.Time):
        return "time"
    if isinstance(t, sa.Uuid) or field.generator == "uuid":
        return "uuid"
    if isinstance(t, sa.JSON) or field.data_type == "json":
        return "json"
    if isinstance(t, sa.Boolean) or field.data_type == "boolean":
        return "boolean"
    if isinstance(t, sa.Integer):
        return "integer"
    if isinstance(t, sa.Float):
        return "number"
    if isinstance(t, sa.Numeric):
        return "decimal"
    return field.data_type


def locked_reason(name, primary, column=None):
    """実際の主キー・自動生成列と、機微情報を保護する。"""
    if primary:
        return "主キーのため変更できません"
    flat = re.sub(r"[^a-z0-9]", "", name.casefold())
    if flat in INTERNAL_COLUMNS:
        return "内部管理列のため変更できません"
    if PRIVATE_COLUMN.search(flat):
        return "機微情報のため表示・変更できません"
    if column is not None and (
        column.identity is not None
        or column.computed is not None
        or isinstance(column.type, mssql.TIMESTAMP)
        or not isinstance(
            column.type,
            (
                sa.String,
                sa.Integer,
                sa.Numeric,
                sa.Float,
                sa.Boolean,
                sa.DateTime,
                sa.Date,
                sa.Time,
                sa.JSON,
                sa.Uuid,
            ),
        )
    ):
        return "自動生成または未対応の実列のため変更できません"
    return None


def descriptor(field, spec, column=None):
    """編集UI用の型と制約を返し、接続設定やDBの機微情報を含めない。"""
    key = field.name
    primary = field.primary_key
    kind = edit_type(field, column)
    reason = locked_reason(key, primary, column)
    if column is not None and not reason:
        reason = locked_reason(column.name, primary, column)
    public = {
        "key": key,
        "type": kind,
        "primary_key": primary,
        "locked": bool(reason),
        "nullable": not primary and (column is None or column.nullable),
        "reason": reason,
    }
    if column is not None and kind == "decimal" and not reason:
        precision, scale = decimal_layout(field, column.type)
        if not 0 <= scale <= precision <= 100:
            public.update(locked=True, reason="この固定小数の精度・小数桁数は編集対象外です")
        else:
            public.update(precision=precision, scale=scale)
    if kind == "choice" and not reason:
        values = (
            resolve(field.choices, spec.parameters)
            if field.generator == "choice"
            else []
        )
        if column is not None and isinstance(column.type, sa.Enum):
            values = (
                [v for v in values if v in column.type.enums]
                if field.generator == "choice"
                else column.type.enums
            )
        if (
            not isinstance(values, list)
            or len(compact(values)) > MAX_BYTES
            or compact(clean_secrets(values)) != compact(values)
        ):
            public.update(locked=True, reason="選択肢の安全な表示範囲を超えています")
        else:
            public["choices"] = values
    return public


def decimal_layout(field, db_type):
    """実際のDB列を優先し、宣言のない桁数だけ生成列定義を使う。"""
    precision = getattr(db_type, "precision", None) or field.precision
    scale = getattr(db_type, "scale", None)
    return precision, field.scale if scale is None else scale


def same_value(before, after, kind):
    """精度を落とさず、DBへ書く前に同値の変更を除外する。"""
    if before is None or after is None:
        return before is after
    if kind in {"decimal", "number", "integer"}:
        return Decimal(str(before)) == Decimal(str(after))
    if kind == "datetime":
        def stamp(value):
            parsed = datetime.fromisoformat(value)
            return parsed if parsed.utcoffset() is not None else parsed.replace(tzinfo=timezone.utc)
        return stamp(before) == stamp(after)
    if kind == "time":
        return time.fromisoformat(before) == time.fromisoformat(after)
    if kind == "json":
        def compare(a, b):
            # PythonのTrue == 1はJSONの型として異なる。
            numeric = (int, Decimal)
            if type(a) in numeric and type(b) in numeric:
                return a == b
            if type(a) is not type(b):
                return False
            if isinstance(a, dict):
                return a.keys() == b.keys() and all(compare(a[k], b[k]) for k in a)
            if isinstance(a, list):
                return len(a) == len(b) and all(compare(x, y) for x, y in zip(a, b))
            return a == b
        return compare(json_text(before), json_text(after))
    return compact(before) == compact(after)


# 実DBのCHECKから単一列と数値リテラルの比較だけを読み取る。
# 関数、キャスト、OR、式や文字列は評価せず、DB内の制約に任せる。
_CHECK_IDENTIFIER = r'[A-Za-z_][A-Za-z_0-9]*'
_CHECK_NAME = rf'(?:{_CHECK_IDENTIFIER}|"{_CHECK_IDENTIFIER}"|\[{_CHECK_IDENTIFIER}\]|\x60{_CHECK_IDENTIFIER}\x60)'
_CHECK_NUMBER = r'([+-]?[0-9]{1,80}(?:\.[0-9]{1,80})?)'
_CHECK_DIRECT = re.compile(rf'({_CHECK_NAME})\s*(>=|<=|>|<)\s*{_CHECK_NUMBER}')
_CHECK_REVERSE = re.compile(rf'{_CHECK_NUMBER}\s*(>=|<=|>|<)\s*({_CHECK_NAME})')
_CHECK_BETWEEN = re.compile(
    rf'({_CHECK_NAME})\s+BETWEEN\s+{_CHECK_NUMBER}\s+AND\s+{_CHECK_NUMBER}', re.IGNORECASE
)


def checked_numeric_bounds(column_name, checks):
    """反映済みの単純CHECKのうち、同じ列への最も厳しい上下限を返す。"""
    def is_same(name):
        if name[0] in '"[\x60':
            return name[1:-1] == column_name
        return name.casefold() == column_name.casefold()

    def intersect(result, direction, operator, number):
        val = Decimal(number)
        inclusive = len(operator) == 2
        current = result.get(direction)
        if current is None or (
            val > current[0] if direction == "minimum" else val < current[0]
        ) or (val == current[0] and not inclusive):
            result[direction] = (val, inclusive)

    limits = {}
    for check in checks:
        if len(check) > 1024:
            continue
        # 反映時にDBが比較式全体や数値を括弧で囲む場合がある。
        flat = re.sub(r'\(\s*([+-]?[0-9]+(?:\.[0-9]+)?)\s*\)', r'\1', check).strip()
        between = _CHECK_BETWEEN.fullmatch(flat.strip('() ').strip())
        if between and is_same(between[1]):
            intersect(limits, "minimum", ">=", between[2])
            intersect(limits, "maximum", "<=", between[3])
            continue
        clauses = re.split(r'\s+AND\s+', flat, flags=re.IGNORECASE)
        found = []
        for clause in clauses:
            clause = clause.strip().strip('() ').strip()
            forward = _CHECK_DIRECT.fullmatch(clause)
            reverse = _CHECK_REVERSE.fullmatch(clause)
            if forward and is_same(forward[1]):
                found.append((forward[2], forward[3]))
            elif reverse and is_same(reverse[3]):
                flip = {'<': '>', '>': '<'}
                found.append((flip[reverse[2][0]] + reverse[2][1:], reverse[1]))
            else:
                found = []
                break
        for op, value in found:
            intersect(limits, "minimum" if op[0] == ">" else "maximum", op, value)
    public = {}
    for key, (value, inclusive) in limits.items():
        public[key] = str(value)
        public[key + "_inclusive"] = inclusive
    return public


def enforce_numeric_bounds(number, meta):
    """許可された実列の範囲から外れた値をDB実行前に拒否する。"""
    if "minimum" in meta and (
        number < Decimal(meta["minimum"])
        or number == Decimal(meta["minimum"]) and not meta["minimum_inclusive"]
    ):
        raise ValueError
    if "maximum" in meta and (
        number > Decimal(meta["maximum"])
        or number == Decimal(meta["maximum"]) and not meta["maximum_inclusive"]
    ):
        raise ValueError


def _typed(value, field, meta, column, dialect):
    """ブラウザー入力を型検査し、DBドライバーへ渡せる値だけに絞る。"""
    if value is None:
        if not meta["nullable"]:
            raise ValueError
        return None
    kind = meta["type"]
    t = column.type
    if kind == "choice":
        if not any(compact(value) == compact(opt) for opt in meta["choices"]):
            raise ValueError
        kind = field.data_type
    if kind == "boolean":
        if type(value) is not bool:
            raise ValueError
        return value
    if kind == "integer":
        if type(value) is not int and (
            not isinstance(value, str) or not re.fullmatch(r"[+-]?[0-9]{1,20}", value)
        ):
            raise ValueError
        number = int(value)
        if not -(2**63) <= number < 2**63:
            raise ValueError
        enforce_numeric_bounds(Decimal(number), meta)
        return number
    if kind in {"decimal", "number"}:
        if type(value) not in {str, int, float} or len(str(value)) > 100:
            raise ValueError
        number = Decimal(str(value))
        if not number.is_finite() or abs(number.adjusted()) > 300:
            raise ValueError
        if kind == "number":
            converted = float(number)
            if not math.isfinite(converted):
                raise ValueError
            # FLOATで実際にSQLへ送る値を検証する。
            enforce_numeric_bounds(Decimal(str(converted)), meta)
            return converted
        precision, scale = decimal_layout(field, t)
        with localcontext() as context:
            context.prec = 100
            quantized = number.quantize(Decimal(1).scaleb(-scale))
        if quantized != number or len(quantized.as_tuple().digits) > precision:
            raise ValueError
        enforce_numeric_bounds(quantized, meta)
        return quantized
    if kind == "json":
        parsed = json_text(value)
        if not isinstance(t, sa.JSON):
            limit = getattr(t, "length", None)
            if not isinstance(t, sa.String) or limit and len(value) > limit:
                raise ValueError
            return value
        if dialect == "sqlite":
            # SQLiteのJSON列の数値親和性は最上位の小数を丸めうる。
            if (
                isinstance(parsed, Decimal)
                or type(parsed) is int
                and not -(2**63) <= parsed < 2**63
            ):
                raise ValueError
            return JsonText(value, "sqlite")
        if dialect == "postgresql":
            precise_json_numbers(parsed)
            return JsonText(value, "postgresql")
        return JsonText(value, "driver", safe_json_numbers(parsed))
    if not isinstance(value, str):
        raise ValueError
    if kind == "datetime":
        dt = datetime.fromisoformat(value)
        if dt.utcoffset() is None:
            raise ValueError
        dt = dt.astimezone(timezone.utc)
        # 文字列列にはUTCのISO表記、日時列へは型に応じたUTC値を渡す。
        if isinstance(t, sa.String):
            value = dt.isoformat()
        elif isinstance(t, mssql.DATETIMEOFFSET):
            return dt.isoformat()
        elif isinstance(t, sa.DateTime):
            return dt if t.timezone else dt.replace(tzinfo=None)
        else:
            raise ValueError
    if kind == "date":
        return date.fromisoformat(value)
    if kind == "time":
        parsed = time.fromisoformat(value)
        if parsed.utcoffset() is not None and not t.timezone:
            raise ValueError
        return parsed
    if kind == "uuid":
        parsed = UUID(value)
        if isinstance(t, sa.Uuid):
            return parsed if t.as_uuid else str(parsed)
        value = str(parsed)
    limit = min(field.length, getattr(t, "length", None) or field.length)
    if len(value) > limit or "\x00" in value:
        raise ValueError
    return value


def typed(value, field, meta, column, dialect=None):
    """値を例外に転載せず、不正な項目名のみ利用者に伝える。"""
    try:
        return _typed(value, field, meta, column, dialect)
    except (ValueError, TypeError, ArithmeticError, InvalidOperation, RecursionError):
        fail(422, f"{field.name} の型・文字数・NULL・選択肢を確認してください")


def target_database(conn, profile):
    """実際のDB名を表示し、DSN・rawの文字列自体は表示しない。"""
    if profile.kind == "sqlite":
        return Path(profile.sqlite_path).name
    functions = {
        "sqlserver": sa.func.db_name,
        "postgresql": sa.func.current_database,
        "mysql": sa.func.database,
        "mariadb": sa.func.database,
    }
    if profile.kind == "oracle":
        sql = sa.select(sa.func.sys_context("USERENV", "DB_NAME")).select_from(
            sa.table("DUAL"),
        )
    else:
        sql = sa.select(functions[profile.kind]())
    database = conn.execute(sql).scalar_one()
    if not isinstance(database, str) or not database:
        fail(422, "接続先のデータベース名を確認できません")
    return database


def default_signature(default):
    """別の接続で反映しても比較できる、DB既定値と計算式の定義を返す。"""
    if isinstance(default, sa.Computed):
        return ("computed", str(default.sqltext), default.persisted)
    if isinstance(default, sa.DefaultClause):
        return ("default", str(default.arg), default.for_update)
    return str(default)


def open_target(conn, profile, preview):
    """既存表と実列・実PKを検証し、入力文字列をSQL識別子に直接使わない。"""
    inspector = sa.inspect(conn)
    schema = preview.spec.sql.schema_name or inspector.default_schema_name
    name = preview.spec.sql.table
    if (
        not schema
        or not re.fullmatch(IDENTIFIER, schema)
        or not re.fullmatch(IDENTIFIER, name)
        or name not in inspector.get_table_names(schema=schema)
    ):
        fail(422, "実在するテーブルとスキーマを確認してください")
    table = sa.Table(
        name,
        sa.MetaData(),
        schema=schema,
        autoload_with=conn,
        resolve_fks=False,
        implicit_returning=False,
    )
    if profile.kind in {"mysql", "mariadb"}:
        options = inspector.get_table_options(name, schema=schema)
        if (
            next(
                (str(v).lower() for k, v in options.items() if k.endswith("_engine")),
                "",
            )
            != "innodb"
        ):
            fail(422, "全件ロールバック可能なInnoDBの表を指定してください")
    checks = tuple(sorted(str(c.sqltext) for c in table.constraints if isinstance(c, sa.CheckConstraint)))
    mapping = {}
    meta = {}
    for key, field in preview.fields.items():
        candidates = [c for c in table.columns if c.name.casefold() == key.casefold()]
        if len(candidates) != 1 or not re.fullmatch(IDENTIFIER, candidates[0].name):
            fail(422, "生成項目と実列の対応を確認してください")
        column = candidates[0]
        mapping[key] = column.name
        meta[key] = descriptor(field, preview.spec, column)
        if isinstance(column.type, (sa.Numeric, sa.Integer)) and not meta[key]["locked"]:
            meta[key].update(checked_numeric_bounds(column.name, checks))
    primary = set(table.primary_key.columns.keys())
    if not primary or primary != {mapping[key] for key in preview.keys}:
        fail(422, "複合主キーを含むすべての実主キーを、生成項目で指定してください")
    signature = tuple(
        (
            c.name,
            str(c.type),
            c.primary_key,
            c.nullable,
            bool(c.identity),
            bool(c.computed),
            default_signature(c.server_default),
        )
        for c in table.columns
    ), checks
    return table, mapping, meta, target_database(conn, profile), signature


def by_key(conn, table, keys, values, *, lock=False):
    """値を束縛した主キー検索を行い、書き込み時だけ競合を直列化する。"""
    where = sa.and_(*(table.c[key] == values[key] for key in keys))
    # DBドライバーのJSONデコードを通さない。SQL NULLとJSONのnullも区別する。
    fields = [
        sa.cast(column, sa.Text()).label(column.name)
        if isinstance(column.type, sa.JSON)
        else column
        for column in table.columns
    ]
    stmt = sa.select(*fields).where(where)
    if lock:
        if conn.dialect.name == "mssql":
            stmt = stmt.with_hint(table, "WITH (UPDLOCK, HOLDLOCK)", "mssql")
        elif conn.dialect.name != "sqlite":
            stmt = stmt.with_for_update()
    return conn.execute(stmt).mappings().one_or_none(), where


@contextmanager
def connected(adapter, profile, *, writing=False):
    """SQLiteは既存ファイル限定。書き込みトランザクションを一度だけ開く。"""
    if profile.kind == "sqlite":
        root = Path(
            os.environ.get(
                "SQLITE_ROOT",
                str(Path(os.environ.get("DATA_DIR", "./data")) / "databases"),
            )
        ).resolve()
        path = (root / profile.sqlite_path).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            fail(422, "既存のSQLiteデータベースを指定してください")
        mode = "rw" if writing else "ro"
        engine = sa.create_engine(
            "sqlite://",
            hide_parameters=True,
            poolclass=sa.pool.NullPool,
            creator=lambda: sqlite3.connect(
                path.as_uri() + "?mode=" + mode,
                uri=True,
                timeout=profile.timeout_seconds,
            ),
        )
    else:
        engine = adapter.engine_for(profile)
    try:
        with engine.connect() as conn:
            if not writing:
                yield conn
            elif profile.kind == "sqlite":
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")
                conn.exec_driver_sql("BEGIN IMMEDIATE")
                try:
                    yield conn
                except BaseException:
                    try:
                        conn.rollback()
                    except (SQLAlchemyError, OSError):
                        raise CommitUnknown from None
                    raise
                try:
                    conn.commit()
                except (SQLAlchemyError, OSError):
                    raise CommitUnknown from None
            else:
                transaction = conn.begin()
                try:
                    yield conn
                except BaseException:
                    try:
                        transaction.rollback()
                    except (SQLAlchemyError, OSError):
                        raise CommitUnknown from None
                    raise
                try:
                    transaction.commit()
                except (SQLAlchemyError, OSError):
                    raise CommitUnknown from None
    finally:
        engine.dispose()


def public_values(preview, meta, values, mapping=None):
    """鍵と編集可能列のみを返し、自動生成列・機微列は応答から外す。"""
    result = {}
    for key, field in preview.fields.items():
        col = meta[key]
        if col["locked"] and not col["primary_key"]:
            continue
        value = values[mapping[key] if mapping else key]
        if col["type"] == "json":
            value = value if mapping else generated_json_text(value)
            if value is not None:
                try:
                    json_text(value)
                except (ValueError, RecursionError, ArithmeticError):
                    fail(422, f"{field.name} のJSONが不正または表示範囲外です")
        elif isinstance(value, (dict, list)):
            value = clean_secrets(value)
        elif col["type"] != "choice":
            value = screen_value(value)
        result[key] = value
    try:
        if len(compact(result)) > MAX_BYTES:
            fail(422, "編集画面で扱える行のサイズを超えています")
    except (ValueError, TypeError, RecursionError):
        fail(422, "編集画面で扱えない既存データがあります")
    return result


def cap_from_env(name, fallback):
    """管理設定値が不正なら安全側の既定値を使う。"""
    try:
        return max(1, min(1000, int(os.environ.get(name, fallback))))
    except ValueError:
        return int(fallback)


def full_edit_rows(spec):
    """生成と同じ順に行を集め、JSON配列の容量上限を超えた時点で止める。"""
    records = []
    size = 2  # JSON配列の括弧
    for offset in range(spec.rows):
        row = generate_record(spec, spec.start_sequence + offset)
        size += len(compact(row)) + bool(records)
        if size > MAX_BYTES:
            return None
        records.append(row)
    return records


class EditService:
    """送信者・有効期限付きのメモリー内編集状態と確認を管理する。"""

    def __init__(self, adapter, load_profile, runtime, actor):
        self.adapter = adapter
        self.load_profile = load_profile
        self.runtime = runtime
        self.actor = actor
        self.key = secrets.token_bytes(32)
        self.lock = Lock()
        self.pending = {kind: OrderedDict() for kind in ("preview", "baseline", "plan")}
        self.limit = min(MAX_EDIT_ROWS, cap_from_env("SQL_PREVIEW_EDIT_MAX_ROWS", "100"))
        self.warning = min(
            self.limit, cap_from_env("SQL_PREVIEW_EDIT_WARN_ROWS", "100")
        )

    def issue(self, kind, session, value):
        """ハンドルはランダムとし、期限と件数を限定してメモリーへ置く。"""
        lifetime = PLAN_SECONDS if kind == "plan" else PREVIEW_SECONDS
        token = secrets.token_urlsafe(32)
        with self.lock:
            entries = self.pending[kind]
            if len(entries) >= MAX_PENDING:
                entries.popitem(last=False)
            entries[token] = (clock.monotonic() + lifetime, session, value)
        return token

    def read(self, kind, token, session, *, consume=False):
        """発行元のブラウザーセッションからのみ利用できる。実行時は一回限り。"""
        with self.lock:
            entries = self.pending[kind]
            item = entries.get(token)
            if (
                item is None
                or item[0] <= clock.monotonic()
                or not hmac.compare_digest(item[1], session)
            ):
                fail(
                    428, "編集または実行確認の期限切れです。見本から開き直してください"
                )
            if consume:
                del entries[token]
            return item[2]

    def session(self, request, *, changing=False):
        """管理認証・同一オリジン・専用ヘッダーでブラウザー操作に限定する。"""
        # 管理認証そのものはすべてのルートの既存middlewareで検証済み。
        if self.actor is None:
            if changing:
                fail(403, "編集のDB確認・反映には管理画面の認証設定が必要です")
            return None
        # Originが付かないクライアントに書き込み・実データ読取を許さない。
        origin = request.headers.get("origin")
        host = request.headers.get("host")
        expected = f"{request.url.scheme}://{host}"
        if changing and (
            not host
            or origin != expected
            or request.headers.get("x-preview-edit") != "1"
        ):
            fail(403, "同じサイトの編集画面から実行してください")
        cookie = request.cookies.get(COOKIE, "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", cookie):
            if changing:
                fail(428, "編集セッションがありません。見本から開き直してください")
            return None
        return cookie

    def preview(self, request, response, spec, samples):
        """表示用の見本とは別に編集行と接続版を固定する。対象DBへ接続しない。"""
        if self.actor is None:
            return {
                "disabled_reason": "編集のDB確認・反映には管理画面の認証設定が必要です"
            }
        keys = tuple(field.name for field in spec.fields if field.primary_key)
        if not keys or any(
            PRIVATE_COLUMN.search(re.sub(r"[^a-z0-9]", "", k.lower())) for k in keys
        ):
            return {"disabled_reason": "機微情報を含まない主キーを設定してください"}
        records = samples[:self.limit]
        limit_reason = None
        if spec.rows > self.limit:
            limit_reason = f"全行を開くには、生成件数を{self.limit}行以下にしてください。"
        try:
            if limit_reason is None:
                all_rows = full_edit_rows(spec)
                if all_rows is not None:
                    records = all_rows
                else:
                    limit_reason = "全行のデータが大きすぎます。生成件数を減らしてください。"
            if any(row.get(key) is None for row in records for key in keys):
                return {"disabled_reason": "主キーが空の行は編集できません"}
            encoded = compact(records)
            if len(encoded) > MAX_BYTES or compact(clean_secrets(records)) != encoded:
                return {
                    "disabled_reason": "機微名の項目またはサイズ上限を確認してください"
                }
            identity = [compact([row[k] for k in keys]) for row in records]
            if len(set(identity)) != len(identity):
                return {"disabled_reason": "プレビュー内の主キーが重複しています"}
            _, revision = self.load_profile(spec.connection_id)
        except GenerationError:
            return {"disabled_reason": "編集対象に生成できない行があります。生成条件を確認してください"}
        except (HTTPException, ValueError, TypeError, RecursionError):
            return {
                "disabled_reason": "編集用の接続プロファイルまたは型を確認してください"
            }
        if spec.connection_revision not in (None, revision):
            return {"disabled_reason": "現在の接続プロファイルの版を選んでください"}
        fields = {f.name: f for f in spec.fields}
        value = Preview(
            spec, revision, {str(i): row for i, row in enumerate(records)}, fields, keys
        )
        # オプションの編集用表示だけが不適格でも、通常の合成見本は返す。
        # 編集セッションとハンドルは、画面に渡せることを確認してから発行する。
        try:
            meta = {name: descriptor(field, spec) for name, field in fields.items()}
            visible = [
                {"id": row_id, "values": public_values(value, meta, row)}
                for row_id, row in value.records.items()
            ]
        except HTTPException as error:
            if error.status_code != 422:
                raise
            return {"disabled_reason": "この見本には編集用に表示できない項目があります"}
        except (
            GenerationError,
            KeyError,
            ValueError,
            TypeError,
            RecursionError,
            ArithmeticError,
        ):
            return {"disabled_reason": "この見本には編集用に表示できない項目があります"}
        session = self.session(request)
        if session is None:
            session = secrets.token_urlsafe(32)
            response.set_cookie(
                COOKIE,
                session,
                max_age=PREVIEW_SECONDS,
                httponly=True,
                secure=request.url.scheme == "https",
                samesite="strict",
                path="/api",
            )
        return {
            "preview_token": self.issue("preview", session, value),
            "columns": list(meta.values()),
            "rows": visible,
            "limit_reason": limit_reason,
        }

    def profile(self, preview):
        """同じ接続IDでも新版へ自動追従せず、最初からの再確認を要求する。"""
        profile, version = self.load_profile(preview.spec.connection_id)
        if version != preview.profile_revision:
            fail(409, "接続プロファイルが変更されました。見本からやり直してください")
        return profile

    def start_baseline(self, request, body):
        """DB上の実値を読取専用で照合し、変更前状態の証跡を固定する。"""
        session = self.session(request, changing=True)
        p = self.read("preview", body.preview_token, session)
        profile = self.profile(p)
        rows = {}
        shown = []
        try:
            with connected(self.adapter, profile) as conn:
                table, mapping, meta, database, signature = open_target(
                    conn, profile, p
                )
                keys_seen = set()
                for row_id, original in p.records.items():
                    keys = {
                        mapping[k]: typed(
                            original[k], p.fields[k], meta[k], table.c[mapping[k]]
                        )
                        for k in p.keys
                    }
                    found, _ = by_key(conn, table, tuple(keys), keys)
                    if found is not None:
                        physical_key = compact(
                            [screen_value(found[key]) for key in keys]
                        )
                        if physical_key in keys_seen:
                            fail(422, "複数の見本が同じ実主キーに一致しました")
                        keys_seen.add(physical_key)
                    values = (
                        public_values(p, meta, found, mapping)
                        if found is not None
                        else {}
                    )
                    rows[row_id] = (keys, snapshot_hash(found), values)
                    shown.append(
                        {"id": row_id, "found": found is not None, "values": values}
                    )
                if len(compact(shown)) > MAX_BYTES:
                    fail(422, "実データがプレビュー編集のサイズ上限を超えています")
        except (
            SQLAlchemyError,
            GenerationError,
            OSError,
            TypeError,
            ValueError,
            RecursionError,
        ):
            fail(422, "接続先の既存行またはメタデータを確認できませんでした")
        baseline = Baseline(
            p,
            mapping,
            meta,
            database,
            table.schema,
            table.name,
            signature,
            rows,
            {name: table.c[db] for name, db in mapping.items()},
        )
        digest = hmac.new(
            self.key,
            compact(
                [
                    profile.id,
                    p.profile_revision,
                    database,
                    table.schema,
                    table.name,
                    signature,
                    [
                        (rid, [screen_value(v) for v in state[0].values()], state[1])
                        for rid, state in rows.items()
                    ],
                ]
            ),
            hashlib.sha256,
        ).hexdigest()
        return {
            "baseline_token": self.issue("baseline", session, baseline),
            "baseline_fingerprint": digest,
            "key_columns": list(p.keys),
            "columns": list(meta.values()),
            "rows": shown,
        }

    def prepare(self, request, body):
        """差分と固定された対象のみで、更新せずに一回用の確認を発行する。"""
        session = self.session(request, changing=True)
        b = self.read("baseline", body.baseline_token, session)
        p = b.preview
        profile = self.profile(p)
        if len(body.rows) > self.limit:
            fail(422, f"1回の編集は{self.limit}行までです")
        try:
            if len(compact(body.model_dump())) > MAX_BYTES:
                raise ValueError
        except (ValueError, TypeError, RecursionError):
            fail(422, "編集データの形式またはサイズを確認してください")
        mutations = {}
        display = []
        update_names = set()
        for row in body.rows:
            if row.id not in p.records or row.id in mutations:
                fail(422, "対象行が見本に含まれていないか、重複しています")
            original = p.records[row.id]
            found = b.rows[row.id][1] is not None
            before = b.rows[row.id][2] if found else public_values(p, b.meta, original)
            changes, bound = {}, {}
            for k, raw in row.changes.items():
                entry = b.meta.get(k)
                if entry is None or entry["locked"]:
                    fail(422, "主キー・読み取り専用・機微情報・未登録の列は変更できません")
                converted = typed(raw, p.fields[k], entry, b.columns[k], profile.kind)
                rendered = (
                    raw
                    if entry["type"] in {"json", "choice"}
                    else screen_value(converted)
                )
                previous = before.get(k)
                if entry["type"] not in {"json", "choice"}:
                    previous = screen_value(previous)
                try:
                    unchanged = same_value(previous, rendered, entry["type"])
                except (ValueError, TypeError, ArithmeticError, RecursionError):
                    fail(422, f"{k} の既存値が実列型と一致しません")
                if not unchanged:
                    bound[b.mapping[k]] = converted
                    changes[k] = {"before": previous, "after": rendered}
            if not changes:
                fail(422, "変更済みの値がない行は対象から外してください")
            update_names.update(changes)
            insert = {}
            if not found and body.mode == "upsert":
                keys = b.rows[row.id][0]
                # 合成した鍵と編集対象列を挿入し、自動生成列はDBに任せる。
                insert = {
                    b.mapping[k]: typed(
                        before[k] if entry["type"] == "json" else original[k],
                        p.fields[k],
                        entry,
                        b.columns[k],
                        profile.kind,
                    )
                    for k, entry in b.meta.items()
                    if not entry["locked"] and b.mapping[k] not in bound
                }
                if any(
                    b.columns[k].identity is not None
                    or b.columns[k].computed is not None
                    for k in p.keys
                ):
                    fail(422, "自動生成主キーの行はプレビューから追加できません")
                insert.update(keys)
                insert.update(bound)
            mutations[row.id] = (bound, insert)
            display.append(
                {
                    "id": row.id,
                    **(
                        {
                            "insert_values": {
                                key: (
                                    changes[key]["after"]
                                    if key in changes
                                    else before.get(key, screen_value(original[key]))
                                )
                                for key in b.meta
                                if b.mapping[key] in insert
                            }
                        }
                        if insert
                        else {}
                    ),
                    "key": {k: screen_value(original[k]) for k in p.keys},
                    "changes": changes,
                    "found": found,
                }
            )
        summary = {
            "connection_name": profile.name,
            "connection_id": profile.id,
            "connection_revision": p.profile_revision,
            "kind": profile.kind,
            "database": b.database,
            "schema": b.schema,
            "table": b.table,
            "operation": body.mode,
            "key_columns": list(p.keys),
            "row_count": len(display),
            "field_count": sum(len(r["changes"]) for r in display),
            "update_columns": sorted(update_names),
            "rows": display,
            "sql": "主キーで指定し、変更列のみをパラメータ化UPDATE。"
            + (
                " 未登録の行は表示した見本の値でINSERT。"
                if body.mode == "upsert"
                else " 未登録の行があれば全件停止。"
            ),
            "transaction": "全件成功した場合だけ確定（1トランザクション）",
            "warning": f"{self.warning}行を超える編集です"
            if len(display) > self.warning
            else None,
        }
        if len(compact(summary)) > 2 * MAX_BYTES:
            fail(422, "最終確認で表示できる差分のサイズを超えています")
        return {
            "token": self.issue(
                "plan", session, Plan(b, body.mode, mutations, summary)
            ),
            "summary": summary,
        }

    def start_history(self, operation):
        """既存の実行履歴に、秘密値や主キーの実値を保存しない要約を作る。"""
        run_id = secrets.token_hex(12)
        now = datetime.now(timezone.utc).isoformat()
        s = operation.summary
        summary = {
            "name": "プレビューの手動編集",
            "task": "preview_edit",
            "rows": s["row_count"],
            "connection_id": s["connection_id"],
            "connection_revision": s["connection_revision"],
            "sql": {key: s[key] for key in ("operation", "table", "database")}
            | {"schema_name": s["schema"]},
            "key_columns": s["key_columns"],
            "changed_columns": s["update_columns"],
            "actor": self.actor,
        }
        with self.runtime.connect() as conn:
            conn.execute(
                "INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)",
                (
                    run_id,
                    "running",
                    compact(summary).decode(),
                    "{}",
                    "[]",
                    None,
                    now,
                    now,
                ),
            )
        return run_id

    def apply(self, request, body):
        """全件を照合してから変更し、異常時は先行分もコミットしない。"""
        session = self.session(request, changing=True)
        plan = self.read("plan", body.token, session, consume=True)
        baseline = plan.baseline
        profile = self.profile(baseline.preview)
        started = clock.monotonic()
        run = self.start_history(plan)
        counts = {
            "updated": 0,
            "inserted": 0,
            "skipped": 0,
            "conflicts": 0,
            "failed": 0,
            "rolled_back": False,
            "status": "completed",
        }
        error = None
        status = 200
        affected = []
        reason = None
        row_id = None
        try:
            with connected(self.adapter, profile, writing=True) as conn:
                p = baseline.preview
                try:
                    table, mapping, _, database, signature = open_target(
                        conn, profile, p
                    )
                except HTTPException as caught:
                    raise EditConflict("target_changed") from caught
                if (mapping, database, table.schema, table.name, signature) != (
                    baseline.mapping,
                    baseline.database,
                    baseline.schema,
                    baseline.table,
                    baseline.signature,
                ):
                    raise EditConflict("target_changed")
                updates = []
                # 全件のロックを取得し終えるまでDMLに進まない。
                for row_id, (changed, new) in sorted(plan.mutations.items()):
                    keys, expected, _ = baseline.rows[row_id]
                    found, where = by_key(conn, table, tuple(keys), keys, lock=True)
                    if snapshot_hash(found) != expected:
                        cause = "row_created" if expected is None else "row_changed"
                        raise EditConflict(cause, row_id)
                    if found is None and plan.operation == "update":
                        raise EditConflict("row_missing", row_id)
                    updates.append((row_id, found, where, changed, new))
                for row_id, found, where, changed, new in updates:
                    if found is None:
                        conn.execute(sa.insert(table).values(_bind_values(table, new)))
                        counts["inserted"] += 1
                    else:
                        result = conn.execute(
                            sa.update(table)
                            .where(where)
                            .values(_bind_values(table, changed))
                        )
                        if result.supports_sane_rowcount() and result.rowcount != 1:
                            raise EditConflict("row_changed", row_id)
                        counts["updated"] += 1
        except EditConflict as caught:
            status = 409
            reason = caught.reason
            affected = [caught.row_id] if caught.row_id is not None else []
            error = {
                "target_changed": "接続先のテーブルまたは列定義が変わりました。見本から確認し直してください",
                "row_missing": "UPDATE対象が存在しません。新規追加はUPSERTを選び直してください",
                "row_created": "編集開始後に同じ主キーで行が追加されました。最新値を読み直してください",
                "row_changed": "編集開始後に行が変更されました。最新値を読み直してください",
            }[reason]
            counts.update(conflicts=int(reason != "row_missing"))
        except IntegrityError:
            status = 409
            reason = "constraint_conflict"
            affected = [row_id] if row_id is not None else []
            error = "一意制約または列の制約により確定できません。最新値・入力を確認してください"
            counts.update(failed=1)
        except CommitUnknown:
            status = 503
            error = "確定結果を確認できません。再実行せず、DBの現在値と実行履歴を確認してください"
        except (
            HTTPException,
            SQLAlchemyError,
            GenerationError,
            OSError,
            TypeError,
            ValueError,
            ArithmeticError,
            RecursionError,
        ):
            status = 422
            error = "DB接続・テーブル・列の制約を確認してください。書き込めませんでした"
            counts.update(failed=1)
        if error:
            counts.update(
                updated=0,
                inserted=0,
                rolled_back=status != 503,
                commit_unknown=status == 503,
                status="failed" if status != 503 else "interrupted",
            )
            if status != 503:
                counts["skipped"] = (
                    len(plan.mutations) - counts["conflicts"] - counts["failed"]
                )
        counts["processed"] = counts["updated"] + counts["inserted"]
        counts["elapsed_seconds"] = round(clock.monotonic() - started, 3)
        history_saved = True
        try:
            self.runtime.update(
                run,
                status=counts["status"],
                stats=counts,
                error="preview_edit_not_completed" if error else None,
            )
        except sqlite3.Error:
            history_saved = False
        payload = {"id": run, **counts, "history_saved": history_saved}
        if error:
            fail(
                status,
                {
                    "message": error,
                    "reason": reason,
                    "affected_row_ids": affected,
                    **payload,
                },
            )
        return payload


def _bind_values(table, values):
    """ネイティブJSONのテキストも束縛し、SQL NULLとJSONのnullを区別する。"""
    result = {}
    for key, value in values.items():
        if value is None:
            result[key] = sa.null()
        elif not isinstance(value, JsonText):
            result[key] = value
        elif value.mode == "driver":
            result[key] = sa.JSON.NULL if value.fallback is None else value.fallback
        else:
            bound = sa.bindparam(None, value.text, type_=sa.Text())
            result[key] = (
                sa.cast(bound, table.c[key].type)
                if value.mode == "postgresql"
                else bound
            )
    return result


class CommitUnknown(Exception):
    """接続切断などで確定結果を確認できない。自動で再実行しない。"""


def install_preview_edits(
    app: FastAPI,
    adapter,
    load_profile,
    runtime,
    credentials,
):
    """SQLアプリだけに既存の管理認証を通る編集経路を登録する。"""
    actor = credentials.split(b":", 1)[0].decode("utf-8") if credentials else None
    service = EditService(adapter, load_profile, runtime, actor)
    tags = ["実行・出力"]

    @app.post("/api/preview-edits/baseline", tags=tags)
    def baseline(request: Request, body: BaselineRequest):
        """プレビュー編集の比較元を読み取る。書き込みは行わない。"""
        return service.start_baseline(request, body)

    @app.post("/api/preview-edits/plan", tags=tags)
    def plan(request: Request, body: PlanRequest):
        """編集行と更新列、接続先を確認する。一回だけ使える短期トークンを返す。"""
        return service.prepare(request, body)

    @app.post("/api/preview-edits/execute", tags=tags)
    def execute(request: Request, body: WriteRequest):
        """確認済みの差分を、競合を再確認し一つのトランザクションで反映する。"""
        return service.apply(request, body)

    return service
