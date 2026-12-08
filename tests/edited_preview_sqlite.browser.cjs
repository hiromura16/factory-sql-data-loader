/* 管理認証を有効にした別プロセス・使い捨てSQLiteで本物のDB反映を検証する。 */
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { chmodSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { tmpdir } = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function main() {
  const dir = mkdtempSync(path.join(tmpdir(), "factory-sql-edit-e2e-"));
  chmodSync(dir, 0o700);
  const auth = randomBytes(24).toString("hex");
  const secret = path.join(dir, "test-admin-password");
  writeFileSync(secret, auth + "\n", { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, HOME: dir, TZ: "Asia/Tokyo",
    DATA_DIR: dir, SQLITE_ROOT: path.join(dir, "temporary-db"),
    ADMIN_USERNAME: "edit-test", ADMIN_PASSWORD_FILE: secret,
  };
  const python = process.env.TEST_PYTHON || "python3";
  const cwd = path.resolve(__dirname, "..");
  const run = (script, args = []) => {
    const result = spawnSync(python, ["-c", script, ...args], { env, cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error("隔離DBの試験処理に失敗: " + result.stderr);
    return result.stdout.trim();
  };
  let server, browser;
  try {
    run(`
import database
from config import ConnectionProfile, RunSpec
import os, sqlite3, sys
import sqlalchemy as sa
from pathlib import Path
sys.path.insert(0, "tests")
from conftest import Context
profile = ConnectionProfile(id="default", name="local synthetic", kind="sqlite", sqlite_path="demo.sqlite3", ssl_mode="off")
spec = RunSpec(target_rate=0)
# 実列の宣言はNUMERIC(9,3)。UI側の既定見本はnumberのままにし、実列が優先されることを確かめる。
spec = spec.model_copy(update={"fields": [
    field.model_copy(update={"data_type": "decimal", "precision": 9, "scale": 3})
    if field.name == "value" else field for field in spec.fields
]})
table = database.table_definition(spec)
table.append_constraint(sa.CheckConstraint("value >= -25.500 AND value < 95.000"))
engine = database.engine_for(profile)
with engine.begin() as conn:
    table.metadata.create_all(conn)
engine.dispose()
database.handle(spec, Context(), profile, None)
with sqlite3.connect(Path(os.environ["SQLITE_ROOT"]) / "demo.sqlite3") as conn:
    conn.execute("UPDATE sample_records SET value = ? WHERE sequence_no = ?", (66.937, 16))
`);
    function snapshot() {
      return JSON.parse(run(`
import json, os, sqlite3
from pathlib import Path
db = Path(os.environ["SQLITE_ROOT"]) / "demo.sqlite3"
with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
    conn.row_factory = sqlite3.Row
    print(json.dumps([dict(row) for row in conn.execute("SELECT * FROM sample_records ORDER BY sequence_no")]))
`));
    }
    const before = snapshot();
    assert.equal(before.length, 30);
    const socket = net.createServer();
    socket.listen(0, "127.0.0.1");
    await once(socket, "listening");
    const port = socket.address().port;
    socket.close();
    await once(socket, "close");
    server = spawn(python, ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", String(port)], { env, cwd, stdio: "ignore" });
    const url = "http://127.0.0.1:" + port;
    let ready = false;
    for (let attempt = 0; attempt < 70; attempt++) {
      try { ready = (await fetch(url + "/healthz")).ok; } catch { /* 起動待ち */ }
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(ready, true);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
    const page = await browser.newPage({ timezoneId: "Asia/Tokyo", viewport: { width: Number(process.env.EDIT_VIEW_WIDTH) || 820, height: 700 }, httpCredentials: { username: "edit-test", password: auth } });
    const actions = [], errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin !== url) return route.abort();
      if (request.method() === "POST") {
        actions.push({ path: target.pathname, payload: request.postDataJSON() });
        if (target.pathname !== "/api/preview" && !target.pathname.startsWith("/api/preview-edits/")) return route.abort();
      }
      return route.continue();
    });
    await page.goto(url);
    await page.locator("#runEditor input").first().waitFor();
    const previewReady = page.waitForResponse((r) => r.url() === url + "/api/preview"
      && r.request().method() === "POST" && r.status() !== 401, { timeout: 10000 });
    await page.locator("#preview").click();
    const previewResponse = await previewReady;
    assert.equal(previewResponse.status(), 200, await page.locator("#notice").textContent());
    const preview = await previewResponse.json();
    assert.ok(preview.edit?.preview_token, preview.edit?.disabled_reason);
    assert.equal(preview.rows, 30);
    assert.equal(preview.records.length, 4);
    assert.equal(preview.edit.rows.length, 30);
    assert.equal(preview.writes, false);
    assert.deepEqual(snapshot(), before);
    assert.match(await page.locator("#editPreviewAvailability").textContent(), /見本 4行 \/ 編集可能 30行/);
    await page.locator("#editPreviewStart").click();
    const field = page.getByLabel("value（行 17）", { exact: true });
    await field.waitFor();
    assert.equal(await page.locator("#editedPreviewGrid tbody tr").count(), 30);
    assert.equal(await page.getByLabel("id（行 17）", { exact: true }).count(), 0);
    for (const key of ["sequence_no", "entity_no", "entity_id", "status", "value", "event_time"]) {
      assert.ok(await page.getByLabel(key + "（行 17）", { exact: true }).isEnabled(), key);
    }
    assert.equal(await field.inputValue(), "66.937");
    const toggle = page.getByLabel("value（行 17）をNULLにする", { exact: true });
    assert.equal(await toggle.locator("..").textContent(), " NULLにする");
    const grid = page.locator("#editedPreviewGrid");
    await field.evaluate((input) => input.scrollIntoView({ block: "center", inline: "center" }));
    assert.ok(await grid.evaluate((node) => node.scrollLeft > 0));
    const geometry = await field.evaluate((input) => {
      const { x, y, width, height } = input.getBoundingClientRect();
      const cell = input.closest("td");
      const toggle = cell.querySelector("label");
      const sticky = cell.parentElement.firstElementChild.getBoundingClientRect();
      const grid = input.closest("#editedPreviewGrid").getBoundingClientRect();
      return {
        width,
        usable: document.elementFromPoint(x + width / 2, y + height / 2) === input,
        aboveToggle: y + height < toggle.getBoundingClientRect().top,
        sticky: Math.abs(sticky.left - grid.left) <= 2,
      };
    });
    assert.ok(geometry.width >= 180 && geometry.usable && geometry.aboveToggle && geometry.sticky, JSON.stringify(geometry));
    await field.press("Tab");
    assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
    for (const invalid of ["", "NaN", "Infinity", "1.0001", "1000000", "-25.501", "95.000"]) {
      await field.fill(invalid);
      assert.equal(await field.getAttribute("aria-invalid"), "true", invalid);
      assert.ok(await page.locator("#editedPreviewPlan").isDisabled());
    }
    await field.fill("-25.500");
    assert.equal(await field.getAttribute("aria-invalid"), "false");
    await field.fill("66.9370");
    assert.equal(await field.getAttribute("aria-invalid"), "false");
    assert.ok(await page.locator("#editedPreviewPlan").isDisabled());
    await field.fill("70.000");
    await toggle.check();
    assert.ok(await field.isDisabled());
    await toggle.uncheck();
    assert.equal(await field.inputValue(), "70.000");
    await field.locator("../..").getByText("変更あり：66.937 → 70.000").waitFor();
    assert.deepEqual(snapshot(), before);
    const planResponse = page.waitForResponse((r) => r.url() === url + "/api/preview-edits/plan", { timeout: 10000 });
    await page.locator("#editedPreviewPlan").click();
    const planReceipt = await planResponse;
    assert.equal(planReceipt.status(), 200);
    const plan = await planReceipt.json();
    assert.equal(plan.summary.row_count, 1);
    assert.equal(plan.summary.field_count, 1);
    assert.deepEqual(plan.summary.update_columns, ["value"]);
    assert.deepEqual(plan.summary.rows[0].changes.value, { before: "66.937", after: "70.000" });
    await page.locator("#editedPreviewConfirm").getByText("value：66.937 → 70.000").waitFor();
    assert.deepEqual(snapshot(), before);
    await page.locator("#editedPreviewExecute").click();
    await page.getByText("更新 1件、追加 0件、対象外 0件、競合 0件、失敗 0件。").waitFor();
    const target = preview.edit.rows[16].values.id;
    assert.ok(!preview.records.some((row) => row.id === target));
    const expected = before.map((row) => row.id === target ? { ...row, value: 70 } : row);
    assert.deepEqual(snapshot(), expected);
    assert.deepEqual(actions.map(({ path }) => path), [
      "/api/preview", "/api/preview-edits/baseline", "/api/preview-edits/plan", "/api/preview-edits/execute",
    ]);
    const replay = await page.evaluate(async (token) => {
      const result = await fetch("/api/preview-edits/execute", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Preview-Edit": "1" },
        body: JSON.stringify({ token }),
      });
      return result.status;
    }, plan.token);
    assert.ok(replay >= 400 && replay < 500);
    assert.deepEqual(snapshot(), expected);
    const history = await page.evaluate(async () => (await (await fetch("/api/runs")).json()).runs);
    assert.ok(JSON.stringify(history).includes('"changed_columns":["value"]'));
    async function openCurrentEdit() {
      const ready = page.waitForResponse((r) => r.url() === url + "/api/preview" && r.request().method() === "POST");
      await page.locator("#preview").click();
      assert.equal((await ready).status(), 200);
      await page.locator("#editPreviewStart").click();
      await field.waitFor();
    }
    async function confirmOnlyValue(expectedBefore, expectedAfter, expectedSnapshot) {
      const ready = page.waitForResponse((r) => r.url() === url + "/api/preview-edits/plan");
      await page.locator("#editedPreviewPlan").click();
      const response = await ready;
      assert.equal(response.status(), 200);
      const next = await response.json();
      assert.deepEqual(next.summary.rows[0].changes, { value: { before: expectedBefore, after: expectedAfter } });
      assert.deepEqual(snapshot(), expectedSnapshot);
      await page.locator("#editedPreviewExecute").click();
      await page.getByText("更新 1件、追加 0件、対象外 0件、競合 0件、失敗 0件。").waitFor();
    }
    await openCurrentEdit();
    await toggle.check();
    await confirmOnlyValue("70.000", null, expected);
    const expectedNull = expected.map((row) => row.id === target ? { ...row, value: null } : row);
    assert.deepEqual(snapshot(), expectedNull);
    await openCurrentEdit();
    assert.ok(await toggle.isChecked());
    assert.ok(await field.isDisabled());
    await toggle.uncheck();
    await field.fill("-10.250");
    await confirmOnlyValue(null, "-10.250", expectedNull);
    assert.deepEqual(snapshot(), expectedNull.map((row) => row.id === target ? { ...row, value: -10.25 } : row));
    assert.deepEqual(errors, []);
    console.log("PASS: Chromium + 隔離SQLite。30行の主キー以外6列を開き、17行目のvalueだけ66.937→70.000。狭い画面の表示・固定列・キー操作、先行書き込みなし、履歴、再使用拒否。");
  } finally {
    if (browser) await browser.close();
    if (server?.exitCode === null) { server.kill(); await once(server, "exit"); }
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
