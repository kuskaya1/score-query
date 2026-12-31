// Supabase Edge Function: sync-scores
// 职责：监听 exams 表变更（Database Webhook），从数据库读取已发布考试与成绩，
//       将全部成绩作为 base64 内嵌进单个 index.html（单文件下载到本地的链路），
//       通过 Git Data API 一次原子提交到 GitHub Pages 分支，并清理旧 data/*.json。
// 鉴权：Webhook 使用项目 service_role key 调用，本函数 verify_jwt = false，
//       入口处再次校验密钥，防止公网直接触发。

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const GITHUB_TOKEN = Deno.env.get("GITHUB_TOKEN") ?? "";
const GITHUB_OWNER = Deno.env.get("GITHUB_OWNER") ?? "";
const GITHUB_REPO = Deno.env.get("GITHUB_REPO") ?? "";
const GITHUB_BRANCH = Deno.env.get("GITHUB_BRANCH") ?? "gh-pages";
const MAX_RECORD_FILES = 400; // 单文件体积上限保护，超限请改用分片策略

type ExamRow = {
  id: string;
  exam_name: string;
  exam_time: string;
  subject: string;
  full_score: number;
  version: number;
  roster_scope: string;
};

type SubScore = { label: string; score: number };

type ScoreRow = {
  exam_id: string;
  exam_no: string;
  student_seq: number;
  score: number;
  class_name: string | null;
  rank: number | null;
  remark: string | null;
  sub_scores: SubScore[] | null;
};

// 发布前再次白名单清洗小题分：只允许「题号/分项标签 + 数值分数」进入静态页面
function cleanSubScores(raw: unknown): SubScore[] {
  if (!Array.isArray(raw)) return [];
  const out: SubScore[] = [];
  for (const item of raw.slice(0, 60)) {
    if (!item || typeof item !== "object") continue;
    const { label, score } = item as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim() || typeof score !== "number" || !Number.isFinite(score)) continue;
    out.push({ label: label.trim().slice(0, 20), score });
  }
  return out;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// 与前端完全一致的考号标准化规则（库中值已由前端标准化，此处保证幂等）
