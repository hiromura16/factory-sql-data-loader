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
import sys
sys.path.insert(0, "tests")
from conftest import Context
profile = ConnectionProfile(id="default", name="local synthetic", kind="sqlite", sqlite_path="demo.sqlite3", ssl_mode="off")
spec = RunSpec(target_rate=0)
database.prepare_table(profile, spec)
database.handle(spec, Context(), profile, None)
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
    const page = await browser.newPage({ timezoneId: "Asia/Tokyo", httpCredentials: { username: "edit-test", password: auth } });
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
    await field.fill("87.25");
    assert.deepEqual(snapshot(), before);
    const planResponse = page.waitForResponse((r) => r.url() === url + "/api/preview-edits/plan", { timeout: 10000 });
    await page.locator("#editedPreviewPlan").click();
    const planReceipt = await planResponse;
    assert.equal(planReceipt.status(), 200);
    const plan = await planReceipt.json();
    assert.equal(plan.summary.row_count, 1);
    assert.equal(plan.summary.field_count, 1);
    assert.deepEqual(plan.summary.update_columns, ["value"]);
    assert.deepEqual(snapshot(), before);
    await page.locator("#editedPreviewExecute").click();
    await page.getByText("更新 1件、追加 0件、対象外 0件、競合 0件、失敗 0件。").waitFor();
    const target = preview.edit.rows[16].values.id;
    assert.ok(!preview.records.some((row) => row.id === target));
    const expected = before.map((row) => row.id === target ? { ...row, value: 87.25 } : row);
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
    assert.deepEqual(errors, []);
    console.log("PASS: Chromium + 隔離SQLite。30行の主キー以外6列を開き、17行目のvalueだけ小数で更新。計画まで書き込みなし・確認トークン再使用拒否。");
  } finally {
    if (browser) await browser.close();
    if (server?.exitCode === null) { server.kill(); await once(server, "exit"); }
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
