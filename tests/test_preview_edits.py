"""プレビュー編集のHTTP境界と、使い捨てSQLiteの実トランザクションを検査する。"""

from contextlib import closing
from base64 import b64encode
import sqlite3

from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa

import database
from factorylib import create_app
import sql_preview_edits as edits


ORIGIN = {"Origin": "http://testserver", "X-Preview-Edit": "1"}
AUTH = {
    "Authorization": "Basic "
    + b64encode(b"test-editor:unit-fixture-restricted").decode()
}
PREFIX = "/api/preview-edits/"


@pytest.fixture
def sample(tmp_path, monkeypatch):
    """単独の管理者と合成データを持つ一時DBを、接続プロファイルとは別に作る。"""
    password = tmp_path / "admin-password"
    password.write_text("unit-fixture-restricted")
    monkeypatch.setenv("ADMIN_USERNAME", "test-editor")
    monkeypatch.setenv("ADMIN_PASSWORD_FILE", str(password))
    db = tmp_path / "databases" / "edit-only.db"
    db.parent.mkdir()
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.executescript(
            """CREATE TABLE rows (
                k INTEGER NOT NULL, part TEXT NOT NULL,
                label TEXT NOT NULL CHECK (label != 'constraint-rejected'),
                active BOOLEAN, observed DATETIME, quantity NUMERIC(9,3) CHECK (quantity >= -20.500 AND quantity < 95.000),
                event_date DATE, clock_time TIME, payload JSON,
                optional TEXT, job_id TEXT DEFAULT 'db-managed', value FLOAT,
                api_token TEXT DEFAULT 'hidden-fixture-data',
                calculated INTEGER GENERATED ALWAYS AS (k + 1) VIRTUAL,
                PRIMARY KEY(k,part)
            );
            INSERT INTO rows(k,part,label,active,payload,job_id)
                VALUES (0,'one','visible first',1,'{}','job-first'),
                       (1,'one','visible second',1,'{}','job-second');"""
        )
    app = create_app("sql", "test preview edit", database)
    from config import ConnectionProfile

    app.state.config_store.save_profile(
        ConnectionProfile(
            id="edit-test", kind="sqlite", name="fixture", sqlite_path=db.name
        )
    )
    client = TestClient(app, headers=AUTH)
    fields = [
        {
            "name": "k",
            "primary_key": True,
            "data_type": "integer",
            "generator": "sequence",
        },
        {"name": "part", "primary_key": True, "value": "one"},
        {"name": "label", "generator": "template", "template": "synthetic-{sequence}"},
        {"name": "active", "data_type": "boolean", "value": True},
        {
            "name": "observed",
            "data_type": "datetime",
            "value": "2026-01-01T09:00:00+09:00",
        },
        {"name": "quantity", "data_type": "decimal", "value": "12.875"},
        {"name": "event_date", "value": "2026-01-01"},
        {"name": "clock_time", "value": "04:05:06"},
        {"name": "payload", "data_type": "json", "value": {"fixture": True}},
        {"name": "optional", "value": "generated"},
        {"name": "job_id", "value": "generated-job"},
        {"name": "value", "data_type": "number", "value": 5.25},
        {"name": "calculated", "data_type": "integer", "value": 1},
        {"name": "api_token", "value": "synthetic-fixture"},
    ]
    spec = {
        "rows": 80,
        "connection_id": "edit-test",
        "fields": fields,
        "sql": {"table": "rows", "operation": "upsert"},
    }
    return client, db, spec


def state(db, sql="SELECT k, part, label, active, job_id FROM rows ORDER BY k"):
    """履歴DBでなく、合成ターゲットの実状態を読み出す。"""
    with closing(sqlite3.connect(db)) as conn:
        return conn.execute(sql).fetchall()


def post(client, action, json, headers=ORIGIN):
    return client.post(PREFIX + action, json=json, headers=headers)


def preview(client, spec):
    response = client.post("/api/preview", json=spec, headers=ORIGIN)
    assert response.status_code == 200, response.json()
    return response.json()


def baseline(client, sample_edit):
    response = post(client, "baseline", {"preview_token": sample_edit["preview_token"]})
    assert response.status_code == 200, response.json()
    return response.json()


