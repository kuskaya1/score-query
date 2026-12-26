// Supabase Edge Function: sync-scores
// 职责：监听 exams 表变更（Database Webhook），从数据库读取已发布考试与成绩，
//       生成不含姓名与明文考号的静态 JSON，并通过 Git Data API 一次原子提交到 GitHub。
// 鉴权：Webhook 使用项目 service_role key 调用，本函数 verify_jwt = false，
//       入口处再次校验密钥，防止公网直接触发。

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const GITHUB_TOKEN = Deno.env.get("GITHUB_TOKEN") ?? "";
const GITHUB_OWNER = Deno.env.get("GITHUB_OWNER") ?? "";
const GITHUB_REPO = Deno.env.get("GITHUB_REPO") ?? "";
const GITHUB_BRANCH = Deno.env.get("GITHUB_BRANCH") ?? "gh-pages";
const MAX_RECORD_FILES = 400; // 超过此数量请改用按考试分片，避免触及 GitHub API 速率限制

type ExamRow = {
  id: string;
  exam_name: string;
  exam_time: string;
  subject: string;
  full_score: number;
  version: number;
  roster_scope: string;
};

type ScoreRow = {
  exam_id: string;
  exam_no: string;
  student_seq: number;
  score: number;
  class_name: string | null;
  rank: number | null;
  remark: string | null;
};

type StaticFile = { path: string; content: string };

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

// 计算 Git blob object 的 SHA-1，用于复用未变更文件、减少 API 请求
async function gitBlobSha(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const input = new Uint8Array(header.length + bytes.length);
  input.set(header);
  input.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", input);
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
  return (await res.json()) as T;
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

// 一次 commit 原子替换 data/ 目录，保留站点其他文件
async function commitDataFiles(files: StaticFile[], message: string): Promise<string> {
  const repo = `/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;
  const ref = await github(`${repo}/git/ref/heads/${GITHUB_BRANCH}`);
  const headCommit = await github(`${repo}/git/commits/${ref.object.sha}`);
  const treeRes = await github(`${repo}/git/trees/${headCommit.tree.sha}?recursive=1`);

  // 计算旧文件 sha，避免同一路径在 tree 中同时出现「删除 + 新增」导致 Git API 报重复路径
  const oldShaByPath = new Map<string, string>();
  for (const item of treeRes.tree as any[]) {
    if (item.type === "blob" && item.path.startsWith("data/") && item.path !== "data/.gitkeep") {
      oldShaByPath.set(item.path, item.sha);
    }
  }
  const newPaths = new Set(files.map((f) => f.path));
  const deletions = [...oldShaByPath.keys()]
    .filter((path) => !newPaths.has(path))
    .map((path) => ({ path, mode: "100644", type: "blob", sha: null }));

  const additions = [];
  for (const file of files) {
    const existingSha = oldShaByPath.get(file.path);
    if (existingSha && existingSha === (await gitBlobSha(file.content))) {
      additions.push({ path: file.path, mode: "100644", type: "blob", sha: existingSha });
      continue;
    }
    const blob = await github(`${repo}/git/blobs`, "POST", {
      content: toBase64(file.content),
      encoding: "base64",
    });
    additions.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }

  const newTree = await github(`${repo}/git/trees`, "POST", {
    base_tree: headCommit.tree.sha,
    tree: [...deletions, ...additions],
  });
  const newCommit = await github(`${repo}/git/commits`, "POST", {
    message,
    tree: newTree.sha,
    parents: [ref.object.sha],
  });
  await github(`${repo}/git/refs/heads/${GITHUB_BRANCH}`, "PATCH", { sha: newCommit.sha });
  return newCommit.sha as string;
}

async function buildStaticFiles(): Promise<{ files: StaticFile[]; contentHash: string; examCount: number }> {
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
      `scores?exam_id=in.(${ids})&select=exam_id,exam_no,student_seq,score,class_name,rank,remark`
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
      version: exam.version,
    });
  }

  if (byStudent.size > MAX_RECORD_FILES) {
    throw new Error(`学生记录数 ${byStudent.size} 超过上限 ${MAX_RECORD_FILES}，请改用按考试分片策略`);
  }

  const manifest = {
    generated_at: new Date().toISOString(),
    exams: exams.map((e) => ({
      id: e.id,
      exam_name: e.exam_name,
      exam_time: e.exam_time,
      subject: e.subject,
      full_score: e.full_score,
      version: e.version,
    })),
  };

  const files: StaticFile[] = [
    { path: "data/manifest.json", content: JSON.stringify(manifest) },
  ];
  for (const [noHash, bucket] of byStudent.entries()) {
    bucket.records.sort((a, b) => (a.exam_time < b.exam_time ? 1 : -1));
    files.push({
      path: `data/records/${noHash}.json`,
      content: JSON.stringify({
        student_seq: bucket.seq,
        roster_scope: bucket.scope_key,
        records: bucket.records,
      }),
    });
  }

  const hashInput = files.map((f) => `${f.path}:${f.content}`).join("\n");
  return { files, contentHash: await sha256Hex(hashInput), examCount: exams.length };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  // 校验调用方持有 service_role key（Database Webhook  configured with secret key）
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (bearer !== SERVICE_KEY && apikey !== SERVICE_KEY) {
    return json({ error: "unauthorized" }, 401);
  }

  // 尝试获取同步租约，防止 Webhook 并发/重复触发造成多次提交
  const locked = await rpc<boolean>("sync_lock_try", {});
  if (!locked) return json({ skipped: true, reason: "sync already running" }, 202);

  try {
    const { files, contentHash, examCount } = await buildStaticFiles();
    const job = await supabaseGet<{ content_hash: string | null }>("sync_jobs?id=eq.1&select=content_hash");
    const previousHash = job[0]?.content_hash ?? null;

    if (previousHash === contentHash) {
      await rpc("sync_lock_finish", { p_status: "success", p_content_hash: contentHash });
      return json({ skipped: true, reason: "content unchanged", examCount });
    }

    const commitSha = await commitDataFiles(
      files,
      `chore(scores): sync published exams (${examCount} exams, ${files.length - 1} records)`
    );
    await rpc("sync_lock_finish", {
      p_status: "success",
      p_content_hash: contentHash,
      p_commit_sha: commitSha,
    });
    return json({ ok: true, examCount, files: files.length, commitSha });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await rpc("sync_lock_finish", { p_status: "failed", p_error: message.slice(0, 1000) });
    return json({ ok: false, error: message }, 500);
  }
});
