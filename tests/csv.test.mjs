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
    "\nglobalThis.__API__ = { normalizeName, normalizeExamNo, sha256Hex, parseCsv, rowsToImportData, buildCsvTemplate, el, formatTime, statusText, parseXlsx, parseXlsxSheets, analyzeImportRows, analyzeImportWorkbook, locateHeaderRow, detectColumns, normalizeHeaderCell, colIndexToLetters, readImportFile, formatSubScores, detectSubScoreColumns, toLocalInput, beijingInputToIso, api, FIXED_CLASS };"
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

test("行校验捕获重复姓名、超满分与公式注入；考号留空由名单重分配", () => {
  const rows = api.parseCsv(api.buildCsvTemplate());
  const ok = api.rowsToImportData(rows, 100);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.data.length, 2);
  assert.equal(ok.data[0].exam_no, "");
  assert.equal(ok.data[0].name, "刘语萱");
  assert.equal(ok.data[1].exam_no, "");

  const bad = api.parseCsv("姓名,分数\n刘语萱,88\n刘语萱,120\n=1+1,90\n");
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
    exam_no: "", name: "张&三", score: 88,
    class_name: api.FIXED_CLASS, rank: 1, remark: null, sub_scores: [],
  });
  assert.equal(result.data[1].exam_no, ""); // 成绩单里的考号列一律不采信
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
      '<row r="4"><c r="A4" t="s"><v>9</v></c><c r="B4" t="s"><v>9</v></c><c r="C4"><v>85</v></c>' +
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
  assert.equal(r.data[0].exam_no, "");
});

test("无姓名列的成绩单被拒绝：考号不再采信", () => {
  const rows = [["考号", "语文"], ["20260001", "90"], ["20260002", "85"]];
  const state = api.analyzeImportRows(rows, { subject: "语文" });
  assert.equal(state.columns.name, -1);
  assert.equal(state.columns.score, 1);
  assert.throws(() => api.rowsToImportData(state, 100), /必须包含「姓名」列/);
});

// ===== 仅有姓名列（无考号）的成绩单 =====
// 考号留空交由数据库 resolve_exam_no 按姓名反查；表头定位放宽到姓名列
const NAME_ONLY_ROWS = [
  ["姓名", "总分", "客观题", "主观题", "1", "2", "3", "4"],
  ["刘语萱", "78", "25", "53", "25", "10", "40", "3"],
];

test("仅姓名成绩单：表头定位、分数列与考号留空", () => {
  assert.equal(api.locateHeaderRow(NAME_ONLY_ROWS), 0);
  const state = api.analyzeImportRows(NAME_ONLY_ROWS, { subject: "总分" });
  assert.equal(state.columns.exam_no, -1);
  assert.equal(state.columns.name, 0);
  assert.equal(state.columns.score, 1);
  assert.equal(state.dataRows, 1);
  const r = api.rowsToImportData(state, 100);
  assert.equal(r.errors.length, 0);
  assert.equal(r.data.length, 1);
  assert.equal(r.data[0].exam_no, "");   // 由数据库按姓名反查补全
  assert.equal(r.data[0].name, "刘语萱");
  assert.equal(r.data[0].score, 78);
  assert.equal(r.data[0].class_name, "高三19");
});

test("仅姓名成绩单：姓名重复与姓名为空被拦截", () => {
  const dup = api.rowsToImportData([["姓名", "分数"], ["刘语萱", "78"], ["刘语萱", "90"]], 100);
  assert.ok(dup.errors.some((e) => e.includes("姓名 刘语萱 重复")));
  const blank = api.rowsToImportData([["姓名", "分数"], ["", "78"]], 100);
  assert.ok(blank.errors.some((e) => e.includes("姓名为空")));
  assert.ok(blank.errors.some((e) => e.includes("无考号列时无法反查考号")));
});

test("既无考号也无姓名时拒绝导入", () => {
  assert.throws(() => api.rowsToImportData([["分数"], ["88"]], 100), /未识别成绩单/);
});

test("说明行含「姓名」字样不会被误判为表头", () => {
  const rows = [["本次考试姓名统计"], ["姓名", "总分"], ["刘语萱", "78"]];
  assert.equal(api.locateHeaderRow(rows), 1);
  const state = api.analyzeImportRows(rows);
  assert.equal(state.headerRow, 1);
  assert.equal(state.columns.exam_no, -1);
  assert.equal(api.rowsToImportData(state, 100).data[0].name, "刘语萱");
});