def payload(receipt, rows, mode="update"):
    return {
        "baseline_token": receipt["baseline_token"],
        "mode": mode,
        "rows": [{"id": str(num), "changes": changes} for num, changes in rows],
    }


def plan(client, receipt, rows, mode="update"):
    response = post(client, "plan", payload(receipt, rows, mode))
    assert response.status_code == 200, response.json()
    return response.json()


def test_only_one_displayed_row_and_changed_column_written(sample, monkeypatch):
    client, db, spec = sample
    before = state(db)
    with monkeypatch.context() as m:
        m.setattr(edits, "connected", lambda *a, **kw: pytest.fail("preview connected"))
        pv = preview(client, spec)
    assert pv["rows"] == 80 and len(pv["records"]) <= 12
    assert pv["records"][0]["label"] == "synthetic-0"
    assert not pv["writes"]
    receipt = baseline(client, pv["edit"])
    assert state(db) == before
    columns = {c["key"]: c for c in receipt["columns"]}
    assert all(
        columns[k]["primary_key"] and columns[k]["locked"] for k in ("k", "part")
    )
    assert columns["calculated"]["locked"]
    assert columns["api_token"]["locked"]
    assert "calculated" not in receipt["rows"][0]["values"]
    assert "api_token" not in receipt["rows"][0]["values"]
    assert "hidden-fixture-data" not in str(receipt)
    assert receipt["rows"][0]["values"]["label"] == "visible first"
    selected = plan(client, receipt, [(0, {"label": "manual text; not SQL"})])
    assert selected["summary"]["row_count"] == 1
    assert selected["summary"]["update_columns"] == ["label"]
    assert (
        selected["summary"]["rows"][0]["changes"]["label"]["before"] == "visible first"
    )
    assert state(db) == before
    result = post(client, "execute", {"token": selected["token"]})
    assert result.status_code == 200, result.json()
    assert result.json()["updated"] == 1 and not result.json()["rolled_back"]
    assert state(db) == [
        (0, "one", "manual text; not SQL", 1, "job-first"),
        before[1],
    ]
    history = client.get("/api/runs").json()["runs"]
    assert history[0]["spec"]["sql"]["operation"] == "update"
    assert history[0]["spec"]["changed_columns"] == ["label"]
    assert history[0]["stats"]["updated"] == 1
    assert "manual text" not in str(history) and "visible first" not in str(history)
    assert post(client, "execute", {"token": selected["token"]}).status_code == 428


@pytest.mark.parametrize("key", ["token_count", "password_attempts"])
def test_optional_editor_failure_does_not_change_offline_preview(
    sample, monkeypatch, key
):
    """編集画面の機微名フィルターは、通常の合成見本には適用しない。"""
    admin, db, spec = sample
    before = state(db)
    spec = {
        **spec,
        "fields": [
            {**field, "value": {key: 2}} if field["name"] == "payload" else field
            for field in spec["fields"]
        ],
    }

    def prohibited(*args, **kwargs):
        pytest.fail("通常のプレビューでDBへ接続・編集権限を発行してはいけません")

    monkeypatch.setattr(edits, "connected", prohibited)
    monkeypatch.setattr(edits.EditService, "issue", prohibited)
    authenticated = admin.post("/api/preview", json=spec, headers=ORIGIN)
    assert authenticated.status_code == 200, authenticated.json()
    assert "set-cookie" not in authenticated.headers
    ordinary_with_admin = authenticated.json()
    assert set(ordinary_with_admin.pop("edit")) == {"disabled_reason"}
    assert ordinary_with_admin["rows"] == 80
    assert ordinary_with_admin["writes"] is False
    assert ordinary_with_admin["records"][0]["payload"] == {key: 2}

    monkeypatch.delenv("ADMIN_USERNAME")
    monkeypatch.delenv("ADMIN_PASSWORD_FILE")
    ordinary = preview(TestClient(create_app("sql", "test", database)), spec)
    assert set(ordinary.pop("edit")) == {"disabled_reason"}
    assert ordinary == ordinary_with_admin
    assert state(db) == before


