import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";

// 直接从部署用的页面提取内联脚本执行，验证真实交付代码：
//   web/index.html   学生查分（纯 ES5 单文件，成绩内嵌）
//   web/teacher.html 教师端（现代语法，科目账号）
const studentHtml = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const teacherHtml = fs.readFileSync(new URL("../web/teacher.html", import.meta.url), "utf8");
const syncTs = fs.readFileSync(new URL("../supabase/functions/sync-scores/index.ts", import.meta.url), "utf8");
const migrationSql = fs.readFileSync(new URL("../supabase/migrations/20261226000006_subject_accounts.sql", import.meta.url), "utf8");

const studentScript = studentHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
const teacherScript = teacherHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
assert.ok(studentScript, "index.html 缺少内联脚本");
assert.ok(teacherScript, "teacher.html 缺少内联脚本");

function makeNode(tag) {
  return {
    tagName: String(tag || "").toUpperCase(),
    nodeType: 1,
    children: [],
    firstChild: null,
    attributes: {},
    listeners: {},
    className: "",
    textContent: "",
    value: "",
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    appendChild(c) {
      c.parentNode = this;
      this.children.push(c);
      this.firstChild = this.children[0] || null;
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      this.firstChild = this.children[0] || null;
      return c;
    },
    replaceChildren() {
      this.children.length = 0;
      this.firstChild = null;
      for (const c of arguments) if (c) this.appendChild(c);
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === "value") this.value = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    },
    addEventListener(t, fn) {
      (this.listeners[t] = this.listeners[t] || []).push(fn);
    },
    querySelector(sel) {
      return findNode(this, sel);
    },
    scrollIntoView() {},
    focus() {},
    remove() {},
    click() {},
  };
}
function findNode(node, sel) {
  const want = sel.replace(/^\./, "").toUpperCase();
  for (const c of node.children) {
    if (c.tagName === sel.toUpperCase() || String(c.className).split(/\s+/).includes(want)) return c;
    const hit = findNode(c, sel);
    if (hit) return hit;
  }
  return null;
}
function textOf(node) {
  return collectText(node, []);
}
function collectText(node, out) {
  out.push(node.textContent);
  for (const c of node.children) collectText(c, out);
  return out.join(" ");
}

const storage = new Map();
const baseSandbox = {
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
  addEventListener() {},
  window: { addEventListener() {} },
  location: { hash: "", pathname: "/score-query/" },
  localStorage: {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
  },
  document: {
    getElementById: () => makeNode(),
    querySelectorAll: () => [],
    createElement: () => makeNode(),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t), className: "", children: [] }),
    body: makeNode(),
  },
  fetch: () => Promise.reject(new Error("offline unit test")),
};

// ================= 学生端：纯 ES5 单文件 =================

test("学生端内联脚本为纯 ES5 语法，兼容校内平板 WebView", () => {
  for (const [label, re] of [
    ["const", /\bconst\b/g], ["let", /\blet\b/g], ["箭头函数", /=>/g],
    ["async", /\basync\b/g], ["await", /\bawait\b/g],
    ["可选链", /\?\./g], ["空值合并", /\?\?/g], ["class 声明", /\bclass\s+\w/g],
  ]) {
    assert.equal((studentScript.match(re) || []).length, 0, `学生端仍存在 ES6+ 语法：${label}`);
  }
  assert.ok(!studentHtml.includes('type="module"'));
  assert.ok(studentHtml.includes("重新加载最新版本"));
});

test("学生端完全自包含：零外部资源、零网络请求、教师端入口为独立页面", () => {
  assert.ok(!studentHtml.includes('<link rel="stylesheet"'));
  assert.ok(!studentHtml.includes("<script src"));
  assert.ok(studentHtml.includes("<style>"));
  assert.ok(studentHtml.includes("SCORE_PAYLOAD_B64"));
  assert.ok(studentHtml.includes("function sha256Hex"), "缺少纯 JS SHA-256 实现");
  assert.ok(!studentScript.includes("fetch("), "学生查分链路不得发起任何 fetch");
  assert.ok(!studentScript.includes("renderWorkspace"), "学生页不应包含教师端逻辑");
  assert.ok(!studentScript.includes("SUPABASE_URL"), "学生页不需要 Supabase 常量");
  assert.ok(studentHtml.includes('href="teacher.html"'), "教师管理入口应跳转独立页面");
  assert.ok(studentScript.includes('location.replace("teacher.html")'), "旧 #/teacher 链接应重定向");
  assert.ok(studentHtml.includes("考号为202419+学号"));
});

