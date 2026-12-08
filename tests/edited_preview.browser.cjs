/* 本物の画面を Chromium で開き、手動編集APIだけを合成応答に差し替える。 */
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const columns = [
  { key: "logger_id", type: "string", locked: true, primary_key: true },
  { key: "site_id", type: "integer", locked: true, primary_key: true },
  { key: "job_id", type: "string", locked: true },
  { key: "logger_name", type: "string", nullable: false },
  { key: "threshold", type: "decimal", nullable: false },
  { key: "enabled", type: "boolean", nullable: false },
  { key: "last_seen", type: "datetime", nullable: true },
  { key: "memo", type: "string", nullable: true },
  { key: "details", type: "json", nullable: true },
  { key: "rank", type: "integer", nullable: false },
  { key: "work_day", type: "date", nullable: false },
  { key: "clock_time", type: "time", nullable: false },
  { key: "public_uuid", type: "uuid", nullable: false },
  { key: "category", type: "choice", choices: ["a", "b"], nullable: false },
];
const values = { logger_id: "SYNTH-01", site_id: 10, job_id: "internal", logger_name: "見本",
  threshold: "0.1250", enabled: true, last_seen: "2026-11-27T00:00:00Z", memo: "旧値",
  details: '{"sample":1}', rank: "5", work_day: "2026-01-01", clock_time: "09:45:00",
  public_uuid: "00000000-0000-4000-8000-000000000001", category: "a" };