def test_edit_plan_accepts_more_than_the_display_sample(sample):
    client, db, spec = sample
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.executemany(
            "INSERT INTO rows(k, part, label) VALUES (?, 'one', 'before')",
            [(i,) for i in range(2, 30)],
        )
    before = state(db)
    pv = preview(client, {**spec, "rows": 30})
    assert pv["sample_sequences"] == [0, 1, 2, 29]
    assert [int(row["values"]["k"]) for row in pv["edit"]["rows"]] == list(range(30))
    assert pv["edit"]["limit_reason"] is None
    receipt = baseline(client, pv["edit"])
    operation = plan(client, receipt, [(i, {"label": "changed"}) for i in range(16, 30)])
    assert operation["summary"]["row_count"] == 14
    assert state(db) == before
    response = post(client, "execute", {"token": operation["token"]})
    assert response.status_code == 200, response.json()
    assert response.json()["updated"] == 14
    assert state(db) == before[:16] + [
        (k, part, "changed", active, job_id)
        for k, part, _, active, job_id in before[16:]
    ]


def test_over_limit_keeps_representative_edit_rows_and_reports_limit(sample):
    client, _, spec = sample
    pv = preview(client, {**spec, "rows": edits.MAX_EDIT_ROWS + 1})
    assert len(pv["edit"]["rows"]) == len(pv["records"])
    assert f"{edits.MAX_EDIT_ROWS}行以下" in pv["edit"]["limit_reason"]


@pytest.mark.parametrize("omitted", ["k", "label"])
def test_omitted_field_outside_the_sample_does_not_break_preview(sample, omitted):
    client, _, spec = sample
    anomalies = [{
        "field": omitted,
        "operation": "omit",
        "when": {"field": "k", "operator": "eq", "value": 16},
    }]
    pv = preview(client, {**spec, "rows": 30, "anomalies": anomalies})
    assert pv["sample_sequences"] == [0, 1, 2, 29]
    assert all(omitted in row for row in pv["records"])
    assert "disabled_reason" in pv["edit"] and "preview_token" not in pv["edit"]


def test_float_and_regular_non_key_columns_can_be_edited_but_job_id_is_locked(sample):
    client, db, spec = sample
    receipt = baseline(client, preview(client, spec)["edit"])
    columns = {c["key"]: c for c in receipt["columns"]}
    assert not columns["value"]["locked"]
    assert columns["job_id"]["locked"]
    assert post(client, "plan", payload(receipt, [(0, {"job_id": "not-allowed"})])).status_code == 422
    changes = {"value": "87.25"}
    operation = plan(client, receipt, [(0, changes)])
    assert operation["summary"]["update_columns"] == ["value"]
    assert post(client, "execute", {"token": operation["token"]}).status_code == 200
    assert state(db, "SELECT k, part, job_id, value, calculated FROM rows ORDER BY k") == [
        (0, "one", "job-first", 87.25, 1),
        (1, "one", "job-second", None, 2),
    ]


def test_schema_change_after_confirmation_is_still_rejected(sample):
    client, db, spec = sample
    before = state(db)
    receipt = baseline(client, preview(client, spec)["edit"])
    operation = plan(client, receipt, [(0, {"value": "87.25"})])
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("ALTER TABLE rows ADD COLUMN added TEXT DEFAULT 'after-plan'")
    response = post(client, "execute", {"token": operation["token"]})
    assert response.status_code == 409, response.json()
    assert response.json()["detail"]["reason"] == "target_changed"
    assert state(db) == before


def test_reject_keys_computed_invalid_types_and_unknown_rows(sample):
    client, db, spec = sample
    before = state(db)
    receipt = baseline(client, preview(client, spec)["edit"])
    for candidate in (
        [(0, {"k": "99"})],
        [(0, {"part": "two"})],
        [(0, {"calculated": "99"})],
        [(0, {"api_token": "changed"})],
        [(0, {"value": "NaN"})],
        [(0, {"quantity": "12.8751"})],
        [(0, {"active": "true"})],
        [(0, {"observed": "2026-04-01T00:00:00"})],
        [(999, {"label": "new"})],
        [(0, {"label": None})],
        [(0, {"payload": '{"password":"must-not-be-kept"}'})],
    ):
        response = post(client, "plan", payload(receipt, candidate))
        assert response.status_code == 422, response.json()
    assert state(db) == before
    assert client.get("/api/runs").json()["runs"] == []