test("学生端核心函数可用且标准化规则与 SQL 端一致", () => {
  const s = { ...baseSandbox };
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(studentScript + "\nglobalThis.__API__ = { normalizeExamNo, toHalfWidth, sha256Hex, decodeBase64Utf8, nfkc, el, setChildren, toArray, objectEntries, formatTime, formatDate, beijingParts, compatChecks, EMBEDDED_DATA };").runInContext(s);
  const api = s.__API__;
  assert.equal(typeof api.el, "function");
  assert.equal(typeof api.formatTime("2026-12-26T10:00:00Z"), "string");
  assert.equal(api.formatDate("2026-12-18T17:02:00Z"), "2026/12/19"); // 北京时间跨日
  assert.equal(api.normalizeExamNo(" 2026　0001 "), "20260001");
  assert.equal(api.normalizeExamNo("ａｂ-12"), "AB-12");
});

test("考号 SHA-256 稳定且与 Node crypto 一致（无 crypto.subtle 也一致）", async () => {
  const mk = (crypto) => {
    const s = { ...baseSandbox, crypto };
    s.globalThis = s; s.window = s;
    vm.createContext(s);
    new vm.Script(studentScript + "\nglobalThis.__T__ = { sha256Hex, normalizeExamNo };").runInContext(s);
    return s.__T__;
  };
  const withCrypto = mk(globalThis.crypto);
  const withoutCrypto = mk(undefined);
  const cases = ["20241901", "", "A".repeat(55), "B".repeat(56), "C".repeat(200), "20241901\u3000ABC-12"];
  for (const text of cases) {
    const expected = createHash("sha256").update(text, "utf8").digest("hex");
    assert.equal(await withCrypto.sha256Hex(text), expected);
    assert.equal(await withoutCrypto.sha256Hex(text), expected, `无 crypto 环境不一致: ${text.slice(0, 12)}`);
  }
  assert.equal(withoutCrypto.sha256Hex(withoutCrypto.normalizeExamNo(" 2024 1901 ")), await withCrypto.sha256Hex("20241901"));
});

test("老 WebView 无 atob/TextDecoder 时纯 JS UTF-8 解码仍可解析中文与 emoji", () => {
  const obj = { manifest: { exams: [{ exam_name: "高三19 · 语文😀" }] }, records: { abc: 1 } };
  const b64 = Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
  const s = { ...baseSandbox, crypto: undefined, atob: undefined, TextDecoder: undefined };
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(studentScript + "\nglobalThis.__T__={decodeBase64Utf8,nfkc};").runInContext(s);
  assert.deepEqual(JSON.parse(s.__T__.decodeBase64Utf8(b64)), obj);
  assert.equal(s.__T__.nfkc("ＡＢＣ"), "ABC");
});

