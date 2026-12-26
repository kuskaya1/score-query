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
  TextDecoder,
  Response,
  DecompressionStream,
  atob,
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
    "\nglobalThis.__API__ = { normalizeName, normalizeExamNo, sha256Hex, parseCsv, rowsToImportData, buildCsvTemplate, el, formatTime, statusText, parseXlsx, parseXlsxSheets, analyzeImportRows, analyzeImportWorkbook, locateHeaderRow, detectColumns, normalizeHeaderCell, colIndexToLetters, readImportFile, FIXED_CLASS };"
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

// ===== Excel 成绩报告（xlsx）解析测试 =====
// 手工构造最小 OOXML/ZIP 包，覆盖 stored 与 deflate-raw 两种压缩方式
async function makeXlsxBuffer(files, deflatePaths = []) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = enc.encode(name);
    const raw = enc.encode(content);
    const deflated = deflatePaths.includes(name);
    const data = deflated
      ? new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer())
      : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(deflated ? 8 : 0, 10);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Uint8Array.from(Buffer.concat([...parts, centralBuf, eocd])).buffer;
}

const XLSX_FILES = {
  "xl/workbook.xml": '<?xml version="1.0"?><workbook><sheets><sheet name="成绩" sheetId="1" r:id="rId1"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  "xl/sharedStrings.xml": '<?xml version="1.0"?><sst>' +
    "<si><t>2026 秋季学期数学成绩报告</t></si><si><t>制表日期：2026-12-26</t></si>" +
    "<si><t>考号</t></si><si><t>姓名</t></si><si><t>数学分数</t></si><si><t>名次</t></si>" +
    "<si><t>20260001</t></si><si><t>张&amp;三</t></si><si><t>20260002</t></si><si><t>李四</t></si></sst>",
  "xl/worksheets/sheet1.xml": '<?xml version="1.0"?><worksheet><sheetData>' +
    '<row r="1"><c r="A1" t="s"><v>0</v></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>1</v></c></row>' +
    '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" t="s"><v>3</v></c><c r="C3" t="s"><v>4</v></c><c r="D3" t="s"><v>5</v></c></row>' +
    '<row r="4"><c r="A4" t="s"><v>6</v></c><c r="B4" t="s"><v>7</v></c><c r="C4"><v>88</v></c><c r="D4"><v>1</v></c></row>' +
    '<row r="5"><c r="A5" t="s"><v>8</v></c><c r="B5" t="s"><v>9</v></c><c r="C5"><v>92</v></c><c r="D5"><v>2</v></c></row>' +
    '<row r="6"><c r="A6"/></row>' +
    "</sheetData></worksheet>",
};

test("xlsx 报告：解压 ZIP、定位表头行并映射到导入数据", async () => {
  const buf = await makeXlsxBuffer(XLSX_FILES, ["xl/worksheets/sheet1.xml", "xl/sharedStrings.xml"]);
  const rows = await api.parseXlsx(buf);
  assert.equal(rows.length, 6);
  assert.deepEqual(Array.from(rows[2]), ["考号", "姓名", "数学分数", "名次"]);
  assert.equal(rows[3][1], "张&三");

  const state = await api.readImportFile({ name: "成绩报告.xlsx", arrayBuffer: async () => buf });
  assert.equal(state.headerRow, 2);
  assert.equal(state.columns.exam_no, 0);
  assert.equal(state.columns.name, 1);
  assert.equal(state.columns.score, 2);

  const result = api.rowsToImportData(state, 100);
  assert.equal(result.errors.length, 0);
  assert.equal(result.data.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(result.data[0])), {
    exam_no: "20260001", name: "张&三", score: 88,
    class_name: api.FIXED_CLASS, rank: 1, remark: null,
  });
});