def test_atomic_conflict_on_unedited_column(sample):
    client, db, spec = sample
    receipt = baseline(client, preview(client, spec)["edit"])
    operation = plan(
        client, receipt, [(0, {"label": "changed one"}), (1, {"label": "changed two"})]
    )
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE rows SET optional=? WHERE k=1", ("other session",))
    response = post(client, "execute", {"token": operation["token"]})
    assert response.status_code == 409
    assert response.json()["detail"]["conflicts"] == 1
    assert response.json()["detail"]["reason"] == "row_changed"
    assert response.json()["detail"]["affected_row_ids"] == ["1"]
    assert response.json()["detail"]["rolled_back"]
    assert not response.json()["detail"]["updated"]
    assert [r[2] for r in state(db)] == ["visible first", "visible second"]
    current = baseline(client, preview(client, spec)["edit"])
    assert current["baseline_fingerprint"] != receipt["baseline_fingerprint"]


def test_precise_json_text_and_sql_null(sample):
    """桁が多い小数や指数、JSON nullをJS・DB変換で失わない。"""
    client, db, spec = sample
    original = '{"precise":1.0000000000000000001,"tiny":1e-9999}'
    changed = '{"precise":1.0000000000000000002,"tiny":1e-9998}'
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE rows SET payload=? WHERE k=0", (original,))
    receipt = baseline(client, preview(client, spec)["edit"])
    assert receipt["rows"][0]["values"]["payload"] == original
    selected = plan(client, receipt, [(0, {"payload": changed})])
    assert selected["summary"]["rows"][0]["changes"]["payload"] == {
        "before": original,
        "after": changed,
    }
    assert post(client, "execute", {"token": selected["token"]}).status_code == 200
    assert state(db, "SELECT payload, payload IS NULL FROM rows WHERE k=0") == [
        (changed, 0)
    ]

    def write(value):
        receipt = baseline(client, preview(client, spec)["edit"])
        selected = plan(client, receipt, [(0, {"payload": value})])
        assert post(client, "execute", {"token": selected["token"]}).status_code == 200

    write("null")
    assert state(db, "SELECT payload, payload IS NULL FROM rows WHERE k=0") == [
        ("null", 0)
    ]
    write(None)
    assert state(db, "SELECT payload, payload IS NULL FROM rows WHERE k=0") == [
        (None, 1)
    ]


def test_native_json_that_cannot_roundtrip_is_rejected(sample):
    """SQLiteの最上位小数と、数値を丸めるドライバー経路を確定前に拒否する。"""
    client, db, spec = sample
    receipt = baseline(client, preview(client, spec)["edit"])
    for value in ("1.0000000000000000001", "1e-9999", "9999999999999999999999"):
        rejected = post(client, "plan", payload(receipt, [(0, {"payload": value})]))
        assert rejected.status_code == 422, rejected.json()
    from config import FieldRule

    field = FieldRule(name="payload", data_type="json")
    col = sa.Column("payload", sa.JSON)
    metadata = {"type": "json", "nullable": True}
    from fastapi import HTTPException

    with pytest.raises(HTTPException):
        edits.typed('{"value":1.0000000000000000001}', field, metadata, col, "mysql")
    with pytest.raises(HTTPException):
        edits.typed('{"value":1e-9999}', field, metadata, col, "mysql")


def test_constraint_rolls_back_preceding_valid_change(sample):
    client, db, spec = sample
    before = state(db)
    receipt = baseline(client, preview(client, spec)["edit"])
    operation = plan(
        client,
        receipt,
        [(0, {"label": "valid"}), (1, {"label": "constraint-rejected"})],
    )
    response = post(client, "execute", {"token": operation["token"]})
    assert response.status_code == 409
    assert response.json()["detail"]["rolled_back"]
    assert response.json()["detail"]["reason"] == "constraint_conflict"
    assert response.json()["detail"]["affected_row_ids"] == ["1"]
    assert state(db) == before
    assert "constraint-rejected" not in str(response.json())