async function main() {
  const url = process.argv[2];
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url ?? "")) throw new Error("隔離ローカルURLのみ指定できます。");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ timezoneId: "Asia/Tokyo" });
    page.on("dialog", (dialog) => dialog.accept());
    const failures = [], sent = [];
    let dbName = "実DB旧値", etag = "version-one", conflict = false, lastPlan;
    page.on("pageerror", (error) => failures.push(error.message));
    await page.route("**/*", async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin) return route.abort();
      if (request.method() !== "POST") return route.continue();
      const path = target.pathname;
      const payload = request.postDataJSON();
      sent.push({ path, payload });
      if (path === "/api/preview") return route.fulfill({ json: {
        records: [values, { ...values, logger_id: "SYNTH-02" }], rows: 500,
        writes: false, edit: { preview_token: "preview-capability", columns,
          rows: [{ id: "0", values }, { id: "1", values: { ...values, logger_id: "SYNTH-02" } }] },
      } });
      if (path === "/api/preview-edits/baseline") {
        assert.deepEqual(payload, { preview_token: "preview-capability" });
        assert.equal(request.headers()["x-preview-edit"], "1");
        return route.fulfill({ json: {
          baseline_token: "baseline-capability", baseline_fingerprint: etag, columns,
          rows: [{ id: "0", found: true, values: { ...values, logger_name: dbName } }, { id: "1", found: false, values: {} }],
        } });
      }
      if (path === "/api/preview-edits/plan") {
        assert.equal(payload.baseline_token, "baseline-capability");
        lastPlan = payload;
        const update = Object.keys(payload.rows[0].changes);
        return route.fulfill({ json: { token: "final-capability", summary: {
          connection_name: "合成接続", kind: "sqlite", database: "synthetic", schema: "main", table: "loggers",
          operation: payload.mode, key_columns: ["logger_id", "site_id"], row_count: payload.rows.length,
          field_count: update.length, update_columns: update, sql: "UPDATE（値はパラメーター）", transaction: "全件確定",
          rows: payload.rows.map(({ id, changes }) => ({
            id, found: id === "0", key: { logger_id: "SYNTH-0" + (Number(id) + 1), site_id: 10 },
            changes: Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, {
              before: key === "logger_name" ? dbName : values[key], after: value,
            }])),
          })),
        } } });
      }
      if (path === "/api/preview-edits/execute") {
        assert.deepEqual(payload, { token: "final-capability" });
        return conflict
          ? route.fulfill({ status: 409, json: { detail: { updated: 0, skipped: 0, conflicts: 1, failed: 0, rolled_back: true,
            reason: "row_changed", affected_row_ids: ["0", "not-a-visible-row"] } } })
          : route.fulfill({ json: { updated: 1, inserted: 0, skipped: 0, conflicts: 0, failed: 0, rolled_back: false } });
      }
      // 本試験の編集画面から、通常書き込み等への通信は許可しない。
      return route.abort();
    });
    const preview = page.locator("#preview"), start = page.locator("#editPreviewStart");
    const at = (name, row = 1) => page.getByLabel(name + "（行 " + row + "）", { exact: true });
    const executes = () => sent.filter(({ path }) => path === "/api/preview-edits/execute");
    const wait = async (id) => page.locator(id).waitFor();
    await page.goto(url);
    await page.locator("#health").getByText(/ONLINE/).waitFor();
    await preview.click();
    await start.waitFor();
    assert.deepEqual(sent.map(({ path }) => path), ["/api/preview"]);
    assert.equal((await page.locator("#previewJson").textContent()).includes("preview-capability"), false);
    await start.click();
    await wait("#editedPreviewGrid table");
    assert.equal(await page.getByLabel("logger_id（行 1）", { exact: true }).count(), 0);
    assert.equal(await page.getByLabel("site_id（行 1）", { exact: true }).count(), 0);
    assert.equal(await page.getByLabel("job_id（行 1）", { exact: true }).count(), 0);
    assert.equal(await at("logger_name").inputValue(), "実DB旧値");
    // 型ごとの実DOM入力を確認し、このシナリオの既存差分に影響させず元へ戻す。
    const controls = [
      ["rank", "13"], ["work_day", "2026-12-08"], ["clock_time", "18:01"],
      ["public_uuid", "00000000-0000-4000-8000-000000000002"], ["category", "1"],
    ];
    for (const [key, value] of controls) {
      const control = at(key);
      const initial = await control.inputValue();
      assert.ok(initial);
      if (key === "category") await control.selectOption(value);
      else await control.fill(value);
      assert.equal(await control.getAttribute("aria-invalid"), "false");
      assert.equal(await page.getByLabel(key + "（行 1）をNULLにする", { exact: true }).count(), 0);
      await page.getByRole("button", { name: key + "（行 1）の変更を元に戻す" }).click();
      assert.equal(await control.inputValue(), initial);
    }
    await at("logger_name").fill("変更テスト");
    await at("threshold").fill("bad");
    assert.equal(await page.locator("#editedPreviewPlan").isDisabled(), true);
    await page.getByRole("button", { name: "threshold（行 1）の変更を元に戻す" }).click();
    assert.equal(await at("threshold").inputValue(), "0.1250");
    await at("enabled").selectOption("false");
    await at("last_seen").fill("2026-12-07T16:30:00");
    await page.getByLabel("memo（行 1）をNULLにする", { exact: true }).check();
    const rawJson = '{"precise":0.123456789012345678901234,"tiny":1e-400}';
    await at("details").fill(rawJson);
    assert.equal(await at("memo").isDisabled(), true);
    await page.locator("#editedPreviewMode").selectOption("upsert");
    await page.locator("#editedPreviewFilter").check();
    assert.equal(await page.locator("#editedPreviewGrid tbody tr").count(), 1);

    // 別画面に移動しても、モード・フィルター・値は保持される。
    await page.locator('button[data-tab="presets"]').click();
    await page.locator('button[data-tab="generate"]').click();
    assert.equal(await at("logger_name").inputValue(), "変更テスト");
    assert.equal(await page.locator("#editedPreviewMode").inputValue(), "upsert");
    assert.equal(await page.locator("#editedPreviewFilter").isChecked(), true);
    assert.equal(executes().length, 0);
    // 画面で生成した値・本体の認証ハンドルは下書きの平文にならない。
    await page.waitForFunction(() => !!sessionStorage.getItem("factory-sql-edited-preview-v1"));
    const blob = await page.evaluate(() => sessionStorage.getItem("factory-sql-edited-preview-v1"));
    for (const secret of ["変更テスト", "実DB旧値", "capability"]) assert.equal(blob.includes(secret), false);
    await page.reload();
    await wait("#editedPreviewRestore");
    assert.equal(await page.locator("#editedPreviewRestoreButton").isDisabled(), true);
    await preview.click();
    await page.locator("#editedPreviewRestoreButton").click();
    await wait("#editedPreviewGrid table");
    assert.equal(await at("logger_name").inputValue(), "変更テスト");
    assert.equal(await page.locator("#editedPreviewMode").inputValue(), "upsert");

    await page.locator("#editedPreviewPlan").click();
    await wait("#editedPreviewConfirm[open]");
    assert.equal(await page.locator("#editedPreviewExecute").textContent(), "1件の変更をUPSERTする");
    assert.deepEqual(lastPlan.rows, [{ id: "0", changes: { logger_name: "変更テスト",
      enabled: false, last_seen: "2026-12-07T07:30:00.000Z", memo: null, details: rawJson } }]);
    assert.ok((await page.locator("#editedPreviewFinal").textContent()).includes(rawJson));
    assert.equal(executes().length, 0);
    await page.locator("#editedPreviewCancel").click();
    assert.equal(executes().length, 0);

    conflict = true;
    await page.locator("#editedPreviewPlan").click();
    await page.locator("#editedPreviewExecute").click();
    await page.getByText(/競合 1件.*ロールバック/).waitFor();
    assert.equal(await at("logger_name").inputValue(), "変更テスト");
    assert.equal(executes().length, 1);
    await page.getByText("要確認：logger_id = SYNTH-01 / site_id = 10", { exact: true }).waitFor();
    assert.equal(await page.locator("#editedPreviewPlan").isDisabled(), true);
    const exclude = page.getByRole("button", { name: /競合行 .*SYNTH-01.*対象から外す/ });
    await exclude.click();
    await page.getByText("対象外：logger_id = SYNTH-01 / site_id = 10", { exact: true }).waitFor();
    assert.equal(await at("logger_name").inputValue(), "変更テスト");
    assert.equal(executes().length, 1);
    assert.deepEqual(failures, []);
    console.log("PASS: 本物のUI、合成API。主キー・編集、確認／取消、下書き復元、競合後の保持。");
  } finally { await browser.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