function normalizeExamNo(raw: string): string {
  return raw.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 分块 base64，避免大文件 btoa 堆栈溢出
function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function rpc<T = unknown>(fn: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`RPC ${fn} failed: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

async function supabaseGet<T>(path: string): Promise<T> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
    },
  });
  if (!res.ok) throw new Error(`Supabase GET ${path} failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

async function github(apiPath: string, method = "GET", body?: unknown): Promise<any> {
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "supabase-score-sync",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${apiPath} failed: ${res.status} ${await res.text()}`);
  if (res.status === 204) return null;
  return await res.json();
}

// 从 main 分支读取前端模板：
//   web/index.html  学生查分页（含 __SCORE_PAYLOAD_B64__ 占位符，注入成绩）
//   web/teacher.html 教师端页面（原样发布，无需注入）
async function getTemplateFiles(): Promise<{ student: string; teacher: string }> {
  const repo = `/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;
  const [studentFile, teacherFile] = await Promise.all([
    github(`${repo}/contents/web/index.html?ref=main`),
    github(`${repo}/contents/web/teacher.html?ref=main`),
  ]);
  const student = fromBase64Utf8(studentFile.content ?? "");
  if (!student.includes("__SCORE_PAYLOAD_B64__")) {
    throw new Error("web/index.html 缺少 __SCORE_PAYLOAD_B64__ 占位符");
  }
  const teacher = fromBase64Utf8(teacherFile.content ?? "");
  return { student, teacher };
}

// 一次 commit 更新学生页 + 教师页，并清理旧 data/ 分片 JSON 与遗留 styles.css
async function commitSiteFiles(files: { path: string; content: string }[], message: string): Promise<string> {
  const repo = `/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;
  const ref = await github(`${repo}/git/ref/heads/${GITHUB_BRANCH}`);
  const headCommit = await github(`${repo}/git/commits/${ref.object.sha}`);
  const treeRes = await github(`${repo}/git/trees/${headCommit.tree.sha}?recursive=1`);

  // 删除旧分片 JSON（保留 data/.gitkeep、.nojekyll 等非成绩文件）与遗留样式文件
  const deletePaths = ["styles.css"];
  const deletions = (treeRes.tree as any[])
    .filter(
      (item) =>
        item.type === "blob" &&
        ((item.path.startsWith("data/") && item.path !== "data/.gitkeep") || deletePaths.includes(item.path)),
    )
    .map((item) => ({ path: item.path, mode: "100644", type: "blob", sha: null }));

  const entries = [];
  for (const file of files) {
    const blob = await github(`${repo}/git/blobs`, "POST", {
      content: toBase64(file.content),
      encoding: "base64",
    });
    entries.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await github(`${repo}/git/trees`, "POST", {
    base_tree: headCommit.tree.sha,
    tree: [...deletions, ...entries],
  });
  const newCommit = await github(`${repo}/git/commits`, "POST", {
    message,
    tree: newTree.sha,
    parents: [ref.object.sha],
  });
  await github(`${repo}/git/refs/heads/${GITHUB_BRANCH}`, "PATCH", { sha: newCommit.sha });
  return newCommit.sha as string;
}

async function buildStaticSite(): Promise<{
  studentHtml: string;
  teacherHtml: string;
  contentHash: string;
  examCount: number;
  studentCount: number;
}> {
  // 只读取已发布考试；姓名仅存在于 student_roster，本函数绝不读取该表
  const exams = await supabaseGet<ExamRow[]>(
    "exams?publish_status=eq.published&select=id,exam_name,exam_time,subject,full_score,version,roster_scope&order=exam_time.desc"
  );

  const scores: ScoreRow[] = [];
  // 按考试分批读取成绩，避免 URL 过长
  for (let i = 0; i < exams.length; i += 25) {
    const ids = exams.slice(i, i + 25).map((e) => e.id).join(",");
    if (!ids) continue;
    const rows = await supabaseGet<ScoreRow[]>(
      `scores?exam_id=in.(${ids})&select=exam_id,exam_no,student_seq,score,class_name,rank,remark,sub_scores`
    );
    scores.push(...rows);
  }

  const examMap = new Map(exams.map((e) => [e.id, e]));
  const byStudent = new Map<string, { seq: number; scope_key: string; records: any[] }>();

  for (const s of scores) {
    const exam = examMap.get(s.exam_id);
    if (!exam) continue;
    const noHash = await sha256Hex(normalizeExamNo(s.exam_no));
    let bucket = byStudent.get(noHash);
    if (!bucket) {
      bucket = { seq: s.student_seq, scope_key: exam.roster_scope, records: [] };
      byStudent.set(noHash, bucket);
    }
    bucket.records.push({
      exam_id: exam.id,
      exam_name: exam.exam_name,
      exam_time: exam.exam_time,
      subject: exam.subject,
      score: s.score,
      full_score: exam.full_score,
      rank: s.rank,
      class_name: s.class_name,
      remark: s.remark,
      sub_scores: cleanSubScores(s.sub_scores),
      version: exam.version,
    });
  }

  if (byStudent.size > MAX_RECORD_FILES) {
    throw new Error(`学生记录数 ${byStudent.size} 超过上限 ${MAX_RECORD_FILES}，请改用按考试分片策略`);
  }

  const records: Record<string, any> = {};
  for (const [noHash, bucket] of byStudent.entries()) {
    bucket.records.sort((a, b) => (a.exam_time < b.exam_time ? 1 : -1));
    records[noHash] = {
      student_seq: bucket.seq,
      roster_scope: bucket.scope_key,
      records: bucket.records,
    };
  }

  const payload = {
    generated_at: new Date().toISOString(),
    manifest: {
      generated_at: new Date().toISOString(),
      exams: exams.map((e) => ({
        id: e.id,
        exam_name: e.exam_name,
        exam_time: e.exam_time,
        subject: e.subject,
        full_score: e.full_score,
        version: e.version,
      })),
    },
    records,
  };

  const { student: template, teacher: teacherTemplate } = await getTemplateFiles();
  // 注入构建时间（两页统一），页面用它展示「构建于 …」；版本号 APP_VERSION 由模板自身维护
  const buildAt = new Date().toISOString();
  const studentHtml = template
    .replace("__SCORE_PAYLOAD_B64__", toBase64(JSON.stringify(payload)))
    .replace("__BUILD_AT__", buildAt);
  const teacherHtml = teacherTemplate.replace("__BUILD_AT__", buildAt);
  // 哈希基于注入前的教师模板（占位符版）：避免仅构建时间变化触发重复提交
  const contentHash = await sha256Hex(studentHtml + "\u0000" + teacherTemplate);
  return {
    studentHtml,
    teacherHtml: teacherTemplate,
    contentHash,
    examCount: exams.length,
    studentCount: byStudent.size,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  // 校验调用方持有 service_role key（Database Webhook configured with secret key）
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (bearer !== SERVICE_KEY && apikey !== SERVICE_KEY) {
    return json({ error: "unauthorized" }, 401);
  }

  // 尝试获取同步租约，防止 Webhook 并发/重复触发造成多次提交
  const locked = await rpc<boolean>("sync_lock_try", {});
  if (!locked) return json({ skipped: true, reason: "sync already running" }, 202);

  try {
    const { studentHtml, teacherHtml, contentHash, examCount, studentCount } = await buildStaticSite();
    const job = await supabaseGet<{ content_hash: string | null }>("sync_jobs?id=eq.1&select=content_hash");
    const previousHash = job[0]?.content_hash ?? null;

    if (previousHash === contentHash) {
      await rpc("sync_lock_finish", { p_status: "success", p_content_hash: contentHash });
      return json({ skipped: true, reason: "content unchanged", examCount });
    }

    const commitSha = await commitSiteFiles(
      [
        { path: "index.html", content: studentHtml },
        { path: "teacher.html", content: teacherHtml },
      ],
      `chore(scores): sync student + teacher pages (${examCount} exams, ${studentCount} students)`
    );
    await rpc("sync_lock_finish", {
      p_status: "success",
      p_content_hash: contentHash,
      p_commit_sha: commitSha,
    });
    return json({ ok: true, examCount, studentCount, commitSha });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await rpc("sync_lock_finish", { p_status: "failed", p_error: message.slice(0, 1000) });
    return json({ ok: false, error: message }, 500);
  }
});