test("xlsx 仅姓名成绩单（数字表头/多列数值）可走完整解析链路", async () => {
  const files = {
    "xl/workbook.xml": '<?xml version="1.0"?><workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Sheet2" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<?xml version="1.0"?><Relationships>' +
      '<Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<?xml version="1.0"?><sst>' +
      '<si><t>姓名</t></si><si><t>总分</t></si><si><t>客观题</t></si><si><t>主观题</t></si><si><t>刘语萱</t></si></sst>',
    "xl/worksheets/sheet1.xml": '<?xml version="1.0"?><worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>' +
      '<c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c>' +
      '<c r="E1"><v>1</v></c><c r="F1"><v>2</v></c><c r="G1"><v>3</v></c><c r="H1"><v>4</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>78</v></c><c r="C2"><v>25</v></c>' +
      '<c r="D2"><v>53</v></c><c r="E2"><v>25</v></c><c r="F2"><v>10</v></c>' +
      '<c r="G2"><v>40</v></c><c r="H2"><v>3</v></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": '<?xml version="1.0"?><worksheet><sheetData/></worksheet>',
  };
  const buf = await makeXlsxBuffer(files, ["xl/worksheets/sheet1.xml"]);
  const state = await api.readImportFile({ name: "新建 XLSX 工作表.xlsx", arrayBuffer: async () => buf },
    { subject: "总分", fullScore: 100 });
  assert.equal(state.sheetName, "Sheet1");
  assert.equal(state.sheets.length, 1);
  assert.equal(state.headerRow, 0);
  assert.equal(state.columns.exam_no, -1);
  assert.equal(state.columns.score, 1);
  const r = api.rowsToImportData(state, 100);
  assert.equal(r.errors.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(r.data[0])), {
    exam_no: "", name: "刘语萱", score: 78,
    class_name: "高三19", rank: null, remark: null,
    sub_scores: [
      { label: "客观题", score: 25 }, { label: "主观题", score: 53 },
      { label: "1", score: 25 }, { label: "2", score: 10 },
      { label: "3", score: 40 }, { label: "4", score: 3 },
    ],
  });
});

test("学生端考号提示、CSV 模板与考试编辑/删除能力就绪", () => {
  assert.ok(html.includes("考号为202419+学号"));
  assert.ok(html.includes('placeholder: "请输入考号，如 20241901"'));
  assert.ok(!api.buildCsvTemplate().includes("考号")); // 模板不再含考号列
  assert.equal(typeof api.api.updateExam, "function");
  assert.equal(typeof api.api.deleteExam, "function");
  assert.ok(html.includes('className: "btn small", type: "button", onClick: () => renderEditPanel(exam)'));
  assert.match(api.toLocalInput("2026-12-26T12:00:00Z"), /^2026-12-26T20:00$/);
  assert.equal(new Date(api.beijingInputToIso("2026-12-26T20:00")).toISOString(), "2026-12-26T12:00:00.000Z");
});

test("旧浏览器不支持 DecompressionStream('deflate-raw') 时纯 JS 解压兜底", async () => {
  // 混入一段高度重复的大文本，确保 ZIP 里出现动态 Huffman 压缩块
  const files = {
    ...XLSX_FILES,
    "xl/theme/theme1.xml": '<?xml version="1.0"?><theme>' + "重复文本ABCDEF".repeat(600) + "</theme>",
  };
  const buf = await makeXlsxBuffer(files, Object.keys(files));
  const saved = sandbox.DecompressionStream;
  delete sandbox.DecompressionStream;
  try {
    const rows = await api.parseXlsx(buf);
    assert.equal(rows.length, 6);
    assert.deepEqual(Array.from(rows[2]), ["考号", "姓名", "数学分数", "名次"]);
    const state = await api.readImportFile({ name: "成绩报告.xlsx", arrayBuffer: async () => buf });
    const result = api.rowsToImportData(state, 100);
    assert.equal(result.errors.length, 0);
    assert.equal(result.data[0].name, "张&三");
    assert.equal(result.data[0].exam_no, "");
  } finally {
    sandbox.DecompressionStream = saved;
  }
});

test("小题分列识别、格式化与学生端展示", () => {
  assert.equal(api.formatSubScores([]), "-");
  assert.equal(api.formatSubScores([{ label: "1", score: 25 }, { label: "客观题", score: 53 }]), "1:25 · 客观题:53");
  const header = ["姓名", "总分", "1", "第2题", "名次", "备注"];
  const cols = api.detectSubScoreColumns(header, header,
    [header, ["刘语萱", "78", "25", "10", "1", ""]], 0,
    { name: 0, score: 1, exam_no: -1, rank: 4, class_name: -1, remark: 5 }, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(cols)), [
    { index: 2, label: "1" }, { index: 3, label: "第2题" },
  ]);
  assert.ok(html.includes("小题分明细"));
  assert.ok(html.includes('className: "sub-score-grid"'));
  assert.ok(html.includes("formatSubScores(r.sub_scores)"));
  assert.ok(html.includes("考试名称,考试时间,科目,班级,分数,满分,得分率,名次,备注,小题分"));
});