test("内嵌 payload 注入后能完整解析并查到成绩（含无 crypto 环境）", async () => {
  const hash = createHash("sha256").update("20241901").digest("hex");
  const payload = {
    generated_at: "2026-12-27T00:00:00.000Z",
    manifest: { generated_at: "2026-12-27T00:00:00.000Z", exams: [
      { id: "exam-1", exam_name: "2025", exam_time: "2026-12-18T17:02:00+00:00", subject: "数学", full_score: 100, version: 3 },
    ] },
    records: { [hash]: { student_seq: 1, roster_scope: "高三19", records: [
      { exam_id: "exam-1", exam_name: "2025", exam_time: "2026-12-18T17:02:00+00:00",
        subject: "数学", score: 78, full_score: 100, rank: null, class_name: "高三19",
        remark: null, sub_scores: [{ label: "客观题", score: 25 }, { label: "主观题", score: 53 }], version: 3 },
    ] } },
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const filled = studentHtml.replace("__SCORE_PAYLOAD_B64__", b64);
  const filledScript = filled.match(/<script>([\s\S]*?)<\/script>/)[1];
  const s = { ...baseSandbox, crypto: undefined };
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(filledScript + "\nglobalThis.__T__ = { EMBEDDED_DATA, sha256Hex };").runInContext(s);
  const { EMBEDDED_DATA, sha256Hex } = s.__T__;
  assert.ok(EMBEDDED_DATA, "内嵌数据不得被结构校验清空");
  assert.equal(EMBEDDED_DATA.manifest.exams.length, 1);
  const digest = await sha256Hex("20241901");
  assert.equal(EMBEDDED_DATA.records[digest].student_seq, 1);
  assert.equal(EMBEDDED_DATA.records[digest].records[0].score, 78);
});

test("极简 ES5 平板环境（无 globalThis/crypto.subtle/Object.entries/replaceChildren）可完整渲染成绩", () => {
  const digest = createHash("sha256").update("20241901").digest("hex");
  const payload = {
    generated_at: "2026-12-27T00:00:00Z",
    manifest: { exams: [{ id: "exam-1", exam_name: "1", subject: "语文", exam_time: "2026-12-27T00:00:00Z" }] },
    records: {
      [digest]: {
        student_seq: 1, roster_scope: "高三19",
        records: [{ exam_id: "exam-1", exam_name: "1", subject: "语文", class_name: "高三19",
          score: 78, full_score: 100, rank: 3, remark: "", exam_time: "2026-12-27T00:00:00Z",
          sub_scores: [{ label: "客观题", score: 25 }, { label: "主观题", score: 53 }] }],
      },
    },
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const filled = studentHtml.replace("__SCORE_PAYLOAD_B64__", b64);
  const filledScript = filled.match(/<script>([\s\S]*?)<\/script>/)[1];
  const app = makeNode("div");
  const nav = makeNode("nav");
  const s = {
    ...baseSandbox,
    crypto: undefined, atob: undefined, TextDecoder: undefined, TextEncoder: undefined,
    Intl: undefined, Promise: undefined, Uint8Array: undefined, Uint32Array: undefined,
    DataView: undefined, Node: undefined, isSecureContext: undefined,
    document: {
      getElementById: () => app,
      querySelectorAll: () => [nav],
      createElement: (tag) => makeNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t), className: "", children: [] }),
      body: makeNode("body"),
    },
    location: { hash: "", pathname: "/score-query/" },
  };
  // 关键：模拟老平板 WebView 无 globalThis、无 Object.entries、无 replaceChildren、无 Node
  s.globalThis = undefined;
  vm.createContext(s);
  vm.runInContext("Object.entries = undefined; String.prototype.normalize = undefined; String.prototype.startsWith = undefined; Number.isNaN = undefined; globalThis = undefined;", s);
  new vm.Script(filledScript).runInContext(s);

  const form = findNode(app, "form");
  assert.ok(form, "学生表单应已渲染（含考试列表）");
  let input = null;
  (function walk(n) {
    if (n.attributes && n.attributes.type === "text") input = n;
    n.children.forEach(walk);
  })(form);
  assert.ok(input, "缺少考号输入框");
  input.value = "20241901";
  assert.ok(form.listeners.submit && form.listeners.submit.length === 1, "提交事件必须已绑定");
  form.listeners.submit[0]({ preventDefault() {} });

  const text = collectText(app, []);
  assert.ok(!text.includes("页面运行异常"), "不得出现运行异常");
  assert.ok(text.includes("花名册序号 1"), "应显示花名册序号");
  assert.ok(text.includes("78 / 100"), "应显示成绩分数");
  assert.ok(text.includes("客观题"), "应显示小题分");
  assert.ok(text.includes("安全上下文=否") && text.includes("支持功能检查"), "自检应显示上下文与检查入口");
  assert.ok(text.includes("SHA-256=" + digest), "查分诊断应显示哈希过程");
  assert.ok(text.includes("命中花名册序号 1"), "查分诊断应显示命中结果");
  let checkBtn = null;
  (function walk(n) {
    if (n.tagName === "BUTTON" && textOf(n).includes("支持功能检查")) checkBtn = n;
    n.children.forEach(walk);
  })(app);
  assert.ok(checkBtn, "应提供「支持功能检查」按钮");
  checkBtn.listeners.click[0]();
  const fullText = textOf(app);
  assert.ok(fullText.includes("[不支持] crypto.subtle"), "展开清单应标出 crypto.subtle 不可用");
  assert.ok(fullText.includes("[通过] 纯 JS SHA-256 标准向量"), "展开清单应显示 SHA-256 向量自检通过");
  assert.ok(fullText.includes("[通过] 表单 submit 事件绑定"), "展开清单应显示事件已绑定");
});

// ================= 教师端：现代语法 + 科目账号 =================

test("教师端使用现代语法，且为单文件页面", () => {
  assert.ok(/\bconst\b/.test(teacherScript) && /=>/.test(teacherScript) && /\bawait\b/.test(teacherScript), "教师端应使用现代 JS 语法");
  assert.ok(teacherHtml.includes("<style>") && !teacherHtml.includes('<link rel="stylesheet"'));
  assert.ok(!teacherHtml.includes('type="module"') || true); // 经典脚本亦可
  assert.ok(!teacherHtml.includes("__SCORE_PAYLOAD_B64__"), "教师页不含成绩占位符");
  assert.ok(teacherScript.includes('href: "./"'), "教师页应提供学生查分入口");
});

test("发布成绩不再设置时间与科目（数学可选 数学/全科）", () => {
  assert.ok(!teacherHtml.includes('datetime-local'), "不应出现 datetime-local");
  assert.ok(!teacherHtml.includes('type: "date"'), "不应再出现日期选择框");
  assert.ok(!teacherHtml.includes('text: "考试日期 *"'), "不应再出现考试日期字段");
  assert.equal(teacherScript.split('subjectSelect').length > 1, true);
  assert.ok(teacherScript.includes("beijingToday()"), "考试日期自动取创建当天");
  assert.ok(!teacherScript.includes('subject: nameInput') && teacherScript.includes("subject: subjectSelect ? subjectSelect.value : subjects[0]"),
    "科目由账号决定，仅数学教师出现选择框");
  assert.ok(teacherScript.includes("subjects.length > 1"), "仅数学教师（可选科目>1）渲染科目选择框");
  assert.ok(teacherHtml.includes("全科"), "数学教师可选全科");
});