test("CSV 与 Excel 报告共用表头识别，分数列可手动覆盖", () => {
  assert.equal(api.normalizeHeaderCell("考号(准考证号)"), "考号");
  assert.equal(api.locateHeaderRow([["学校成绩报告"], ["考号", "姓名", "语文"], ["20260001", "张三", "90"]]), 1);
  assert.equal(api.locateHeaderRow([["没有表头的文件"]]), -1);

  const rows = [["考号", "姓名", "语文", "名次"], ["20260001", "张三", "90", "1"]];
  const auto = api.rowsToImportData(rows, 100);
  assert.equal(auto.errors.length, 0);
  assert.equal(auto.data[0].score, 90); // 列名不规范时按数值分布推断出「语文」列
  const picked = api.rowsToImportData(rows, 100, { scoreColumn: 3 });
  assert.equal(picked.errors.length, 0);
  assert.equal(picked.data[0].score, 1); // 手动指定优先级更高
  assert.equal(picked.data[0].class_name, api.FIXED_CLASS);
  assert.equal(api.FIXED_CLASS, "高三19");
});

test("多工作表 + 多科成绩单：自动选工作表并按考试科目挑分数列", async () => {
  const files = {
    "xl/workbook.xml": '<?xml version="1.0"?><workbook><sheets><sheet name="说明" sheetId="1" r:id="rId1"/><sheet name="成绩表" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<?xml version="1.0"?><Relationships>' +
      '<Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<?xml version="1.0"?><sst>' +
      "<si><t>制表说明</t></si><si><t>学号</t></si><si><t>姓名</t></si><si><t>语文</t></si><si><t>数学</t></si>" +
      "<si><t>英语</t></si><si><t>班级名次</t></si><si><t>20260001</t></si><si><t>张三</t></si>" +
      "<si><t>20260002</t></si><si><t>李四</t></si></sst>",
    "xl/worksheets/sheet1.xml": '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": '<?xml version="1.0"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c><c r="C2" t="s"><v>3</v></c>' +
      '<c r="D2" t="s"><v>4</v></c><c r="E2" t="s"><v>5</v></c><c r="F2" t="s"><v>6</v></c></row>' +
      '<row r="3"><c r="A3" t="s"><v>7</v></c><c r="B3" t="s"><v>8</v></c><c r="C3"><v>80</v></c>' +
      '<c r="D3"><v>95</v></c><c r="E3"><v>77</v></c><c r="F3"><v>1</v></c></row>' +
      '<row r="4"><c r="A4" t="s"><v>9</v></c><c r="B4" t="s"><v>8</v></c><c r="C4"><v>85</v></c>' +
      '<c r="D4"><v>91</v></c><c r="E4"><v>88</v></c><c r="F4"><v>2</v></c></row>' +
      "</sheetData></worksheet>",
  };
  const buf = await makeXlsxBuffer(files, ["xl/worksheets/sheet2.xml"]);
  const sheets = await api.parseXlsxSheets(buf);
  assert.equal(sheets.length, 2);

  const state = await api.readImportFile({ name: "年级成绩单.xlsx", arrayBuffer: async () => buf },
    { subject: "数学", fullScore: 100 });
  assert.equal(state.sheetName, "成绩表");
  assert.equal(state.headerRow, 1);
  assert.equal(state.columns.score, 3); // 数学列，而非总分/语文
  assert.ok(state.scoreReason.includes("数学"));

  const r = api.rowsToImportData(state, 100);
  assert.equal(r.errors.length, 0);
  assert.equal(r.data.length, 2);
  assert.equal(r.data[0].score, 95);
  assert.equal(r.data[1].score, 91);
  assert.equal(r.data[0].class_name, "高三19");
});

test("无姓名列的成绩单：用考号生成固定花名册序号", () => {
  const rows = [["考号", "语文"], ["20260001", "90"], ["20260002", "85"]];
  const state = api.analyzeImportRows(rows, { subject: "语文" });
  assert.equal(state.columns.name, -1);
  assert.equal(state.columns.score, 1);
  const r = api.rowsToImportData(state, 100);
  assert.equal(r.errors.length, 0);
  assert.equal(r.data[0].name, "20260001");
});
