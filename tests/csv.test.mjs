import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";

// 直接从部署用的 web/index.html 提取内联脚本执行，验证真实交付代码
const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
assert.ok(match, "index.html 中缺少内联 module 脚本");

const script = match[1];
function makeNode() {
  return {
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    appendChild() {},
    replaceChildren() {},
    addEventListener() {},
    querySelector: () => makeNode(),
    focus() {},
    remove() {},
    click() {},
    textContent: "",
    value: "",
  };
}

const storage = new Map();
const sandbox = {
  console,
  crypto: globalThis.crypto,
  TextEncoder,
  Intl,
  Date,
  Blob,
  URL,
  setTimeout,
  Node: class {},
  window: { addEventListener() {} },
  location: { hash: "" },
  localStorage: {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  },
  document: {
    getElementById: () => makeNode(),
    querySelectorAll: () => [],
    createElement: () => makeNode(),
    createTextNode: (t) => String(t),
    body: makeNode(),
  },
  fetch: () => Promise.reject(new Error("offline unit test")),
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
new vm.Script(
  script +
    "\nglobalThis.__API__ = { normalizeName, normalizeExamNo, sha256Hex, parseCsv, rowsToImportData, buildCsvTemplate, el, formatTime, statusText };"
).runInContext(sandbox);

const api = sandbox.__API__;

test("内联脚本顶层初始化不报错且核心函数可用", () => {
  assert.equal(typeof api.parseCsv, "function");
  assert.equal(typeof api.el, "function");
  assert.equal(api.statusText("published"), "已发布");
  assert.equal(typeof api.formatTime("2026-12-26T10:00:00Z"), "string");
});

test("解析带 BOM、引号与 CRLF 的 CSV", () => {
  const csv = "\uFEFF考号,姓名,分数,备注\r\n20260001,\"张,三\",88,\"备注\"\"A\"\"\"\r\n20260002,李四,92,\r\n";
  const rows = api.parseCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(Array.from(rows[1]), ["20260001", "张,三", "88", '备注"A"']);
});

test("姓名与考号标准化规则与 SQL 端一致", () => {
  assert.equal(api.normalizeName(" 张　三 "), "张三");
  assert.equal(api.normalizeName("Ａｌｉｃｅ"), "Alice");
  assert.equal(api.normalizeExamNo(" 2026　0001 "), "20260001");
  assert.equal(api.normalizeExamNo("ａｂ-12"), "AB-12");
});

test("行校验捕获重复考号、超满分与公式注入", () => {
  const rows = api.parseCsv(api.buildCsvTemplate());
  const ok = api.rowsToImportData(rows, 100);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.data.length, 2);
  assert.equal(ok.data[0].exam_no, "20260001");
  assert.equal(ok.data[0].name, "张三");

  const bad = api.parseCsv("考号,姓名,分数\n20260001,张三,88\n20260001,李四,120\n=1+1,王五,90\n");
  const result = api.rowsToImportData(bad, 100);
  assert.ok(result.errors.some((e) => e.includes("重复")));
  assert.ok(result.errors.some((e) => e.includes("0 ~ 100")));
  assert.ok(result.errors.some((e) => e.includes("公式注入")));
});

test("考号 SHA-256 稳定且与 Node crypto 一致", async () => {
  const hash = await api.sha256Hex(api.normalizeExamNo("20260001"));
  assert.equal(hash.length, 64);
  assert.equal(hash, createHash("sha256").update("20260001").digest("hex"));
  assert.equal(await api.sha256Hex(api.normalizeExamNo(" 2026 0001 ")), hash);
});