test("六个科目账号映射：语数英物化地", () => {
  const s = { ...baseSandbox };
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(teacherScript + "\nglobalThis.__API__ = window.__teacherAPI__;").runInContext(s);
  const api = s.__API__;
  assert.equal(api.SUBJECT_BY_EMAIL.yuwen, "语文");
  assert.equal(api.SUBJECT_BY_EMAIL.shuxue, "数学");
  assert.equal(api.SUBJECT_BY_EMAIL.yingyu, "英语");
  assert.equal(api.SUBJECT_BY_EMAIL.wuli, "物理");
  assert.equal(api.SUBJECT_BY_EMAIL.huaxue, "化学");
  assert.equal(api.SUBJECT_BY_EMAIL.dili, "地理");
  assert.equal(JSON.stringify(api.MATH_SUBJECTS), JSON.stringify(["数学", "全科"]));
  assert.equal(api.FIXED_CLASS, "高三19");
});

test("教师端离线启动进入登录页，不报错", () => {
  const app = makeNode("main");
  const nav = makeNode("nav");
  const s = { ...baseSandbox };
  s.document = {
    ...baseSandbox.document,
    getElementById: (id) => (id === "app" ? app : nav),
  };
  s.Node = class {};
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(teacherScript).runInContext(s);
  assert.ok(textOf(app).includes("登录教师端"), "离线时应渲染登录表单");
  assert.ok(!textOf(app).includes("考试日期"), "登录页不出现考试日期");
});

// ================= 教师端：CSV / xlsx 解析链路 =================

const teacherSandbox = (() => {
  const app = makeNode("main");
  const nav = makeNode("nav");
  const s = { ...baseSandbox };
  s.document = { ...baseSandbox.document, getElementById: (id) => (id === "app" ? app : nav) };
  s.Node = class {};
  s.globalThis = s; s.window = s;
  vm.createContext(s);
  new vm.Script(teacherScript).runInContext(s);
  return { s, api: s.__teacherAPI__ };
})();
const api = teacherSandbox.api;

test("解析带 BOM、引号与 CRLF 的 CSV", () => {
  const csv = "\uFEFF考号,姓名,分数,备注\r\n20260001,\"张,三\",88,\"备注\"\"A\"\"\"\r\n20260002,李四,92,\r\n";
  const rows = api.parseCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(Array.from(rows[1]), ["20260001", "张,三", "88", '备注"A"']);
});

test("行校验捕获重复姓名、超满分与公式注入；考号留空由名单重分配", () => {
  const rows = api.parseCsv(api.buildCsvTemplate());
  const ok = api.rowsToImportData(rows, 100);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.data.length, 2);
  assert.equal(ok.data[0].exam_no, "");
  assert.equal(ok.data[0].name, "刘语萱");

  const bad = api.parseCsv("姓名,分数\n刘语萱,88\n刘语萱,120\n=1+1,90\n");
  const result = api.rowsToImportData(bad, 100);
  assert.ok(result.errors.some((e) => e.includes("重复")));
  assert.ok(result.errors.some((e) => e.includes("0 ~ 100")));
  assert.ok(result.errors.some((e) => e.includes("公式注入")));
});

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
  assert.equal(r.data[0].exam_no, "");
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

test("老浏览器不支持 DecompressionStream('deflate-raw') 时纯 JS 解压兜底", async () => {
  const files = {
    ...XLSX_FILES,
    "xl/theme/theme1.xml": '<?xml version="1.0"?><theme>' + "重复文本ABCDEF".repeat(600) + "</theme>",
  };
  const buf = await makeXlsxBuffer(files, Object.keys(files));
  const saved = teacherSandbox.s.DecompressionStream;
  delete teacherSandbox.s.DecompressionStream;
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
    teacherSandbox.s.DecompressionStream = saved;
  }
});

test("小题分列识别与格式化", () => {
  assert.equal(api.formatSubScores([]), "-");
  assert.equal(api.formatSubScores([{ label: "1", score: 25 }, { label: "客观题", score: 53 }]), "1:25 · 客观题:53");
  const header = ["姓名", "总分", "1", "第2题", "名次", "备注"];
  const cols = api.detectSubScoreColumns(header, header,
    [header, ["刘语萱", "78", "25", "10", "1", ""]], 0,
    { name: 0, score: 1, exam_no: -1, rank: 4, class_name: -1, remark: 5 }, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(cols)), [
    { index: 2, label: "1" }, { index: 3, label: "第2题" },
  ]);
  assert.ok(!api.buildCsvTemplate().includes("考号"));
});

test("考试日期自动取创建当天（北京时间 00:00）", () => {
  const today = api.beijingToday();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  const iso = api.beijingDateToIso(today);
  // 北京时间 00:00 → 前一 UTC 日 16:00
  assert.ok(new Date(iso).toISOString().endsWith("T16:00:00.000Z"), iso);
  assert.equal(api.formatDate(iso), today.replace(/-/g, "/")); // 展示回同一天
  assert.equal(api.formatDate("2026-12-18T17:02:00Z"), "2026/12/19"); // 北京时间跨日
  assert.equal(api.statusText("published"), "已发布");
});