def test_upsert_inserts_missing_update_never_does_and_races_stop(sample):
    client, db, spec = sample
    pv = preview(client, spec)["edit"]
    receipt = baseline(client, pv)
    missing = next(r["id"] for r in receipt["rows"] if not r["found"])
    operation = plan(client, receipt, [(missing, {"label": "new value"})])
    assert post(client, "execute", {"token": operation["token"]}).status_code == 409
    assert len(state(db)) == 2
    operation = plan(client, receipt, [(missing, {"label": "new value"})], "upsert")
    result = post(client, "execute", {"token": operation["token"]})
    assert result.status_code == 200, result.json()
    assert result.json()["inserted"] == 1
    assert len(state(db)) == 3 and state(db)[2][2:] == ("new value", 1, "db-managed")
    assert state(db, "SELECT api_token FROM rows WHERE k=2") == [("hidden-fixture-data",)]
    operation = plan(client, receipt, [(missing, {"label": "stale add"})], "upsert")
    assert post(client, "execute", {"token": operation["token"]}).status_code == 409
    assert state(db)[2][2] == "new value"


def test_valid_types_and_explicit_sql_null(sample):
    client, db, spec = sample
    receipt = baseline(client, preview(client, spec)["edit"])
    selected = plan(
        client,
        receipt,
        [
            (
                0,
                {
                    "active": False,
                    "observed": "2026-04-01T09:00:00+09:00",
                    "quantity": "12.125",
                    "event_date": "2026-04-01",
                    "clock_time": "12:34:56",
                    "payload": '{"readable":[1,true]}',
                    "optional": None,
                },
            )
        ],
    )
    assert selected["summary"]["rows"][0]["changes"]["observed"]["after"].startswith(
        "2026-04-01T00:00:00"
    )
    response = post(client, "execute", {"token": selected["token"]})
    assert response.status_code == 200, response.json()
    row = state(
        db,
        "SELECT active, observed, quantity, event_date, clock_time, payload, optional IS NULL FROM rows WHERE k=0",
    )[0]
    assert row[:3] == (0, "2026-04-01 00:00:00.000000", 12.125)
    assert row[3:5] == ("2026-04-01", "12:34:56.000000")
    assert row[-1] == 1


def test_auth_csrf_session_binding_and_revision(sample):
    client, db, spec = sample
    pv = preview(client, spec)["edit"]
    body = {"preview_token": pv["preview_token"]}
    assert post(client, "baseline", body, {}).status_code == 403
    assert (
        post(
            client,
            "baseline",
            body,
            {"Origin": "https://other.example", "X-Preview-Edit": "1"},
        ).status_code
        == 403
    )
    second = TestClient(client.app, headers=AUTH)
    preview(second, spec)
    assert post(second, "baseline", body).status_code == 428
    assert post(TestClient(client.app), "baseline", body).status_code == 401
    receipt = baseline(client, pv)
    operation = plan(client, receipt, [(0, {"label": "new"})])
    store = client.app.state.config_store
    profile = store.get_profile("edit-test")[0]
    store.save_profile(profile.model_copy(update={"name": "revision changed"}))
    assert post(client, "execute", {"token": operation["token"]}).status_code == 409
    assert state(db)[0][2] == "visible first"


def test_mandatory_auth_and_no_missing_sqlite_creation(sample, monkeypatch, tmp_path):
    client, db, spec = sample
    from config import ConnectionProfile

    client.app.state.config_store.save_profile(
        ConnectionProfile(
            id="missing", kind="sqlite", name="fixture", sqlite_path="missing.db"
        )
    )
    spec = {**spec, "connection_id": "missing"}
    pv = preview(client, spec)["edit"]
    assert (
        post(client, "baseline", {"preview_token": pv["preview_token"]}).status_code
        == 422
    )
    assert not (db.parent / "missing.db").exists()
    monkeypatch.delenv("ADMIN_USERNAME")
    monkeypatch.delenv("ADMIN_PASSWORD_FILE")
    no_auth = TestClient(create_app("sql", "test", database))
    assert "disabled_reason" in preview(no_auth, spec)["edit"]
    assert post(no_auth, "baseline", {"preview_token": "a" * 43}).status_code == 403


