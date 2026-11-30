/* 隔離したローカルASGIアプリを実ブラウザーで検証する。外部実行はしない。 */
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function main() {
  const url = process.argv[2];
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url ?? "")) {
    throw new Error("隔離したローカルサーバーのURLを指定してください。");
  }
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const page = await browser.newPage();
    const calls = [];
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin) return route.abort();
      if (request.method() !== "GET") calls.push([request.method(), target.pathname]);
      if (/^\/api\/(?:runs|run|jobs|publish|start)(?:\/|$)/.test(target.pathname)
          && request.method() !== "GET") {
        return route.abort();
      }
      return route.continue();
    });
    const catalog = await (await page.request.get(new URL("/api/preset-editor", url).href)).json();
    const bundled = catalog.presets.find(({ source }) => source === "bundled");
    const sample = await (await page.request.get(new URL(
      "/api/preset-editor/" + bundled.id, url,
    ).href)).json();
    const putUrl = new URL("/api/preset-editor/browser-test", url).href;
    const created = await page.request.post(new URL("/api/preset-editor", url).href, {
      data: { id: "browser-test", spec: { ...sample.spec, name: "ブラウザー試験" } },
    });
    assert.equal(created.status(), 201);
    const initial = await created.json();
    await page.goto(url);
    const editor = page.locator('button[data-tab="presets"]');
    async function openEditor() {
      await page.locator("#pe-title").waitFor({ state: "attached" });
      await editor.click();
      await page.locator("#pe-title").waitFor();
    }
    await openEditor();
    await page.locator("#pe-search").fill("browser-test");
    await page.getByRole("button", { name: /ブラウザー試験.*browser-test/ }).click();
    await page.locator("#pe-origin").filter({ hasText: "browser-test" }).waitFor();
    await page.locator('button[data-pe-mode="json"]').click();
    const raw = JSON.stringify({ ...initial.spec, name: "下書きの変更" }, null, 4);
    await page.locator("#pe-json").fill(raw);
    await page.getByText("未保存の変更あり", { exact: true }).waitFor();
    await page.locator('button[data-tab="generate"]').click();
    await openEditor();
    assert.equal(await page.locator("#pe-json").inputValue(), raw);
    page.on("dialog", (dialog) => {
      if (dialog.type() === "beforeunload") return dialog.accept();
      if (dialog.message().includes("を上書きしますか")) {
        assert.match(dialog.message(), /ブラウザー試験.*browser-test/);
        if (calls.some(([method]) => method === "PUT")) return dialog.accept();
        return dialog.dismiss();
      }
      return dialog.accept();
    });

    await page.reload();
    await openEditor();
    const restore = page.getByRole("button", { name: "下書きを復元" });
    await restore.waitFor();
    assert.equal(await page.locator("#pe-save").isDisabled(), true);
    await page.reload();
    await openEditor();
    await restore.click();
    assert.deepEqual(JSON.parse(await page.locator("#pe-json").inputValue()), JSON.parse(raw));
    await page.locator("#pe-save").click();
    await page.waitForFunction(() => document.getElementById("presetEditor").getAttribute("aria-busy") === "false");
    assert.equal(calls.filter(([method]) => method === "PUT").length, 0);
    assert.equal((await (await page.request.get(putUrl)).json()).name, initial.name);

    // 他の利用者の更新後は、確認済みでも古い版で上書きはできない。
    const concurrent = await page.request.put(putUrl, {
      data: { spec: { ...initial.spec, name: "別の利用者の版" } },
      headers: { "If-Match": '"' + initial.revision + '"' },
    });
    assert.equal(concurrent.status(), 200);
    page.removeAllListeners("dialog");
    page.on("dialog", (dialog) => dialog.accept());
    await page.locator("#pe-save").click();
    await page.getByText("別の操作でプリセットが更新されました。変更を残したまま比較できます。").waitFor();
    assert.equal(calls.filter(([method]) => method === "PUT").length, 1);
    assert.equal((await (await page.request.get(putUrl)).json()).name, "別の利用者の版");
    await page.reload();
    await openEditor();
    await page.getByRole("button", { name: "下書きを破棄" }).click();
    await page.getByText("下書きを破棄しました。保存済みプリセットは変更されていません。").waitFor();
    await page.reload();
    await openEditor();
    assert.equal(await restore.isVisible(), false);

    // 旧版が保持していた認証キーは、表記ゆれがあっても復元しない。
    const key = "factory-preset-editor-v1:" + new URL(url).pathname + ":draft";
    await page.evaluate(({ key, spec }) => {
      sessionStorage.setItem(key, JSON.stringify({
        draft: { ...spec, credentials: [{ "oUtPuT-To.KeN": "SYNTHETIC_FIXTURE_A" }] },
        original: spec,
      }));
    }, { key, spec: initial.spec });
    await page.reload();
    await openEditor();
    assert.equal(await restore.isVisible(), false);
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), key), null);

    // 構造化データが安全でも、重複キーの未解析本文は取り除く。
    await page.evaluate(({ key, spec }) => {
      sessionStorage.setItem(key, JSON.stringify({
        draft: { ...spec, name: "安全な下書き" },
        original: spec, mode: "json",
        rawJson: '{"record":{"wallet_password":"SYNTHETIC_FIXTURE_B"},"record":{}}',
      }));
    }, { key, spec: initial.spec });
    await page.reload();
    await openEditor();
    await restore.waitFor();
    const serialized = await page.evaluate((key) => sessionStorage.getItem(key), key);
    assert.equal(Object.hasOwn(JSON.parse(serialized), "rawJson"), false);
    assert.doesNotMatch(serialized, /SYNTHETIC_FIXTURE_B/);
    await restore.click();
    assert.equal(JSON.parse(await page.locator("#pe-json").inputValue()).name, "安全な下書き");

    // 現行エディターも入れ子と Unicode の正規化後に認証キーを検出する。
    await page.locator("#pe-json").fill(JSON.stringify({
      ...initial.spec, credentials: [{ "WALLET-PAßWORD": "SYNTHETIC_FIXTURE_C" }],
    }));
    await page.getByText(/認証情報は接続プロファイルに設定してください/).waitFor();
    assert.doesNotMatch(await page.evaluate((key) => sessionStorage.getItem(key), key), /SYNTHETIC_FIXTURE_C/);
    await page.reload();
    await openEditor();
    await restore.click();
    assert.equal(JSON.parse(await page.locator("#pe-json").inputValue()).name, "安全な下書き");
    assert.doesNotMatch(await page.locator("#pe-json").inputValue(), /SYNTHETIC_FIXTURE_C/);

    assert.equal(calls.some(([method, path]) => method !== "GET" && !path.startsWith("/api/preset-editor")), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().then(() => console.log("プリセット管理の実ブラウザー検証: PASS")).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