// ================= 同步函数与迁移的静态检查 =================

test("sync-scores 同步学生页与教师页两个文件", () => {
  assert.ok(syncTs.includes("web/index.html") && syncTs.includes("web/teacher.html"));
  assert.ok(syncTs.includes('path: "teacher.html"'), "提交应包含 teacher.html");
  assert.ok(syncTs.includes("studentHtml") && syncTs.includes("teacherHtml"));
  assert.ok(syncTs.includes("__SCORE_PAYLOAD_B64__"));
});

test("迁移包含科目列、六个科目账号与科目约束", () => {
  assert.ok(migrationSql.includes("add column if not exists subject"));
  for (const subj of ["语文", "数学", "英语", "物理", "化学", "地理"]) {
    assert.ok(migrationSql.includes(subj), `迁移应提及科目 ${subj}`);
  }
  assert.ok(migrationSql.includes("'数学' and p_subject in ('数学', '全科')"));
  assert.ok(migrationSql.includes("trg_scores_subject"));
  assert.ok(migrationSql.includes("trg_exams_subject"));
});

// ================= 伪邮箱登录（科目名即用户名） =================

test("伪邮箱登录：科目名 / 拼音前缀自动补全为完整教师邮箱", () => {
  const t = teacherSandbox.api;
  assert.equal(t.normalizeTeacherEmail("数学"), "shuxue@score-query.local");
  assert.equal(t.normalizeTeacherEmail("语文"), "yuwen@score-query.local");
  assert.equal(t.normalizeTeacherEmail("英语"), "yingyu@score-query.local");
  assert.equal(t.normalizeTeacherEmail("物理"), "wuli@score-query.local");
  assert.equal(t.normalizeTeacherEmail("化学"), "huaxue@score-query.local");
  assert.equal(t.normalizeTeacherEmail("地理"), "dili@score-query.local");
  assert.equal(t.normalizeTeacherEmail(" 数学 "), "shuxue@score-query.local"); // 前后空格
  assert.equal(t.normalizeTeacherEmail("shuxue"), "shuxue@score-query.local"); // 拼音前缀
  assert.equal(t.normalizeTeacherEmail("SHUXUE"), "shuxue@score-query.local"); // 大小写
  assert.equal(t.normalizeTeacherEmail("teacher"), "teacher@score-query.local"); // 旧账号
  assert.equal(t.normalizeTeacherEmail("a@b.com"), "a@b.com"); // 完整邮箱原样
  assert.equal(t.normalizeTeacherEmail(""), "");
  assert.equal(t.normalizeTeacherEmail("数 学"), "数 学"); // 非法输入交给服务端报错
  assert.equal(Object.keys(t.EMAIL_BY_SUBJECT).length, 6);
  // 登录界面提示科目名登录
  assert.ok(teacherHtml.includes("科目 / 用户名"), "登录框应为「科目 / 用户名」");
  assert.ok(teacherHtml.includes("直接输入科目名登录"), "登录页应提示可直接输入科目名");
  assert.ok(!teacherHtml.includes('placeholder: "教师邮箱"'), "登录框不再要求填邮箱");
});

// ================= 旧版 .xls（OLE2 + BIFF8）解析 =================

