// プレビューだけを対象とする編集画面。通常の生成・実行フォームから独立させる。
(function (root) {
  "use strict";

  const PATH = "/api/preview-edits/";
  const DRAFT = "factory-sql-edited-preview-v1";
  const SECRET = /(?:password|passwd|secret|token|credential|api[_ -]?key|private[_ -]?key|connection[_ -]?string|パスワード|認証|秘密)/i;
  const own = (value, key) => Object.hasOwn(value ?? {}, key);

  // 型の表記揺れを吸収し、数値を小数の丸めが起きない文字列で受け渡す。
  function kind(column) {
    if (column.choices?.length) return "choice";
    const type = String(column.type ?? "string").toLowerCase();
    const aliases = {
      int: "integer", bigint: "integer", smallint: "integer",
      number: "decimal", numeric: "decimal", float: "decimal", double: "decimal",
      bool: "boolean", timestamp: "datetime", datetime2: "datetime",
      timestamptz: "datetime", datetimeoffset: "datetime",
      enum: "choice", jsonb: "json", uniqueidentifier: "uuid",
    };
    return own(aliases, type) ? aliases[type] : type;
  }

  function pad(value, width = 2) { return String(value).padStart(width, "0"); }

  function localDateText(date) {
    return [pad(date.getFullYear(), 4), pad(date.getMonth() + 1), pad(date.getDate())].join("-")
      + "T" + [date.getHours(), date.getMinutes(), date.getSeconds()].map((v) => pad(v)).join(":")
      + (date.getMilliseconds() ? "." + pad(date.getMilliseconds(), 3) : "");
  }

  function parseDate(raw) {
    if (!/^\d{4}-\d\d-\d\d$/.test(raw)) return false;
    const date = new Date(raw + "T00:00:00Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw;
  }

  function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    }
    return value;
  }

  function decimalKey(value) {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value));
    if (!match) return String(value);
    const [, sign, whole, fractional = "", exp = "0"] = match;
    const trimmed = (whole + fractional).replace(/^0+/, "");
    if (!trimmed) return "0";
    const significant = trimmed.replace(/0+$/, "");
    return (sign === "-" ? "-" : "") + significant + "e"
      + (BigInt(exp) - BigInt(fractional.length) + BigInt(trimmed.length - significant.length));
  }

  // 数値をJS NumberにしないJSON比較。配列の順序は保持し、オブジェクトのキー順は無視する。
  function jsonKey(raw) {
    if (new TextEncoder().encode(raw).length > 128 * 1024) throw new Error("JSONが長すぎます。");
    JSON.parse(raw); // ここでは構文だけ検証する。
    const tokens = raw.match(/"(?:[^"\\]|\\[\s\S])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:]/g);
    let i = 0;
    function read() {
      const token = tokens[i++];
      if (token === "{") {
        const entries = new Map();
        while (tokens[i] !== "}") {
          const key = JSON.parse(tokens[i++]);
          if (entries.has(key)) throw new Error("重複するJSONキーがあります。");
          i++; // :
          entries.set(key, read());
          if (tokens[i] === ",") i++;
        }
        i++;
        return ["object", [...entries].sort(([x], [y]) => x === y ? 0 : x < y ? -1 : 1)];
      }
      if (token === "[") {
        const entries = [];
        while (tokens[i] !== "]") {
          entries.push(read());
          if (tokens[i] === ",") i++;
        }
        i++;
        return ["array", entries];
      }
      if (token.startsWith('"')) return ["string", JSON.parse(token)];
      if (/^-?\d/.test(token)) return ["number", decimalKey(token)];
      return ["literal", token];
    }
    return JSON.stringify(read());
  }

  function equal(a, b, column) {
    const type = kind(column);
    if (type === "json" && typeof a === "string" && typeof b === "string") {
      try { return jsonKey(a) === jsonKey(b); } catch { return false; }
    }
    if (a !== null && a !== undefined && b !== null && b !== undefined) {
      if (type === "integer") {
        try { return BigInt(a) === BigInt(b); } catch { return false; }
      }
      if (type === "decimal") {
        return decimalKey(a) === decimalKey(b);
      }
      if (type === "time") {
        const timeKey = (value) => {
          const [whole, fraction = ""] = String(value).split(".");
          return (whole.length === 5 ? whole + ":00" : whole) + "." + fraction.replace(/0+$/, "");
        };
        return timeKey(a) === timeKey(b);
      }
      if (type === "datetime") {
        const iso = (value) => {
          const stamp = String(value).trim().replace(" ", "T");
          const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)?$/i.exec(stamp);
          if (!match) return stamp;
          const at = new Date(match[1] + (match[3] || "Z"));
          if (!Number.isFinite(at.getTime())) return stamp;
          const fraction = (match[2] || "").replace(/0+$/, "");
          return at.toISOString().slice(0, 19) + (fraction ? "." + fraction : "") + "Z";
        };
        return iso(a) === iso(b);
      }
    }
    return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  }

  // 固定小数を整数桁と小数桁で扱い、Numberへ変換せず精度と桁数を検査する。
  function fixedDecimal(raw, column) {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(raw));
    if (!match) return null;
    const [, sign, whole, fraction = "", exp = "0"] = match;
    if (!whole && !fraction) return null;
    const exponent = Number(exp);
    if (!Number.isInteger(exponent) || Math.abs(exponent) > 300) return null;
    let digits = whole + fraction;
    let point = whole.length + exponent;
    if (point < 0) { digits = "0".repeat(-point) + digits; point = 0; }
    if (point > digits.length) digits = digits.padEnd(point, "0");
    const integer = digits.slice(0, point).replace(/^0+/, "") || "0";
    const fractional = digits.slice(point);
    const significantFraction = fractional.replace(/0+$/, "");
    const integerLength = integer === "0" ? 0 : integer.length;
    if (significantFraction.length > column.scale
      || integerLength + column.scale > column.precision) return null;
    const suffix = column.scale ? "." + fractional.slice(0, column.scale).padEnd(column.scale, "0") : "";
    return (sign === "-" && /[1-9]/.test(integer + significantFraction) ? "-" : "") + integer + suffix;
  }

  // 小数・整数の境界をFloat64に丸めず、仮数の桁数と辞書順で比較する。
  function decimalCompare(a, b) {
    function parts(raw) {
      if (raw === "0") return [0, 0n, ""];
      const [coefficient, exponent] = raw.split("e");
      const sign = coefficient.startsWith("-") ? -1 : 1;
      const digits = coefficient.replace(/^-/, "");
      return [sign, BigInt(exponent) + BigInt(digits.length), digits];
    }
    const [sa, ea, da] = parts(decimalKey(a)), [sb, eb, db] = parts(decimalKey(b));
    if (sa !== sb) return sa < sb ? -1 : 1;
    if (ea !== eb) return sa * (ea < eb ? -1 : 1);
    const width = Math.max(da.length, db.length);
    const x = da.padEnd(width, "0"), y = db.padEnd(width, "0");
    return sa * (x === y ? 0 : x < y ? -1 : 1);
  }

  function checkNumericBounds(raw, column) {
    if (column.minimum !== undefined) {
      const compare = decimalCompare(raw, column.minimum);
      if (compare < 0 || compare === 0 && column.minimum_inclusive === false) {
        throw new Error(column.minimum + (column.minimum_inclusive ? " 以上" : " より大きい値") + "を入力してください。");
      }
    }
    if (column.maximum !== undefined) {
      const compare = decimalCompare(raw, column.maximum);
      if (compare > 0 || compare === 0 && column.maximum_inclusive === false) {
        throw new Error(column.maximum + (column.maximum_inclusive ? " 以下" : " 未満") + "を入力してください。");
      }
    }
  }

  function valueFromInput(raw, column, unset = false) {
    if (unset) {
      if (!column.nullable) throw new Error("この列はNULLを許可しません。");
      return null;
    }
    switch (kind(column)) {
      case "integer":
        if (!/^[+-]?\d{1,128}$/.test(raw)) throw new Error("整数を入力してください。");
        checkNumericBounds(raw, column);
        return raw;
      case "decimal":
        if (raw.length > 128 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/.test(raw)) {
          throw new Error("小数または数値を入力してください。");
        }
        if (Number.isInteger(column.scale) && fixedDecimal(raw, column) === null) {
          throw new Error("この列の精度 " + column.precision + " 桁・小数 " + column.scale + " 桁の範囲で入力してください。");
        }
        if (column.type === "number" && !Number.isFinite(Number(raw))) {
          throw new Error("この列に入力できる有限の数値を指定してください。");
        }
        checkNumericBounds(raw, column);
        return raw;
      case "boolean":
        if (raw !== "true" && raw !== "false") throw new Error("true または false を選択してください。");
        return raw === "true";
      case "datetime": {
        const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.(\d{1,6}))?$/.exec(raw);
        if (!match) throw new Error("この端末の現地時刻で日時を入力してください。");
        const d = new Date(match[1]);
        const local = localDateText(d);
        if (!Number.isFinite(d.getTime()) || local.slice(0, match[1].length) !== match[1]) {
          throw new Error("存在しない日時です。日付、時刻、タイムゾーンを確認してください。");
        }
        return d.toISOString().slice(0, 19) + "." + (match[2] || "").padEnd(3, "0") + "Z";
      }
      case "date":
        if (!parseDate(raw)) throw new Error("有効な日付を入力してください。");
        return raw;
      case "time":
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$/.test(raw)) {
          throw new Error("有効な時刻を入力してください。");
        }
        return raw.length === 5 ? raw + ":00" : raw;
      case "uuid":
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(raw)) throw new Error("UUIDを入力してください。");
        return raw.toLowerCase();
      case "choice":
        if (!/^\d+$/.test(raw) || !own(column.choices, Number(raw))) throw new Error("候補を選択してください。");
        return column.choices[Number(raw)];
      case "json":
        // パーサーは構文確認にだけ使う。Number化した結果は読み取らず送信しない。
        try { jsonKey(raw); } catch { throw new Error("JSONの構文と重複キーを確認してください。"); }
        return raw;
      default: return raw;
    }
  }

  // 表の入力欄に表示する値。日時の元の端数を、ブラウザーのミリ秒へ丸めない。
  function inputFromValue(value, column) {
    if (value === null || value === undefined) return "";
    const type = kind(column);
    if (type === "choice") {
      const key = JSON.stringify(canonical(value));
      const index = column.choices.findIndex((item) => JSON.stringify(canonical(item)) === key);
      return index >= 0 ? String(index) : "";
    }
    if (type === "json") return typeof value === "string" ? value : "";
    if (type === "datetime") {
      const stamp = String(value).trim().replace(" ", "T");
      const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)(?:\.(\d{1,6}))?(Z|[+-]\d\d:?\d\d)?$/i.exec(stamp);
      if (!match) return stamp;
      const d = new Date(match[1] + (match[3] || "Z"));
      if (!Number.isFinite(d.getTime())) return stamp;
      return localDateText(d) + (match[2] ? "." + match[2] : "");
    }
    return (Number.isInteger(column.scale) ? fixedDecimal(value, column) : null) ?? String(value);
  }

  function shown(value, column) {
    if (value !== null && value !== undefined && Number.isInteger(column?.scale)) {
      const fixed = fixedDecimal(value, column);
      if (fixed !== null) return fixed;
    }
    if (value === undefined) return "〈取得なし〉";
    if (value === null) return "NULL";
    return typeof value === "string" ? value || "〈空文字〉" : JSON.stringify(value);
  }

  function usableForDraft(key, state) {
    // 既知の秘密列・秘密らしい入力は暗号化した下書きにも入れない。
    return !SECRET.test(key) && !SECRET.test(state.raw)
      && !/(?:-----BEGIN |\bBearer\s+|\bgh[pousr]_[a-z\d]+|\bgithub_pat_[a-z\d_]+|\bsk-(?:proj-)?[a-z\d_-]{10,}|[a-z]+:\/\/[^\s\/@]+:[^\s\/@]+@)/i.test(state.raw);
  }

  // 下書きはブラウザー内だけに暗号化保存。鍵は同一オリジンの非抽出 CryptoKey。
  function vault() {
    if (!root.crypto?.subtle || !root.indexedDB) return null;
    const encode = (value) => new TextEncoder().encode(value);
    const db = new Promise((resolve, reject) => {
      const request = root.indexedDB.open(DRAFT, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("keys");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    async function transaction(mode, callback) {
      const connection = await db;
      return new Promise((resolve, reject) => {
        const tx = connection.transaction("keys", mode);
        const result = callback(tx.objectStore("keys"));
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = tx.onerror = () => reject(tx.error);
      });
    }
    const key = (async () => {
      const found = await transaction("readonly", (store) => store.get("key"));
      if (found) return found;
      const made = await root.crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
      );
      try { await transaction("readwrite", (store) => store.add(made, "key")); }
      catch { return transaction("readonly", (store) => store.get("key")); }
      return made;
    })();
    key.catch(() => {});
    return {
      digest: async (value) => Array.from(new Uint8Array(
        await root.crypto.subtle.digest("SHA-256", encode(JSON.stringify(canonical(value)))),
      )).join(","),
      async save(value) {
        const iv = root.crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await root.crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: encode(DRAFT) }, await key,
          encode(JSON.stringify(value)),
        );
        root.sessionStorage.setItem(DRAFT, JSON.stringify({
          iv: Array.from(iv), bytes: Array.from(new Uint8Array(encrypted)),
        }));
      },
      async read() {
        const raw = root.sessionStorage.getItem(DRAFT);
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (data.iv?.length !== 12 || !Array.isArray(data.bytes) || data.bytes.length > 500000) {
          throw new Error("下書きの形式を確認できません。");
        }
        const decoded = await root.crypto.subtle.decrypt(
          { name: "AES-GCM", iv: Uint8Array.from(data.iv), additionalData: encode(DRAFT) },
          await key, Uint8Array.from(data.bytes),
        );
        return JSON.parse(new TextDecoder().decode(decoded));
      },
      clear() { root.sessionStorage.removeItem(DRAFT); },
    };
  }

  function mount(get, el, readApiJson, options = {}) {
    const panel = get("#editedPreview"), begin = get("#editPreviewStart");
    const restorePanel = get("#editedPreviewRestore"), restoreMessage = get("#editedPreviewRestoreMessage");
    const grid = get("#editedPreviewGrid"), counts = get("#editedPreviewCounts");
    const status = get("#editedPreviewStatus"), diff = get("#editedPreviewDiff");
    const confirm = get("#editedPreviewConfirm"), final = get("#editedPreviewFinal");
    const mode = get("#editedPreviewMode"), filter = get("#editedPreviewFilter");
    const stage = get("#editedPreviewPlan"), execute = get("#editedPreviewExecute");
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const drafts = options.vault ?? vault();
    let latest = null, active = null, pendingRestore = null, plan = null, busy = false, epoch = 0;
    let timer = null, saveQueue = Promise.resolve();

    const alert = (message, error = false) => {
      status.textContent = message;
      status.className = error ? "error" : "muted";
    };
    const button = (text, callback, attrs = {}) => el("button", { type: "button", onclick: callback, ...attrs }, text);

    async function call(suffix, payload) {
      const response = await root.fetch(PATH + suffix, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Preview-Edit": "1" },
        body: JSON.stringify(payload),
      });
      if (!response.ok && suffix === "execute") {
        if (response.status === 503) throw Object.assign(new Error("確定結果が不明です。"), { status: 503 });
        // エラー本文には依存せず、サーバーが返した既知の集計項目だけ表示する。
        const detail = (await response.json().catch(() => ({})))?.detail;
        if (detail && typeof detail === "object" && !Array.isArray(detail)) {
          const counts = Object.fromEntries(
            ["updated", "inserted", "skipped", "conflicts", "failed"]
              .filter((name) => Number.isSafeInteger(detail[name])).map((name) => [name, detail[name]]),
          );
          if (Object.keys(counts).length) {
            if (detail.rolled_back === true) counts.rolled_back = true;
            const allowed = new Set(["row_changed", "row_created", "row_missing", "target_changed", "constraint_conflict"]);
            if (allowed.has(detail.reason)) counts.reason = detail.reason;
            if (Array.isArray(detail.affected_row_ids)) counts.affected_row_ids = detail.affected_row_ids
              .filter((id) => typeof id === "string");
            throw Object.assign(new Error("反映結果を確認"), { status: response.status, previewCounts: counts });
          }
        }
        throw Object.assign(new Error("反映できません。"), { status: response.status });
      }
      return readApiJson(response);
    }

    function invalidate() {
      plan = null;
      if (confirm.open) confirm.close();
      execute.disabled = true;
    }

    function hold(fn, errorMessage) {
      return async (event) => {
        event?.preventDefault();
        if (busy) return;
        busy = true;
        panel.inert = true;
        try { await fn(); }
        catch (error) {
          alert(error?.status === 409
            ? "行または接続先が変更されました。再読込して差分を見直すか、その行を対象から外してください。"
            : errorMessage, true);
        } finally {
          busy = false;
          panel.inert = false;
        }
      };
    }

    function rowPayload() {
      if (!active) return [];
      return active.rows.flatMap((row) => {
        if (active.excluded.has(row.id)) return [];
        const edits = active.edits.get(row.id);
        if (!edits?.size) return [];
        if ([...edits.values()].some((edit) => edit.invalid)) throw new Error("無効な入力があります。");
        return [{ id: row.id, changes: Object.fromEntries([...edits].map(([key, edit]) => [key, edit.value])) }];
      });
    }

    function localDiff() {
      return (active?.rows ?? []).flatMap((row) => {
        const entries = active.edits.get(row.id);
        if (!entries?.size) return [];
        const key = Object.fromEntries(active.columns
          .filter((col) => col.primary_key || active.keyColumns.includes(col.key))
          .map((col) => [col.key, SECRET.test(col.key) ? "〈非表示〉" : row.values[col.key]]));
        return [{ key, selected: !active.excluded.has(row.id), exists: row.found,
          fields: Object.fromEntries([...entries].map(([name, edit]) => [name, {
            before: row.values[name], after: edit.invalid ? "〈入力を確認〉" : edit.value,
          }])) }];
      });
    }

    function refreshSummary() {
      const rows = localDiff();
      const conflictList = get("#editedPreviewConflicts");
      conflictList.replaceChildren();
      conflictList.hidden = true;
      if (active?.targetChanged) {
        conflictList.hidden = false;
        conflictList.append(el("p", {}, "テーブルまたは接続先の構成が変更されました。いまの条件では反映できません。同じ対象を確認し直してください。"));
      }
      for (const row of active?.rows ?? []) {
        if (!active.conflicts.has(row.id)) continue;
        conflictList.hidden = false;
        const label = active.keyColumns.map((key) =>
          key + " = " + (SECRET.test(key) ? "〈非表示〉" : shown(row.values[key]))).join(" / ");
        const item = el("div", { class: "edited-preview-conflict-row" });
        const excluded = active.excluded.has(row.id);
        item.append(el("span", {}, (excluded ? "対象外：" : "要確認：") + label));
        if (!excluded) item.append(button("この行を対象から外す", () => {
          active.excluded.add(row.id); invalidate(); render(); scheduleDraft();
        }, { class: "ghost", "aria-label": "競合行 " + label + " を対象から外す" }));
        conflictList.append(item);
      }
      const selected = rows.filter((row) => row.selected);
      const valid = selected.length > 0 && (() => {
        try { rowPayload(); return true; } catch { return false; }
      })();
      const fields = selected.reduce((total, row) => total + Object.keys(row.fields).length, 0);
      counts.textContent = "編集可能 " + (active?.rows.length ?? 0) + "行 / 変更 " + rows.length
        + "行 / 選択 " + selected.length + "行・" + fields + "セル";
      diff.textContent = JSON.stringify(rows, null, 2);
      stage.disabled = !valid || !active?.baselineToken || active.targetChanged
        || [...active.conflicts].some((id) => active.edits.has(id) && !active.excluded.has(id));
      if (get("#editedPreviewDiffBox").open === false && !rows.length) diff.textContent = "[]";
    }

    function scheduleDraft() {
      if (!drafts || !active?.fingerprint || !active.baseline || pendingRestore) return;
      const edited = active;
      const expected = ++epoch;
      root.clearTimeout(timer);
      function queue() {
        saveQueue = saveQueue.catch(() => {}).then(async () => {
          if (expected !== epoch || active !== edited) return;
          const rows = Array.from(edited.edits, ([id, cells]) => {
            const index = edited.rows.findIndex((row) => row.id === id);
            return [index, Array.from(cells).filter(([key, cell]) => usableForDraft(key, cell))
              .map(([key, cell]) => [key, { raw: cell.raw, unset: cell.unset }])];
          }).filter(([, cells]) => cells.length);
          if (!rows.length) return drafts.clear();
          const excluded = Array.from(edited.excluded, (id) => edited.rows.findIndex((row) => row.id === id));
          const payload = { fingerprint: edited.fingerprint, baseline: edited.baseline,
            mode: mode.value, filter: filter.checked, scroll: [grid.scrollLeft, grid.scrollTop], rows, excluded };
          return drafts.save(payload);
        });
        saveQueue.catch(() => { get("#editedPreviewDraftHelp").textContent = "このブラウザーでは暗号化した下書きを保存できません。"; });
      }
      timer = root.setTimeout(queue, 80);
    }

    function change(row, column, raw, unset) {
      let cells = active.edits.get(row.id);
      if (!cells) active.edits.set(row.id, cells = new Map());
      let issue = "";
      try {
        const value = valueFromInput(raw, column, unset);
        if (equal(value, row.values[column.key], column)) cells.delete(column.key);
        else cells.set(column.key, { raw, unset, value, invalid: false });
      } catch (error) {
        issue = error.message;
        cells.set(column.key, { raw, unset, invalid: true });
      }
      if (!cells.size) active.edits.delete(row.id);
      invalidate();
      refreshSummary();
      scheduleDraft();
      return issue;
    }

    function locked(cell, row, column) {
      const primary = column.primary_key || active.keyColumns.includes(column.key);
      const caption = primary ? "主キーのため変更できません。"
        : SECRET.test(column.key) ? "秘密情報として扱う列は表示・編集できません。"
          : column.reason || "データベース側の読み取り専用列です。";
      const value = SECRET.test(column.key) ? "〈非表示〉" : shown(row.values[column.key]);
      cell.append(el("span", { title: caption }, "🔒 " + value), el("small", {}, caption));
    }

    function editable(cell, row, column, rowNumber) {
      const key = column.key, type = kind(column);
      const edit = active.edits.get(row.id)?.get(key);
      const original = row.values[key];
      let input;
      const label = key + "（行 " + rowNumber + "）";
      if (type === "choice" || type === "boolean") {
        input = el("select", { "aria-label": label });
        input.append(el("option", { value: "" }, "選択してください"));
        const choices = type === "choice"
          ? (column.choices ?? []).map((value, index) => [String(index), shown(value)])
          : [["true", "true"], ["false", "false"]];
        for (const [value, title] of choices) input.append(el("option", { value }, title));
      } else if (type === "json") {
        input = el("textarea", { "aria-label": label, rows: "2", spellcheck: "false" });
      } else {
        const native = type === "date" ? type : "text";
        input = el("input", { type: native, "aria-label": label, autocomplete: "off",
          ...(type === "time" ? { placeholder: "09:00:00" } : {}),
          ...(type === "integer" || type === "decimal" ? { inputmode: type === "integer" ? "numeric" : "decimal" } : {}),
          ...(type === "datetime" ? { placeholder: "2026-11-27T09:00:00" } : {}),
        });
      }
      input.value = edit?.raw ?? inputFromValue(original, column);
      const nullInput = column.nullable ? el("input", { type: "checkbox", "aria-label": label + "をNULLにする" }) : null;
      if (nullInput) nullInput.checked = edit?.unset ?? original === null;
      const message = el("small", { "aria-live": "polite" });
      const sent = el("small", { class: "muted" });
      const undo = button("セルを戻す", () => {
        active.edits.get(row.id)?.delete(key);
        if (!active.edits.get(row.id)?.size) active.edits.delete(row.id);
        invalidate();
        render();
        scheduleDraft();
      }, { class: "ghost", "aria-label": label + "の変更を元に戻す" });
      const sync = (issue = "") => {
        const selected = active.edits.get(row.id)?.get(key);
        input.disabled = nullInput?.checked === true;
        const invalid = Boolean(issue || selected?.invalid);
        cell.classList.toggle("edited-preview-changed", Boolean(selected));
        input.setAttribute("aria-invalid", String(invalid));
        message.textContent = issue || (invalid ? "この入力を確認してください。" : selected ? "変更あり：" + shown(original, column) + " → " + shown(selected.value, column) : "");
        message.className = invalid ? "error" : "muted";
        undo.hidden = !selected;
        if (type === "json") {
          sent.textContent = "入力したJSONテキストをそのまま確認に渡します。" + (nullInput ? " SQL NULLは「NULLにする」で指定します。" : " この列はSQL NULLを許可しません。");
        }
        if (type === "datetime") {
          const value = selected && !invalid ? selected.value : original;
          sent.textContent = "画面: " + zone + " ／ 送信予定 UTC: "
            + (invalid ? "〈入力を確認〉" : shown(value));
        }
      };
      input.addEventListener("input", () => sync(change(row, column, input.value, nullInput?.checked ?? false)));
      // 選択・日付の UA が change だけを通知する場合も扱う。
      input.addEventListener("change", () => sync(change(row, column, input.value, nullInput?.checked ?? false)));
      // 値入力は常に先頭に配置し、NULL操作と別の行に置く。
      const layout = el("div", { class: "edited-preview-cell" });
      input.classList.add("edited-preview-value");
      layout.append(input);
      if (nullInput) {
        nullInput.addEventListener("change", () => sync(change(row, column, input.value, nullInput.checked)));
        const labelNode = el("label", { class: "edited-preview-null" });
        labelNode.append(nullInput, document.createTextNode(" NULLにする"));
        layout.append(labelNode);
      }
      layout.append(message, sent, undo);
      cell.append(layout);
      sync();
    }

    function render() {
      if (!active) return;
      const x = grid.scrollLeft, y = grid.scrollTop;
      const table = el("table"), head = el("thead"), titles = el("tr");
      titles.append(el("th", { scope: "col" }, "対象・DBの状態"));
      for (const column of active.columns) titles.append(el("th", { scope: "col" }, column.key));
      head.append(titles);
      const tbody = el("tbody");
      for (const [index, row] of active.rows.entries()) {
        if (filter.checked && !active.edits.has(row.id)) continue;
        const tr = el("tr");
        if (active.conflicts.has(row.id)) tr.className = "edited-preview-conflict-table-row";
        const control = el("td");
        const rowNumber = index + 1;
        const include = el("input", { type: "checkbox", "aria-label": "行 " + rowNumber + "を反映対象にする" });
        include.checked = !active.excluded.has(row.id);
        include.addEventListener("change", () => {
          if (include.checked) active.excluded.delete(row.id);
          else active.excluded.add(row.id);
          invalidate(); refreshSummary(); scheduleDraft();
        });
        const rowLabel = el("label", { class: "edited-preview-null" });
        rowLabel.append(include, document.createTextNode(" " + rowNumber + "行目・" + (row.found ? "既存" : "未登録")));
        control.append(rowLabel);
        if (active.conflicts.has(row.id)) control.append(el("small", {}, "この行は最新値の確認が必要です。"));
        control.append(button("行を戻す", () => {
          active.edits.delete(row.id); invalidate(); render(); scheduleDraft();
        }, { class: "ghost" }));
        tr.append(control);
        for (const column of active.columns) {
          const cell = el("td");
          if (column.locked || column.primary_key || active.keyColumns.includes(column.key) || SECRET.test(column.key)) locked(cell, row, column);
          else editable(cell, row, column, rowNumber);
          tr.append(cell);
        }
        tbody.append(tr);
      }
      table.append(head, tbody);
      grid.replaceChildren(table);
      grid.scrollLeft = x; grid.scrollTop = y;
      refreshSummary();
    }
    async function fingerprint(candidate) {
      if (!drafts) return null;
      // 設定そのもの・鍵・トークンは下書きに入れず、再生成した見本との一致だけ照合する。
      return drafts.digest([candidate.spec, candidate.edit.columns, candidate.edit.rows.map((row) => row.values)]);
    }

    function draftBanner() {
      if (!pendingRestore) { restorePanel.hidden = true; return; }
      restorePanel.hidden = false;
      const matching = !!latest?.fingerprint && latest.fingerprint === pendingRestore.fingerprint;
      get("#editedPreviewRestoreButton").disabled = !matching;
      restoreMessage.textContent = matching
        ? "一致する見本です。復元する場合はDBを読み取り、編集開始時の状態と照合します。"
        : "復元するには、同じ接続先・設定で「データの見本を見る」を再実行してください。";
    }

    async function activate(candidate, existing = null, restoring = null) {
      const checked = await call("baseline", { preview_token: candidate.edit.preview_token });
      if (!checked?.baseline_token || !Array.isArray(checked.columns) || !Array.isArray(checked.rows)) {
        throw new Error("編集開始時の確認結果を取得できません。");
      }
      const baseline = checked.baseline_fingerprint ?? null;
      if (restoring && (!baseline || baseline !== restoring.baseline)) {
        alert("編集開始時からDBの状態が変わったため、下書きを適用しません。現在のDB値を確認し、必要な差分を入れ直してください。", true);
        restoreMessage.textContent = status.textContent;
        return;
      }
      const starter = new Map(candidate.edit.rows.map((row) => [row.id, row.values]));
      const columns = checked.columns;
      const rows = checked.rows.map((row) => ({
        ...row,
        // 未登録行の初期値は生成値。既存行の差分はDB読み取り値に対して作る。
        values: row.found ? row.values : { ...starter.get(row.id), ...row.values },
      }));
      active = {
        candidate, fingerprint: candidate.fingerprint, baseline, baselineToken: checked.baseline_token,
        keyColumns: checked.key_columns ?? columns.filter((c) => c.primary_key).map((c) => c.key),
        rows, columns, edits: new Map(), excluded: new Set(), conflicts: new Set(), targetChanged: false,
      };
      if (restoring || existing) {
        const saved = restoring?.rows ?? Array.from(existing.edits, ([id, entries]) =>
          [existing.rows.findIndex((row) => row.id === id), Array.from(entries)]);
        for (const [index, entries] of saved) {
          const row = rows[index];
          if (!row || !Array.isArray(entries)) continue;
          for (const [field, cell] of entries) {
            const column = columns.find((item) => item.key === field && !item.locked && !item.primary_key);
            if (!column || active.keyColumns.includes(field) || SECRET.test(field) || typeof cell.raw !== "string") continue;
            // 新しいDB値を採用した場合の差分も、必ず新しい計画で見直す。
            change(row, column, cell.raw, Boolean(cell.unset));
          }
        }
        const excluded = restoring?.excluded ?? Array.from(existing.excluded, (id) => existing.rows.findIndex((row) => row.id === id));
        active.excluded = new Set(excluded.map((index) => rows[index]?.id).filter(Boolean));
        if (restoring) {
          mode.value = restoring.mode === "upsert" ? "upsert" : "update";
          filter.checked = Boolean(restoring.filter);
          pendingRestore = null;
        }
      } else {
        mode.value = "update";
        filter.checked = false;
        grid.scrollLeft = grid.scrollTop = 0;
      }
      get("#editedPreviewTarget").textContent = candidate.target;
      panel.hidden = false;
      invalidate();
      render();
      if (restoring && Array.isArray(restoring.scroll)) [grid.scrollLeft, grid.scrollTop] = restoring.scroll;
      draftBanner();
      alert(restoring ? "下書きを復元しました。差分と最終確認が済むまで書き込みません。"
        : existing ? "最新のDB値を読み直しました。いまの値と編集差分を確認し直してください。"
          : "DBを読み取りました。変更差分を確認し、最終実行するまで書き込みません。");
      scheduleDraft();
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function confirmation(summary) {
      const list = el("dl", { class: "edited-preview-summary" });
      for (const [key, value] of [
        ["接続プロファイル", summary.connection_name], ["DB種別", summary.kind],
        ["database", summary.database], ["schema", summary.schema], ["table", summary.table],
        ["操作", String(summary.operation).toUpperCase()], ["主キー列", summary.key_columns?.join("、")],
        ["対象レコード数", summary.row_count], ["変更フィールド数", summary.field_count],
        ["UPDATE対象列", summary.update_columns?.join("、")],
        ["トランザクション", summary.transaction || "全件成功時のみ確定。不成功時は全件ロールバック。"],
      ]) list.append(el("dt", {}, key), el("dd", {}, value === null || value === undefined || value === "" ? "—" : shown(value)));
      const changes = el("div");
      for (const row of summary.rows) {
        const box = el("details", { open: "" });
        const key = Object.entries(row.key ?? {}).map(([name, value]) =>
          name + " = " + (SECRET.test(name) ? "〈非表示〉" : shown(value)));
        box.append(el("summary", {}, (row.found ? "既存: " : "未登録: ") + key.join(" / ")));
        for (const [column, delta] of Object.entries(row.changes ?? {})) {
          if (SECRET.test(column)) continue;
          box.append(el("p", { class: "edited-preview-change" },
            column + "：" + shown(delta.before) + " → " + shown(delta.after)));
        }
        if (!row.found && row.insert_values && typeof row.insert_values === "object") {
          const insert = Object.fromEntries(Object.entries(row.insert_values).filter(([name]) => !SECRET.test(name)));
          box.append(el("h5", {}, "未登録のため追加する値"), el("pre", {}, JSON.stringify(insert, null, 2)));
        }
        changes.append(box);
      }
      final.replaceChildren(list);
      if (summary.warning) final.append(el("p", { class: "note" }, String(summary.warning)));
      final.append(el("h4", {}, "主キーと変更差分"), changes, el("h4", {}, "予定SQLの概要"),
        el("pre", {}, typeof summary.sql === "string" ? summary.sql : JSON.stringify(summary.sql ?? {}, null, 2)));
      execute.textContent = summary.row_count + "件の変更を" + String(summary.operation).toUpperCase() + "する";
      execute.disabled = false;
      confirm.showModal();
    }

    begin.addEventListener("click", hold(async () => {
      if (!latest || begin.disabled) return;
      const candidate = latest;
      if ((active?.edits.size || pendingRestore) && !root.confirm(
        "未保存の編集内容を破棄して、現在の設定で編集を始めますか？",
      )) return;
      await activate(candidate);
      if (pendingRestore) {
        pendingRestore = null;
        draftBanner();
        scheduleDraft();
      }
    }, "編集を開始できません。保存済み接続プロファイル、既存テーブル・主キー、または見本の期限を確認してください。"));
    get("#editedPreviewReload").addEventListener("click", hold(async () => {
      if (!active || !root.confirm(
        "最新のDB値を読み直します。入力は保持し、最新値を基準とする新しい差分の確認を求めます。続けますか？",
      )) return;
      await activate(active.candidate, active);
    }, "DB値を読み直せません。接続先または見本の期限を確認してください。編集内容は保持しています。"));
    get("#editedPreviewUndo").addEventListener("click", () => {
      if (!active) return;
      active.edits.clear(); active.excluded.clear(); invalidate(); render(); scheduleDraft();
    });
    mode.addEventListener("change", () => { invalidate(); scheduleDraft(); });
    filter.addEventListener("change", () => { render(); scheduleDraft(); });
    grid.addEventListener("scroll", scheduleDraft);

    stage.addEventListener("click", hold(async () => {
      const rows = rowPayload(), expectedMode = mode.value;
      if (!rows.length || stage.disabled || !["update", "upsert"].includes(expectedMode)) return;
      const response = await call("plan", { baseline_token: active.baselineToken, mode: expectedMode, rows });
      const summary = response?.summary;
      if (!response?.token || !Array.isArray(summary?.rows) || summary.rows.length !== rows.length
          || summary.row_count !== rows.length || String(summary.operation).toLowerCase() !== expectedMode) {
        throw new Error("確認内容が一致しません。");
      }
      plan = response.token;
      confirmation(summary);
    }, "最終確認を作成できません。入力型、既存行または接続先を見直してください。"));
    get("#editedPreviewCancel").addEventListener("click", invalidate);
    confirm.addEventListener("close", () => { plan = null; execute.disabled = true; });

    execute.addEventListener("click", hold(async () => {
      if (!plan || !confirm.open || !active?.baselineToken) return;
      const token = plan;
      invalidate();
      let result;
      try { result = await call("execute", { token }); }
      catch (error) {
        if (error?.previewCounts) {
          const failure = error.previewCounts;
          const ids = new Set(active.rows.map((row) => row.id));
          for (const id of failure.affected_row_ids ?? []) if (ids.has(id)) active.conflicts.add(id);
          if (failure.reason === "target_changed") active.targetChanged = true;
          const hint = {
            row_changed: " 編集開始後に行が変わりました。",
            row_created: " 未登録だった行が作成されました。",
            row_missing: " 対象行がなくなった、または未登録です。",
            target_changed: " テーブルまたは接続先の構成が変わりました。",
            constraint_conflict: " 既存のキーや列の制約を確認してください。",
          };
          alert(resultLine(failure) + (failure.reason && own(hint, failure.reason) ? hint[failure.reason] : "")
            + " 最新のDB値を読み直すか、表示された行を対象から外してください。編集内容は保持しています。", true);
          render();
          return;
        }
        throw error;
      }
      const failed = Boolean(result?.rolled_back || result?.failed || result?.conflicts);
      alert(resultLine(result), failed);
      if (failed) return;
      for (const row of rowPayload()) active.edits.delete(row.id);
      // サーバーで照合した基準は反映直後に古くなる。残りを確定する前に再読込させる。
      active.baselineToken = null;
      invalidate();
      render();
      stage.disabled = true;
      scheduleDraft();
      if (result?.history_saved === false) alert(resultLine(result) + " 実行履歴は保存できませんでした。", true);
      if (result?.id && result.history_saved !== false) options.onRun?.(result.id);
    }, "結果を確認できませんでした。二重更新を避けるため、実行履歴と現在のDB値を確認してください。"));

    function resultLine(result) {
      const count = (key) => Number.isSafeInteger(result?.[key]) ? result[key] : 0;
      return "更新 " + count("updated") + "件、追加 " + count("inserted") + "件、対象外 "
        + count("skipped") + "件、競合 " + count("conflicts") + "件、失敗 " + count("failed") + "件。"
        + (result?.rolled_back ? " 全件ロールバックしました。" : "");
    }

    get("#editedPreviewRestoreButton").addEventListener("click", hold(async () => {
      if (latest && pendingRestore && latest.fingerprint === pendingRestore.fingerprint) {
        await activate(latest, null, pendingRestore);
      }
    }, "下書きを復元できません。新しく見本を取得してください。"));
    get("#editedPreviewDiscard").addEventListener("click", () => {
      pendingRestore = null; epoch++; root.clearTimeout(timer); draftBanner();
      if (drafts) {
        saveQueue = saveQueue.catch(() => {}).then(() => drafts.clear());
        saveQueue.catch(() => alert("ブラウザーの下書きを破棄できませんでした。", true));
      }
    });
    if (!drafts) get("#editedPreviewDraftHelp").textContent =
      "画面遷移では編集を保持します。この接続では暗号化保存を利用できないため、再読み込み前に内容を控えてください。";
    else drafts.read().then((saved) => {
      if (!active && saved?.rows?.length && saved.baseline) { pendingRestore = saved; draftBanner(); }
    }).catch(() => {
      restorePanel.hidden = false;
      get("#editedPreviewRestoreButton").disabled = true;
      restoreMessage.textContent = "下書きは読み出せません。必要に応じて破棄してください。";
    });

    return {
      async offer(data, spec, target) {
        const edit = data?.edit;
        latest = edit?.preview_token && edit.rows?.length && Array.isArray(edit.columns)
          ? { edit, spec, target, fingerprint: null } : null;
        begin.hidden = !latest;
        const availability = get("#editPreviewAvailability");
        availability.hidden = !latest && typeof edit?.disabled_reason !== "string";
        availability.textContent = typeof edit?.disabled_reason === "string"
          ? "編集を開始できません：" + edit.disabled_reason : "";
        if (latest) {
          availability.textContent = "画面の見本 " + data.records.length
            + "行 / 編集可能 " + edit.rows.length + "行（生成 " + data.rows + "行）"
            + (edit.limit_reason ? "。 " + edit.limit_reason : "");
          begin.textContent = edit.rows.length + "行の編集を始める（DBを読み取る）";
          begin.title = target;
          const candidate = latest;
          try { candidate.fingerprint = await fingerprint(candidate); } catch { /* 非対応なら復元せず動作する。 */ }
        }
        draftBanner();
      },
      leave() { invalidate(); },
    };
  }

  const api = { mount, kind, valueFromInput, inputFromValue, usableForDraft, equal };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.FactoryEditedPreview = api;
}(typeof window === "undefined" ? globalThis : window));