def test_batch_uses_one_database_transaction(sample, monkeypatch):
    client, db, spec = sample
    receipt = baseline(client, preview(client, spec)["edit"])
    operation = plan(client, receipt, [(0, {"label": "one"}), (1, {"label": "two"})])
    seen = []
    original = edits.sqlite3.connect

    def traced(*a, **kw):
        conn = original(*a, **kw)
        conn.set_trace_callback(seen.append)
        return conn

    monkeypatch.setattr(edits.sqlite3, "connect", traced)
    assert post(client, "execute", {"token": operation["token"]}).status_code == 200
    lo = seen.index("BEGIN IMMEDIATE")
    hi = seen.index("COMMIT", lo)
    assert sum(line.startswith("UPDATE main.rows") for line in seen[lo:hi]) == 2
    assert "COMMIT" not in seen[lo:hi]


def test_column_bound_types():
    from config import FieldRule

    name = FieldRule(name="ref")
    col = sa.Column("ref", sa.Uuid)
    meta = {"type": "uuid", "nullable": False}
    assert (
        str(edits.typed("d65654fb-e483-4614-8c3b-d71d49f73e4d", name, meta, col))
        == "d65654fb-e483-4614-8c3b-d71d49f73e4d"
    )

def test_semantically_equal_typed_edits_do_not_write(sample):
    client, db, spec = sample
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute(
            "UPDATE rows SET payload = ?, quantity = ? WHERE k = 0",
            ('{"b":true,"a":9007199254740993}', "66.937"),
        )
    before = state(db, "SELECT payload, quantity FROM rows ORDER BY k")
    receipt = baseline(client, preview(client, spec)["edit"])
    unchanged = payload(receipt, [(0, {
        "payload": '{"a":9007199254740993.0,"b":true}',
        "quantity": "66.9370",
    })])
    assert post(client, "plan", unchanged).status_code == 422
    assert state(db, "SELECT payload, quantity FROM rows ORDER BY k") == before

def test_reflected_numeric_bounds_are_authoritative(sample):
    client, db, spec = sample
    before = state(db, "SELECT quantity FROM rows ORDER BY k")
    receipt = baseline(client, preview(client, spec)["edit"])
    column = next(c for c in receipt["columns"] if c["key"] == "quantity")
    assert (column["minimum"], column["minimum_inclusive"]) == ("-20.500", True)
    assert (column["maximum"], column["maximum_inclusive"]) == ("95.000", False)
    for value in ("-20.501", "95.000", "95.001"):
        assert post(client, "plan", payload(receipt, [(0, {"quantity": value})])).status_code == 422
    operation = plan(client, receipt, [(0, {"quantity": "-20.500"})])
    assert state(db, "SELECT quantity FROM rows ORDER BY k") == before
    assert post(client, "execute", {"token": operation["token"]}).status_code == 200
    assert state(db, "SELECT quantity FROM rows ORDER BY k") == [(-20.5,), (None,)]


def test_reflected_checks_ignore_unrecognized_and_other_columns():
    assert edits.checked_numeric_bounds("value", [
        '"other" >= 200',
        "value >= 7 OR value < -5",
        "abs(value) <= 15",
        "value BETWEEN -50 AND 100",
        "[value] > (-20.5) AND (95.1 > [value])",
        "value >= -20.5",
    ]) == {
        "minimum": "-20.5", "minimum_inclusive": False,
        "maximum": "95.1", "maximum_inclusive": False,
    }


def test_nonstandard_reflected_decimal_scale_stays_read_only():
    from config import FieldRule, RunSpec
    field = FieldRule(name="value", data_type="decimal")
    for scale in (-2, 21):
        column = sa.Column("value", sa.Numeric(10, scale))
        result = edits.descriptor(field, RunSpec(), column)
        assert result["locked"]
        assert "精度" in result["reason"]
        assert "scale" not in result