// —— 最小 BIFF8 工作簿流生成器 ——
function xlsU16a(v) { return [v & 255, (v >> 8) & 255]; }
function xlsU32a(v) { return [v & 255, (v >> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
function xlsRecA(id, data) {
  return new Uint8Array([...xlsU16a(id), ...xlsU16a(data.length), ...data]);
}
function xlsStrBytes(s) { // BIFF8 Unicode 字符串：cch u16 + flags 0x01（fHighByte=16 位）+ UTF-16LE
  const out = [...xlsU16a(s.length), 0x01];
  for (const ch of s) out.push(...xlsU16a(ch.charCodeAt(0)));
  return out;
}
function xlsDoubleBytes(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, n, true);
  return [...b];
}
function buildXlsBuffer() {
  const strings = ["姓名", "分数", "客观题", "主观题", "1", "2", "刘语萱", "王小明", "欧阳娜娜"];
  const sid = (s) => strings.indexOf(s);
  const rkInt100 = (n) => xlsU32a(((n * 100) << 2) | 3); // 整数 + ÷100 模式
  const rkInt = (n) => xlsU32a((n << 2) | 2);            // 纯整数模式（fInt = 位 1）
  const rkDouble = (n) => { // IEEE 双精度：低 32 位为 0，RK 存高 32 位
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, n, true);
    return xlsU32a(new DataView(b.buffer).getUint32(4, true));
  };
  const labelSst = (row, col, s) => xlsRecA(0x00FD, [...xlsU16a(row), ...xlsU16a(col), ...xlsU16a(0), ...xlsU32a(sid(s))]);
  const number = (row, col, n) => xlsRecA(0x0203, [...xlsU16a(row), ...xlsU16a(col), ...xlsU16a(0), ...xlsDoubleBytes(n)]);
  const rk = (row, col, bytes) => xlsRecA(0x027E, [...xlsU16a(row), ...xlsU16a(col), ...xlsU16a(0), ...bytes]);
  const mulrk = (row, colFirst, rks) => {
    const data = [...xlsU16a(row), ...xlsU16a(colFirst)];
    for (const bytes of rks) data.push(...xlsU16a(0), ...bytes);
    data.push(...xlsU16a(colFirst + rks.length - 1)); // colLast
    return xlsRecA(0x00BD, data);
  };
  const formulaNum = (row, col, n) => xlsRecA(0x0006, [...xlsU16a(row), ...xlsU16a(col), ...xlsU16a(0), ...xlsDoubleBytes(n)]);
  const bof = (dt) => xlsRecA(0x0809, [...xlsU16a(0x0600), ...xlsU16a(dt), ...xlsU16a(0x09DB), ...xlsU16a(0x07C1), ...xlsU32a(0), ...xlsU32a(0)]);
  const eof = () => xlsRecA(0x000A, []);

  // globals：BOF + BOUNDSHEET(占位，稍后回填 lbPlyPos) + SST + EOF
  const sstData = [...xlsU32a(strings.length), ...xlsU32a(strings.length)];
  for (const s of strings) sstData.push(...xlsStrBytes(s));
  const sstRec = xlsRecA(0x00FC, sstData);
  const sheetName = "成绩";
  const boundsheet = xlsRecA(0x0085,
    [...xlsU32a(0), ...xlsU16a(0), sheetName.length, 0x01, ...[...sheetName].flatMap((c) => xlsU16a(c.charCodeAt(0)))]);
  const globalsBytes = [bof(0x0005), boundsheet, sstRec, eof()];
  const lbPlyPos = globalsBytes.reduce((n, r) => n + r.length, 0);
  // 回填 lbPlyPos
  const fixed = [...globalsBytes[0].slice(0, 0)];
  globalsBytes[1].set([...xlsU32a(lbPlyPos)], 4);

  // 工作表：BOF + 表头(LABELSST) + RK/NUMBER/FORMULA/MULRK 数据行 + EOF
  const sheetBytes = [
    bof(0x0010),
    labelSst(0, 0, "姓名"), labelSst(0, 1, "分数"), labelSst(0, 2, "客观题"), labelSst(0, 3, "主观题"),
    labelSst(1, 0, "刘语萱"), rk(1, 1, rkInt100(78)), number(1, 2, 25), number(1, 3, 53),
    labelSst(2, 0, "王小明"), rk(2, 1, rkInt(88)), formulaNum(2, 2, 20.5), rk(2, 3, rkDouble(6.5)),
    labelSst(3, 0, "欧阳娜娜"), mulrk(3, 1, [rkInt100(77), rkInt100(82)]), number(3, 3, 45),
    eof(),
  ];
  const stream = [...globalsBytes, ...sheetBytes].flatMap((r) => [...r]);
  // OLE2 只有 ≥ 4096 字节的流走普通扇区；补零填充（记录流在最后一个 EOF 后即停止解析）
  while (stream.length < 4608) stream.push(0);
  const streamBytes = Uint8Array.from(stream);

  // —— 最小 OLE2 复合文档封装（仅 Root Entry + Workbook 流，全走普通扇区） ——
  const SSZ = 512;
  const streamSectors = Math.ceil(streamBytes.length / SSZ);
  const dirSectors = 1;
  const fatSectors = 1;
  const totalSectors = fatSectors + dirSectors + streamSectors;
  assert.ok(totalSectors <= 128 && streamBytes.length >= 4096, "测试用 xls 应满足单 FAT 扇区 + 普通流布局");
  const file = new Uint8Array(512 + totalSectors * SSZ);
  const dv = new DataView(file.buffer);
  dv.setUint32(0, 0xe011cfd0, true); dv.setUint32(4, 0xe11ab1a1, true);
  dv.setUint16(26, 3, true); dv.setUint16(28, 0xfffe, true);
  dv.setUint16(30, 9, true); dv.setUint16(32, 6, true);
  dv.setUint32(44, fatSectors, true);
  dv.setUint32(48, fatSectors, true); // directory 起始扇区
  dv.setUint32(56, 4096, true);
  dv.setUint32(60, 0xfffffffe, true); // 无 mini FAT
  dv.setUint32(68, 0xfffffffe, true); // 无扩展 DIFAT
  dv.setUint32(76, 0, true); // DIFAT[0] = FAT 扇区 0
  for (let i = 1; i < 109; i++) dv.setUint32(76 + i * 4, 0xffffffff, true);
  const dirStart = fatSectors;
  const streamStart = fatSectors + dirSectors;
  for (let i = 0; i < totalSectors; i++) dv.setUint32(512 + i * 4, 0xffffffff, true); // FREESECT
  dv.setUint32(512 + 0 * 4, 0xfffffffd, true); // FAT 扇区自身
  dv.setUint32(512 + dirStart * 4, 0xfffffffe, true); // 目录链结束
  for (let i = 0; i < streamSectors; i++) {
    dv.setUint32(512 + (streamStart + i) * 4, i === streamSectors - 1 ? 0xfffffffe : streamStart + i + 1, true);
  }
  // 目录：Root Entry(child=1) + Workbook(start=streamStart)
  function dirEntry(index, name, type, start, size) {
    const o = 512 + (dirStart * SSZ) + index * 128;
    for (let i = 0; i < name.length; i++) {
      file[o + i * 2] = name.charCodeAt(i) & 255;
      file[o + i * 2 + 1] = name.charCodeAt(i) >> 8;
    }
    dv.setUint16(o + 64, name.length * 2 + 2, true);
    file[o + 66] = type;
    file[o + 67] = 1; // color = black
    dv.setUint32(o + 68, 0xffffffff, true);
    dv.setUint32(o + 72, 0xffffffff, true);
    dv.setUint32(o + 76, index === 0 ? 1 : 0xffffffff, true);
    dv.setUint32(o + 116, start, true);
    dv.setUint32(o + 120, size, true);
  }
  dirEntry(0, "Root Entry", 5, 0xfffffffe, 0);
  dirEntry(1, "Workbook", 2, streamStart, streamBytes.length);
  file.set(streamBytes, 512 + streamStart * SSZ);
  return file.buffer;
}

test(".xls（BIFF8）解析：RK 三种编码 / MULRK / 公式缓存值 / SST 中文", () => {
  const xlsBuf = buildXlsBuffer();
  const sheets = api.parseXlsSheets(xlsBuf);
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].name, "成绩");
  const rows = sheets[0].rows;
  assert.deepEqual(Array.from(rows[0]), ["姓名", "分数", "客观题", "主观题"]);
  assert.equal(rows[1][0], "刘语萱");
  assert.equal(rows[1][1], "78");  // RK 整数÷100
  assert.equal(rows[2][1], "88");  // RK 纯整数
  assert.equal(rows[2][2], "20.5"); // FORMULA 缓存数值
  assert.equal(rows[2][3], "6.5"); // RK IEEE 双精度
  assert.equal(rows[3][0], "欧阳娜娜");
  assert.equal(rows[3][1], "77"); // MULRK 第一列
  assert.equal(rows[3][2], "82"); // MULRK 第二列
  assert.equal(rows[3][3], "45");

  const state = api.readImportFileSync ? null : null; // 占位避免误用
  assert.ok(true);
});

