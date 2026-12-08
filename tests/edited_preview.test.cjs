/* 手動編集における値の型・元データ比較と、下書きの秘密値抑止を確認する。 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const editor = require("../static/edited-preview.js");
const { valueFromInput: parse, inputFromValue: display, equal } = editor;

test("整数・小数の桁を保持し、丸めずに差分を判定する", () => {
  assert.equal(parse("9007199254740993", { type: "integer" }), "9007199254740993");
  assert.equal(parse("-12.0000000000000001", { type: "decimal" }), "-12.0000000000000001");
  assert.equal(equal("0.010", "1e-2", { type: "decimal" }), true);
  assert.equal(equal("0.010000000000000001", "1e-2", { type: "decimal" }), false);
  assert.equal(equal("9007199254740993", "9007199254740992", { type: "integer" }), false);
  assert.throws(() => parse("1.1", { type: "integer" }), /整数/);
});

test("文字列・boolean・NULL・候補・JSON・UUIDを別の値として扱う", () => {
  assert.equal(parse("", { type: "string" }), "");
  assert.equal(parse("false", { type: "boolean" }), false);
  assert.equal(parse("false", { type: "boolean", nullable: true }, true), null);
  assert.throws(() => parse("", { type: "boolean" }, true), /NULL/);
  assert.deepEqual(parse("1", { type: "choice", choices: ["", { value: 2 }] }), { value: 2 });
  assert.equal(parse('{"n":3}', { type: "json" }), '{"n":3}');
  assert.throws(() => parse("{", { type: "json" }), /JSON/);
  const exact = '{ "n": 0.123456789012345678901234, "tiny": 1e-400, "large": 9007199254740993 }';
  assert.equal(parse(exact, { type: "json" }), exact);
  assert.equal(display(exact, { type: "json" }), exact);
  assert.equal(parse("null", { type: "json", nullable: true }), "null");
  assert.equal(parse("null", { type: "json", nullable: true }, true), null);
  assert.equal(equal('{"tiny":1e-400}', '{"tiny":0}', { type: "json" }), false);
  assert.equal(equal('{"n":0.123456789012345678901234}', ' { "n":0.123456789012345678901234 } ', { type: "json" }), true);
  assert.equal(equal('{"t": " a "}', '{"t":"a"}', { type: "json" }), false);
  assert.equal(parse("A1B2C3D4-ABCD-4FFF-8000-001122334455", { type: "uuid" }),
    "a1b2c3d4-abcd-4fff-8000-001122334455");
  assert.equal(equal({ b: 2, a: 1 }, { a: 1, b: 2 }, { type: "json" }), true);
});

test("日時を画面のローカル時刻とUTCの間で変換し、端数を保つ", () => {
  const utc = "2026-11-27T00:00:00.123456Z";
  const local = display(utc, { type: "datetime" });
  assert.equal(parse(local, { type: "datetime" }), utc);
  assert.equal(equal(utc, "2026-11-27T09:00:00.123456+09:00", { type: "datetime" }), true);
  assert.throws(() => parse("2026-02-31T09:00:00", { type: "datetime" }), /日時/);
  assert.equal(parse("2024-02-29", { type: "date" }), "2024-02-29");
  assert.throws(() => parse("2026-02-29", { type: "date" }), /日付/);
  assert.equal(parse("09:00", { type: "time" }), "09:00:00");
  assert.throws(() => parse("24:01", { type: "time" }), /時刻/);
});

test("秘密列・明らかな秘密値は暗号化した下書きにも入れない", () => {
  assert.equal(editor.usableForDraft("logger_name", { raw: "合成センサー (A)" }), true);
  assert.equal(editor.usableForDraft("db_password", { raw: "dummy" }), false);
  assert.equal(editor.usableForDraft("note", { raw: "Bearer dummy-value" }), false);
  assert.equal(editor.usableForDraft("note", { raw: "https://user:fake@example.invalid" }), false);
});

test("固定小数の境界と表記上だけ異なる値を精度維持で比較する", () => {
  const col = { type: "decimal", precision: 9, scale: 3 };
  assert.equal(parse("66.9370", col), "66.9370");
  assert.equal(display("70", col), "70.000");
  assert.equal(display("-10.25", col), "-10.250");
  assert.ok(equal("66.9370", "66.937", col));
  for (const invalid of ["1000000", "-999999.9991", "", "NaN", "Infinity"]) {
    assert.throws(() => parse(invalid, col));
  }
  assert.equal(parse("-999999.999", col), "-999999.999");
});

test("JSONのキー順・数値表記だけの変更を無視し、型と精度は区別する", () => {
  const col = { type: "json" };
  assert.ok(equal('{"b":true,"a":9007199254740993}', '{"a":9007199254740993.0,"b":true}', col));
  assert.equal(equal('{"a":9007199254740993}', '{"a":9007199254740992}', col), false);
  assert.equal(equal('[true,2]', '[1,2]', col), false);
  assert.equal(equal('[1,2]', '[2,1]', col), false);
  assert.throws(() => parse('{"a":1,"a":2}', col));
});

test("日付と時刻を別々に検証して無効な値を受け付けない", () => {
  assert.equal(parse("2024-02-29", { type: "date" }), "2024-02-29");
  assert.throws(() => parse("2026-02-29", { type: "date" }));
  assert.equal(parse("07:31", { type: "time" }), "07:31:00");
  assert.throws(() => parse("24:00", { type: "time" }));
  assert.ok(equal("07:31:00.000", "07:31", { type: "time" }));
});

test("実列の単純CHECK境界を丸めず端点の可否まで検証する", () => {
  const col = { type: "decimal", precision: 24, scale: 3,
    minimum: "-20.500", minimum_inclusive: true,
    maximum: "9007199254740993.123", maximum_inclusive: false };
  assert.equal(parse("-20.500", col), "-20.500");
  assert.equal(parse("9007199254740993.122", col), "9007199254740993.122");
  assert.throws(() => parse("-20.501", col), /以上/);
  assert.throws(() => parse("9007199254740993.123", col), /未満/);
  assert.throws(() => parse("9007199254740993.124", col), /未満/);
  assert.throws(() => parse("11", { type: "integer", maximum: "10", maximum_inclusive: true }), /以下/);
});