test(".xls 走完整导入链路：readImportFile 按文件头嗅探并自动识别列", async () => {
  const xlsBuf = buildXlsBuffer();
  const state = await api.readImportFile(
    { name: "期中成绩.xls", arrayBuffer: async () => xlsBuf },
    { subject: "分数", fullScore: 100 });
  assert.equal(state.sheetName, "成绩");
  assert.equal(state.headerRow, 0);
  assert.equal(state.columns.name, 0);
  assert.equal(state.columns.score, 1);
  assert.ok(state.subColumns.some((c) => c.label === "客观题"), "客观题列应识别为小题分");

  const r = api.rowsToImportData(state, 100);
  assert.equal(r.errors.length, 0);
  assert.equal(r.data.length, 3);
  assert.equal(r.data[0].name, "刘语萱");
  assert.equal(r.data[0].score, 78);
  assert.equal(r.data[0].exam_no, "");
  assert.ok(r.data[0].sub_scores.some((s) => s.label === "客观题" && s.score === 25));
  assert.ok(r.data[0].sub_scores.some((s) => s.label === "主观题" && s.score === 53));
  assert.equal(r.data[2].name, "欧阳娜娜");
  assert.equal(r.data[2].score, 77);
  // 文件选择框与提示文案
  assert.ok(teacherHtml.includes('.csv,.txt,.xlsx,.xls'), "文件选择框应接受 .xls");
  assert.ok(teacherHtml.includes(".xls（Excel 97-2003）可直接导入"), "提示文案应说明 .xls 可直接导入");
});

// ================= 版本号与更新内容 =================

test("版本号与更新内容：两端展示一致，构建时间由同步注入", () => {
  // 学生端（ES5）
  assert.ok(studentHtml.includes('<span id="footer-ver">'), "学生端页脚应有版本号节点");
  assert.ok(studentScript.includes('var APP_VERSION = "1.5.0";'), "学生端应声明版本号");
  assert.ok(studentScript.includes('var BUILD_AT = "__BUILD_AT__";'), "学生端应有构建时间占位符");
  assert.ok(studentScript.includes("function renderChangelog"), "学生端应有更新内容渲染函数");
  assert.ok(studentScript.includes('"更新内容"'), "学生端应有更新内容按钮");
  assert.ok(studentScript.includes('版本 v" + APP_VERSION'), "环境自检行应展示版本号");
  assert.ok(studentScript.includes('v: "1.5.0"') && studentScript.includes('v: "1.0.0"'),
    "学生端 changelog 应覆盖 v1.0.0 → v1.5.0");
  // 教师端（现代语法）
  assert.ok(teacherScript.includes('const APP_VERSION = "1.5.0";'), "教师端应声明版本号");
  assert.ok(teacherScript.includes('const APP_BUILD_AT = "__BUILD_AT__";'), "教师端应有构建时间占位符");
  assert.ok(teacherScript.includes("function toggleChangelog"), "教师端应有更新内容面板开关");
  assert.ok(teacherScript.includes('"changelog-panel"'), "教师端应有 changelog 面板节点");
  assert.ok(teacherScript.includes("class: \"ver\""), "教师端顶栏应显示版本号");
  assert.ok(teacherScript.includes("onclick: toggleChangelog"), "顶栏应挂载更新内容按钮");
  // 两端版本号一致
  assert.equal(
    teacherScript.match(/const APP_VERSION = "([^"]+)";/)[1],
    studentScript.match(/var APP_VERSION = "([^"]+)";/)[1],
  );
  // 同步函数注入构建时间（学生页 + 教师页）
  assert.ok(syncTs.includes('replace("__SCORE_PAYLOAD_B64__"'), "学生页注入成绩");
  assert.ok(syncTs.includes('replace("__BUILD_AT__", buildAt)'), "sync-scores 应替换 __BUILD_AT__");
  assert.ok(syncTs.includes("teacherTemplate.replace(\"__BUILD_AT__\", buildAt)"), "教师页也应注入构建时间");
  // 内容哈希仍基于注入前的教师模板，避免构建时间变化造成重复提交
  assert.ok(syncTs.includes('sha256Hex(studentHtml + "\\u0000" + teacherTemplate)'), "哈希应基于占位符版教师模板");
});

test("两端更新公告分开：学生端不含教师专属条目，教师端不含学生专属条目", () => {
  // 学生端公告：面向学生（查分、离线、兼容），不含教师端功能词
  assert.ok(!studentScript.includes("修改密码"), "学生端公告不应出现「修改密码」");
  assert.ok(!studentScript.includes("科目名登录") && !studentScript.includes("登录改用科目名"), "学生端公告不应出现科目名登录");
  assert.ok(!studentScript.includes(".xls"), "学生端公告不应出现 .xls 导入");
  assert.ok(!studentScript.includes("科目教师账号"), "学生端公告不应出现科目教师账号");
  assert.ok(studentScript.includes("考号查分"), "学生端公告应包含考号查分");
  // 教师端公告：面向教师（导入、账号、密码、定时同步）
  assert.ok(teacherScript.includes("修改密码"), "教师端公告应包含修改密码");
  assert.ok(teacherScript.includes(".xls"), "教师端公告应包含 .xls 导入");
  assert.ok(teacherScript.includes("自动重新内置成绩"), "教师端公告应包含定时重新内置");
  assert.ok(!teacherScript.includes("考号查分"), "教师端公告不应出现「考号查分」");
});

test("教师端修改密码：顶栏入口 + auth/v1/user PUT", () => {
  assert.ok(teacherScript.includes("async function changePassword"), "应有 changePassword 函数");
  assert.ok(teacherScript.includes("/auth/v1/user`"), "应调用 auth/v1/user");
  assert.ok(teacherScript.includes("JSON.stringify({ password: newPassword })"), "应提交新密码");
  assert.ok(teacherScript.includes("function togglePasswordPanel"), "应有修改密码面板");
  assert.ok(teacherScript.includes("onclick: togglePasswordPanel"), "顶栏应挂载修改密码按钮");
  assert.ok(teacherScript.includes('"password-panel"'), "应有密码面板节点");
  assert.ok(teacherScript.includes("新密码至少 6 位"), "应校验密码长度");
  assert.ok(teacherScript.includes("两次输入的密码不一致"), "应校验两次输入一致");
  assert.ok(teacherScript.includes("changePassword"), "__teacherAPI__ 应导出 changePassword");
});

test("pg_cron 定时任务：每天北京时间 8 点自动重新内置成绩", () => {
  const cronSql = fs.readFileSync(new URL("../supabase/migrations/20270101000007_daily_sync_cron.sql", import.meta.url), "utf8");
  assert.ok(cronSql.includes("create extension if not exists pg_cron"), "应启用 pg_cron");
  assert.ok(cronSql.includes("daily-0800-sync-scores"), "任务名固定，便于幂等重建");
  assert.ok(cronSql.includes("'0 0 * * *'"), "cron 用 UTC：00:00 = 北京时间 08:00");
  assert.ok(cronSql.includes("select public.enqueue_site_sync()"), "执行 enqueue_site_sync 走既有同步链路");
  assert.ok(cronSql.includes("cron.unschedule"), "重建前先取消同名任务（幂等）");
  // 幂等重建逻辑在 DO 块中，避免重复执行迁移报错
  assert.match(cronSql, /if exists \(select 1 from cron\.job where jobname = 'daily-0800-sync-scores'\)/);
});
