# 成绩查询系统部署手册

按本文从第 1 步做到第 8 步即可上线。站点分为**两个独立页面**，均发布到 GitHub Pages：

- **学生端 `web/index.html`**（站点根路径 `/`）：单文件数据内嵌链路，前端 JS 与 CSS 全部内联（无 `<link>`、无外部资源请求、无任何 fetch），Edge Function 同步时将已发布成绩以 base64 内嵌到 `SCORE_PAYLOAD_B64` 常量；学生打开页面时，页面与全部成绩数据**一次性下载到本地**，查分与成绩单 CSV 导出全在浏览器本地完成；内联脚本为**纯 ES5**（`var` + `function`，零 `const`/`let`/箭头函数/`async`/`await`/`?.`/`??`/`Promise`），不依赖 `crypto.subtle`、`TextDecoder`、`atob`、`Intl`、`String.normalize/startsWith`、TypedArray，HTTP、校园网代理、5G高效课堂等校内 App 的旧版 WebView 平板同样能查到完整成绩；页面提供「重新加载最新版本」按钮绕开 App 缓存，并显示脚本异常与「环境自检」信息。
- **定时重新内置**：迁移 `20270101000007_daily_sync_cron.sql` 启用 pg_cron，任务 `daily-0800-sync-scores`（UTC 00:00 = 北京时间 08:00）每天自动执行 `enqueue_site_sync()`，成绩当日发布、次日早上自动生效；内容无变化时同步自动跳过。查看任务：`select * from cron.job;` 查看运行记录：`select * from cron.job_run_runs order by start_time desc limit 5;`（或 `cron.job_run_details`）。
- **教师修改密码**：教师端顶栏「修改密码」（PUT `/auth/v1/user`，至少 6 位）；忘记密码需管理员在 Supabase Authentication → Users 重置。
- **公告分开**：两端各自维护 `CHANGELOG`——学生端只写学生相关（查分、兼容、离线），教师端只写教师相关（导入、账号、密码、同步），发版时分开更新。
- **版本号与更新内容**：两个页面各维护一个 `APP_VERSION` 与 `CHANGELOG`（更新内容清单）。学生端在页脚显示「页面版本 vX.Y.Z，构建于 …」，环境自检行附带版本号，查分卡提供「更新内容」按钮；教师端顶栏显示版本号与「更新内容」按钮（弹出面板）。构建时间由 sync-scores 同步时注入 `__BUILD_AT__` 占位符；每次发布只需同步更新两个页面里的 `APP_VERSION` 与 `CHANGELOG` 首条。
- **教师端 `web/teacher.html`**（`/teacher.html`）：现代 JS 语法（const/let、箭头函数、async/await、模板字符串），交互与渲染由独立 JS + CSS 完成。内置**六个科目账号**（语文 / 数学 / 英语 / 物理 / 化学 / 地理），登录只需输入**科目名**（如「数学」，也支持拼音前缀或完整邮箱，前端自动补全邮箱后缀）。教师登录后：**新建考试无需选择日期（自动取创建当天北京时间）也无需选择科目（由账号决定，数学教师可在「数学 / 全科」二选一）**；考试列表只显示本科目（数学教师含全科）考试；数据库 RLS 与触发器按科目双重约束，防止跨科目写入。教师端任何改动都会由数据库触发器自动把最新成绩重新内置一次到学生页面 HTML，教师页也提供「重新内置成绩数据」手动兜底按钮。

## 准备清单

- [ ] GitHub 账号（Free 账户仅支持公开仓库启用 Pages；私有仓库需 GitHub Pro 及以上）
- [ ] Supabase 账号（免费层即可起步）
- [ ] 本机已安装 Git；部署 Edge Function 需安装 [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started)
- [ ] 教师登录邮箱与密码；**固定班级**已在 `web/index.html` 顶部 `FIXED_CLASS` 常量写死（当前 `高三19`），教师端无需也不能填写，全系统共用同一花名册作用域
- [ ] 本项目的本地目录（`supabase/`、`web/`、`.github/`、`DEPLOY.md`）

---

## 第 1 步：创建 Supabase 项目并初始化数据库

1. 登录 Supabase → **New project**，填写名称、数据库密码、选择离用户较近的区域，创建并等待就绪。
2. 进入 **Project Settings → API**，记录三项信息（后续多处使用）：
   - `Project URL`：形如 `https://abcdefgh.supabase.co`
   - `anon public` key：可公开，填到前端
   - `service_role` secret key：**绝不能填到前端或提交到仓库**，仅用于 Webhook
3. 进入 **SQL Editor → New query**，把 `supabase/migrations/20261226000000_init.sql` 的**全部内容**粘贴进去，点击 **Run**。
   - 预期：无报错；**Table Editor** 中出现 `exams`、`scores`、`student_roster`、`profiles`、`sync_jobs`、`audit_logs`。
   - 若是对**已部署项目**升级，不要重跑 init.sql，按顺序执行一次 `20261226000001_name_exam_no.sql`、`20261226000002_import_roster.sql`、`20261226000003_name_only_import.sql`、`20261226000004_sub_scores.sql`、`20261226000005_embed_sync.sql`、`20261226000006_subject_accounts.sql`（分别提供花名册考号列、名单登记函数、按姓名重分配考号的导入规则、小题分明细字段与导入清洗、**每次改动自动重新内置数据的事务级触发器与教师手动同步 RPC**、**科目教师账号列与科目约束**）。
   - `20261226000005_embed_sync.sql` 依赖 `pg_net`（Supabase 项目默认可 `create extension if not exists pg_net with schema extensions`）与 Vault 中的 `webhook_service_key`，见第 5 步。
4. 仍在 SQL Editor，执行一次（把盐换成长随机字符串，用于姓名加盐哈希；**生产环境务必执行**）：

```sql
select vault.create_secret('请替换为一段足够长的随机字符串，例如 32 位以上字母数字', 'roster_name_salt');
```

> 如果提示 `schema "vault" does not exist`，先在 SQL Editor 执行 `create extension if not exists vault with schema extensions;` 后再试；若仍不可用，可跳过，函数会自动使用 dev 回退盐，但建议尽快补上。

---

## 第 2 步：创建六个科目教师账号（语数英物化地）

在 **Authentication → Users → Add user → Create new user** 逐一创建六个账号，全部勾选 **Auto Confirm User**：

| 邮箱（前缀固定） | 科目 |
|---|---|
| `yuwen@score-query.local` | 语文 |
| `shuxue@score-query.local` | 数学 |
| `yingyu@score-query.local` | 英语 |
| `wuli@score-query.local` | 物理 |
| `huaxue@score-query.local` | 化学 |
| `dili@score-query.local` | 地理 |

> 密码自定（建议统一一个便于分发，上线后可在 Supabase 后台修改）。邮箱域名可换，但**前缀必须是上表关键词**——教师端按邮箱前缀识别科目（兜底），正式识别以 `profiles.subject` 为准。

然后在 **SQL Editor** 执行：

```sql
update public.profiles set role = 'teacher', subject = '语文' where email = 'yuwen@score-query.local';
update public.profiles set role = 'teacher', subject = '数学' where email = 'shuxue@score-query.local';
update public.profiles set role = 'teacher', subject = '英语' where email = 'yingyu@score-query.local';
update public.profiles set role = 'teacher', subject = '物理' where email = 'wuli@score-query.local';
update public.profiles set role = 'teacher', subject = '化学' where email = 'huaxue@score-query.local';
update public.profiles set role = 'teacher', subject = '地理' where email = 'dili@score-query.local';
```

验证：`select email, role, subject from public.profiles;` 应看到六个教师账号且 `subject` 正确。数学教师登录后新建/编辑考试时可选「数学」或「全科」，其余科目教师固定本科目；跨科目写入会被 RLS 与触发器拒绝。

> 前端没有注册入口，其他账号默认 `student`，无法读写成绩表。未绑定 `subject` 的旧教师账号保持兼容（不限科目）。

---

## 第 3 步：创建 GitHub 仓库与访问令牌

1. GitHub → **New repository**，建议公开仓库，名称如 `score-query`，**不要**勾选初始化 README（保持空仓库更省事）。
2. 仓库 **Settings → Pages → Build and deployment**：
   - Source 选 **Deploy from a branch**
   - Branch 选 `gh-pages`，目录 `/ (root)`，点 **Save**
   - 此时页面可能 404，正常，等第 6 步推送后生效。
3. 生成 **Fine-grained Personal Access Token**（供 Edge Function 写入内嵌数据的 `index.html`）：
   - GitHub 右上角头像 → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
   - Token name：`score-sync`
   - Expiration：建议 90 天或 1 年，并设日历提醒轮换（到期不会自动续期）
   - Repository access：**Only select repositories** → 只勾选刚才的 `score-query`
   - Repository permissions：**Contents → Read and write**（其余不要开）
   - 生成后**立即复制** `github_pat_...`，只出现一次。

---

## 第 4 步：部署 Edge Function（数据同步）

1. 打开 `supabase/config.toml`，把 `project_id = "score-query-system"` 改为你的实际项目引用名（Project URL 中 `https://` 后、`supabase.co` 前的那段）。
2. Supabase Dashboard → **Edge Functions → Secrets**，逐一添加 4 个密钥：

| Name | Value |
|---|---|
| `GITHUB_TOKEN` | 第 3 步复制的 Fine-grained PAT |
| `GITHUB_OWNER` | 你的 GitHub 用户名 |
| `GITHUB_REPO` | 仓库名，如 `score-query` |
| `GITHUB_BRANCH` | `gh-pages` |

> `SUPABASE_URL` 与 `SUPABASE_SERVICE_ROLE_KEY` 由 Supabase 内置，无需手动添加。

3. 本机命令行部署（在项目根目录执行）：

```bash
supabase login
supabase link --project-ref 你的项目引用名
supabase functions deploy sync-scores
```

4. 验证：**Edge Functions → sync-scores → Details** 显示已部署，且 `verify_jwt = false`。

---

## 第 5 步：配置「改动即重新内置」的数据库触发器

1. SQL Editor 执行（密钥只存 Vault，绝不写进前端或仓库）：
```sql
select vault.create_secret('<项目的 service_role secret key>', 'webhook_service_key');
```
2. 执行 `supabase/migrations/20261226000005_embed_sync.sql` 全文。它会：
   - 建 `public.enqueue_site_sync()`：事务内用事务局部标记去重，**同一事务无论多少行改动只发一次** `pg_net` 请求，避免批量导入刷屏；
   - 把 `public.exams` 与 `public.scores` 都挂上 `AFTER INSERT/UPDATE/DELETE ... FOR EACH STATEMENT` 触发器；
   - 建 `public.request_site_sync()`（仅教师可执行），供教师端「重新内置成绩数据」按钮兜底。

> 同步函数收到事件后不使用请求体里的成绩，而是重新从数据库读取所有 `published` 考试与成绩，并从 `main` 分支读取**最新的** `web/index.html` 模板重新注入 base64 数据，一次提交更新 `gh-pages` 的 `index.html` 并删除旧 `data/*.json`；因此**每次改动都会重新内置一次**，重复触发也安全（同步租约 + 内容哈希去重）。
>
> 如需 Dashboard Webhook 作为额外冗余，可另建 `public.exams` 的 INSERT/UPDATE/DELETE → `sync-scores`（Add secret key），但不是必须项。

---

## 第 6 步：配置前端并上线页面

1. 打开 `web/index.html` 与 `web/teacher.html`，各找到脚本开头的两行，替换为第 1 步记录的值：

```js
const SUPABASE_URL = "https://你的项目引用名.supabase.co";
const SUPABASE_ANON_KEY = "你的_anon_public_key";
```

> 只填 `anon public` key；填了 `service_role` key 等于把数据库写权限公开。
> `web/index.html` 中的 `SCORE_PAYLOAD_B64` 是占位符，勿动；`web/teacher.html` 顶部的 `SUBJECT_BY_EMAIL` 是科目账号邮箱前缀映射，`FIXED_CLASS` 是**固定班级**常量（默认 `高三19`）：如需服务其他班级，只改这一行；上线并导入过成绩后不要再改，否则同一学生会被分配新的花名册序号。

2. 把项目推送到 GitHub 的 `main` 分支：

```bash
git init
git add .
git commit -m "init score query system"
git branch -M main
git remote add origin https://github.com/你的用户名/score-query.git
git push -u origin main
```

3. GitHub 仓库 **Actions** 页运行的是 `CI`（仅做单元测试），**不写 `gh-pages` 分支**，避免覆盖 Edge Function 生成的内嵌数据页面。`gh-pages` 由 Edge Function 独占写入。
4. 在 Supabase Dashboard → **Edge Functions → sync-scores → Logs** 或 Database → `sync_jobs` 确认同步成功后，访问 `https://你的用户名.github.io/score-query/`，应看到「学生查分」页面，点击「教师管理」出现登录框。

> 若使用自定义域名：把 `CNAME` 文件放到 `gh-pages` 根目录（内容为你绑定的域名），并在仓库 Settings → Pages 绑定域名、勾选 Enforce HTTPS；工作流会保留 `CNAME`。

---

## 第 7 步：端到端验收（完整走一遍）

1. 打开站点 → **教师管理**（或直接访问 `/teacher.html`）→ 用第 2 步的科目账号登录。
2. **（首次使用或名单变动时）登记「姓名 ↔ 考号」权威名单**，见下方「花名册对应关系」小节；成绩单里的考号列不会被读取。
3. **新建考试**：只需填考试名称与满分（默认 100）；**考试日期自动取创建当天（北京时间），无需选择；科目由账号决定，无需选择**（数学教师多一个「数学 / 全科」下拉）；班级固定显示为 `高三19`，无学期/年级/班级填空 → 点「创建考试（草稿）」。
4. 点该考试的「导入成绩」，二选一：
   - **CSV**：点「下载 CSV 模板」，按「姓名,分数,名次,备注」填写（**无需考号列**）后另存为 **CSV UTF-8**；
   - **Excel 成绩单（推荐，直接导入）**：直接选择学校导出的 `.xlsx` 或旧版 `.xls`（Excel 97-2003，内置 OLE2/BIFF8 纯 JS 解析器，按文件头自动嗅探，无需另存），无需整理格式。解析器会：自动在多张工作表中挑最像成绩单的一张；在前 30 行内定位表头行（含考号类或姓名类列名），跳过标题、制表说明、合并表头与空行；兼容列顺序任意、多科成绩单（按本场考试的**科目**自动选同名分数列）；列名不规范时按数据数值分布兜底推断分数列。识别不准时在「分数列」下拉手动指定，选「自动识别」恢复。CSV 同时支持 UTF-8 与 Excel ANSI(GBK)。
   - **导入只读取「姓名」列**：成绩单自带的考号列一律忽略，预览的考号列显示「考号 忽略（按名单重分配）」，入库前由数据库 `lookup_roster()` 按姓名从名单取考号与固定序号；**不在名单内的姓名该行直接丢弃**，结果会提示跳过的行数。
   - **小题分（可选）**：表头为题号（`1`、`第1题`、`T1`）或分项名（`客观题`、`主观题`、`选择题`）且数据为数值的列会自动识别，预览显示「小题分 N 列」并列出列名；导入时只保留「标签 + 得分」写入 `scores.sub_scores`，学生端按考试展示明细，下载 CSV 也含该列。无小题分列的成绩单不受影响。
   - 确认预览无错误 → 点「确认导入成绩」。预览中的「姓名」仅用于人工核对，**导入后姓名不入库**，数据库只保留加盐哈希与序号；班级统一写为固定班级常量。
5. 回到考试列表，点「发布」。
6. 在教师页底部「同步状态（成绩内置到页面）」点「刷新同步状态」，等待显示 **同步成功**（含最近 commit SHA）；网络异常导致未生效时可点「重新内置成绩数据」手动触发。
7. 等待 1–5 分钟 CDN 生效（学生端 Ctrl+F5 强刷），再到 GitHub 仓库切到 `gh-pages` 分支检查 `index.html`：
   - 顶部 `const SCORE_PAYLOAD_B64 = "..."` 已由占位符替换为真实 base64 数据，且 `generated_at` 是刚才改动后的时间
   - 页面含内联 `<style>`、`sha256Pure`，且**没有** `<link rel="stylesheet"`、`fetch` 查分请求；样式要改请直接改 `web/index.html` 的内联 `<style>`（不再需要单独同步 `gh-pages/styles.css`）
   - 解码后 `manifest.exams` 含刚发布的考试，`records` 按考号 SHA-256 存储 `student_seq` 与成绩（含 `sub_scores` 小题分数组，仅题号/分项标签与数值）
   - **搜索学生姓名、明文考号应搜不到**；旧的 `data/*.json` 已被清理
8. 打开站点 **学生查分**，页面提示「考号为202419+学号」与「数据已随页面下载到本地」，输入名单里的考号（如 `20241901`）→ 应展示考试名称、时间、科目、分数/满分、得分率、名次、「花名册序号」与「小题分」列；若有小题分，下方还会按考试分块列出每道题/分项的得分，并可点「下载成绩单 CSV」把成绩（含小题分）下载到本地。
9. 再建一场考试并导入同一批姓名，确认同一学生**序号保持不变**（班级固定，作用域始终一致）。

### 花名册对应关系（姓名 ↔ 考号）

`student_roster` 保存「姓名加盐哈希 → 跨考试固定序号 → 考号」三元关系，姓名明文不落库。**对应关系唯一来源**是权威名单：管理员用教师 token 调 REST RPC `import_roster`，例如：

```bash
curl -X POST "https://<PROJECT_REF>.supabase.co/rest/v1/rpc/import_roster" \
  -H "apikey: <publishable key>" -H "Authorization: Bearer <教师 access_token>" \
  -H "Content-Type: application/json" \
  -d '{"p_scope_key":"高三19","p_rows":[{"name":"刘语萱","exam_no":"20241901"},{"name":"周子歆","exam_no":"20241902"}]}'
```

`p_rows` 上限 5000 行；名单内考号重复、空姓名/空考号、同一考号登记给不同姓名、或同名已登记了不同考号都会报错（需更正时传 `p_overwrite: true`）。登记后 `lookup_roster()` 可按姓名取回考号与序号，`import_scores()` 会忽略成绩单里的考号列、按姓名重分配考号，并把名单外姓名的行计入 `skipped` 直接丢弃（不会新增花名册条目）。花名册仅教师可读，Edge Function 不会把它同步到 GitHub Pages。

### 编辑与删除考试

教师端考试列表每行都有「编辑」「删除」按钮：

- **编辑**：修改考试名称、满分（数学教师还可改「数学 / 全科」；班级固定不可改，日期不变），走 REST `PATCH /rest/v1/exams?id=eq.<id>`；已发布考试的改动会由数据库触发器自动把成绩重新内置进页面。
- **删除**：需二次确认，走 REST `DELETE /rest/v1/exams?id=eq.<id>`；`scores` 通过外键级联删除，随后自动重新内置、把该考试的数据从页面中移除。
- 考试时间**只按日期展示**：创建时自动取当天（北京时间 00:00，即 UTC 前一天 16:00）；学生端下拉、成绩表、成绩单 CSV 及教师端列表均按北京时间显示 `YYYY/MM/DD`，历史带时分的数据也只显示日期。
- 科目隔离：教师只能看到并管理本科目考试（数学教师含「全科」），跨科目的创建/导入/发布/删除会被 RLS 与 `trg_exams_subject`/`trg_scores_subject` 触发器拒绝。

---

## 常见坑与排障

| 现象 | 原因 / 处理 |
|---|---|
| 教师登录报 401 / Invalid login credentials | 第 2 步未勾选 Auto Confirm，或邮箱密码错误；先在 Authentication 中确认用户已激活 |
| 导入报「仅教师可导入成绩」 | `profiles.role` 未改为 `teacher`，回到第 2 步执行 SQL |
| 教师登录输入「数学」等科目名 | 登录框接受科目名 / 拼音前缀 / 完整邮箱，自动补全 `@score-query.local`；自定义账号请用完整邮箱 |
| 登录提示「该账号未绑定科目」 | 账号邮箱前缀不在六个科目关键词内且 `profiles.subject` 为空；按第 2 步补 `subject` |
| 报「当前教师账号无权管理/写入 X 科目」 | 科目账号不能操作其它科目的考试（数学教师仅额外可用「全科」）；换对应科目账号操作 |
| 学生端一直提示「未查询到该考号」 | ① 考试未点「发布」；② 同步未完成或失败，看 `sync_jobs` 的 `last_error`；③ 考号与导入时不一致（前后空格/全角会被标准化） |
| Edge Function 报 401 unauthorized | Vault 的 `webhook_service_key` 缺失或与 `SUPABASE_SERVICE_ROLE_KEY` 不一致；重新执行第 5 步第 1 小节 |
| 查分报 `Cannot read properties of undefined (reading 'digest')` | 旧版本依赖 `crypto.subtle`（HTTP / 代理 / 老 WebView 的非安全上下文不可用）；当前版本已内置纯 ES5 SHA-256，Ctrl+F5 强刷后重试。若仍出现，说明浏览器拿到的是 CDN 旧页面，强制刷新或等 1–5 分钟 |
| 手机能显示、平板（5G高效课堂等校内 App）不显示成绩 | 平板 WebView 仅支持 ES5，旧版页面含 ES6+ 语法导致整段脚本不执行；当前版本已整体转译为纯 ES5 且无现代 API 依赖。在平板上点学生页「重新加载最新版本」绕开 App 缓存；若顶部出现「页面运行异常」提示，把提示文字发给老师 |
| 考试列表/提示文字能显示、点「查询成绩」无反应（`crypto.subtle` 不可用） | 老 WebView 无 `globalThis`，旧版在绑定表单提交事件前执行 `globalThis.crypto` 自检直接抛错，导致按钮未绑定事件；现已改用 `typeof crypto` 并把自检移到事件绑定之后、用 try/catch 隔离，同时全量改用 `setChildren`、`objectEntries` 等纯 ES5 DOM 工具 |
| 平板仍查不出成绩、但无报错提示 | 学生页新增「**支持功能检查**」按钮：展开可看 30 项 API 支持状态、纯 JS SHA-256 标准向量自检、内嵌数据解析、`submit` 事件绑定状态，以及每次查询的「输入→归一化→哈希→命中→筛选→结果」追踪；「查询成绩」按钮另加 click 兜底（表单 `submit` 不触发时自动执行），考号归一化支持无 `String.normalize` 环境下的全角数字 |
| 改动后学生端仍是旧数据 | 先看教师页「同步状态」是否为 success；`net._http_response` 可查触发器发出的请求；确认无误后点「重新内置成绩数据」，学生端 Ctrl+F5 强刷 |
| Edge Function 报 GitHub 403 | PAT 过期、权限不足或范围不包含目标仓库；重新生成 PAT 并更新 Secrets |
| Edge Function 报 409 conflict | 并发提交冲突，同步租约会在 5 分钟后自动释放并重试；若持续失败检查 `sync_jobs.last_error` |
| 页面 404 | Pages 未指向 `gh-pages` 分支，或 Edge Function 尚未成功提交 `index.html`；检查 Settings → Pages 与 `sync_jobs.last_error` |
| 发布后数据没更新 | GitHub Pages CDN 通常有 1–5 分钟延迟；浏览器按 Ctrl+F5 强制刷新，并检查 `sync_jobs` 是否为 `success` |
| CSV 中文乱码 | UTF-8 与 Excel ANSI(GBK) 均可自动处理；若仍乱码请用 Excel 另存为 **CSV UTF-8** |
| 选完 Excel 后报 `Failed to construct 'DecompressionStream': Unsupported compression format: 'deflate-raw'` | 旧版浏览器不支持原生 raw-DEFLATE 解压；当前版本已内置纯 JS 解压兜底，Ctrl+F5 强刷页面后重试即可，无需升级浏览器 |
| Excel 报「未识别成绩单」 | 所有工作表前 30 行内都要有含考号类或姓名类列名的表头行，且表头至少 2 个非空单元格；图片型报告、纯合并大标题请另存为标准表格 `.xlsx`；`.xls` 仅支持 BIFF8（Excel 97-2003），更老格式请另存 |
| `.xls` 报「仅支持 BIFF8 格式」 | 文件是更老的 BIFF5（Excel 5.0/95），请用 Excel 打开另存为 `.xls` 或 `.xlsx` |
| 导入报「成绩单必须包含「姓名」列」 | 成绩单里只有考号没有姓名；现在只按姓名从名单分配考号，请补上姓名列 |
| 导入后条数比成绩单行数少 | 正常：不在名单内的姓名已被直接丢弃，看导入成功提示里的「跳过 N 行」；名单有变动时按「花名册对应关系」小节重新登记 |
| 名单登记报「已登记考号 X，与名单 Y 不一致」 | 花名册里该姓名已有别的考号；核对名单，确需更正在 `import_roster` 中传 `p_overwrite: true` |
| Excel 报「分数需在 0~满分之间」 | 分数列识别错了（如选到名次列），在「分数列」下拉手动指定；或核对考试「满分」是否填对 |
| 多科成绩单取错科目 | 新建考试时「科目」要与成绩单里的列名一致（如「数学」），解析器据此优先选同名列 |
| Excel 报告末尾有合计/制表人行 | 整行空自动跳过；有内容但姓名为空会报「姓名为空」，删除该行或只保留学生明细区域 |
| 超过 400 名学生 | Edge Function 有上限保护（单文件体积）；需把策略改为按考试分片，避免单页过大 |

---

## 生产上线前检查清单

- [ ] 已执行第 1 步第 4 小节的 Vault 盐（不要使用 dev 回退盐）
- [ ] `web/index.html` 中只含 `anon public` key，仓库与前端无任何 `service_role` key 或 PAT
- [ ] 教师账号使用强密码；如开启多因素认证需在 Supabase Auth 配置
- [ ] `FIXED_CLASS`（即 `exams.roster_scope`）一经使用不再修改，否则同一学生会获得新序号
- [ ] 定期备份 Supabase 数据库；PAT 到期前轮换 Secrets
- [ ] 知晓路线 A 的隐私边界：打开页面即一次性下载全部已发布成绩，任何人可本地解析并枚举考号哈希，**序号不是匿名化**；若成绩属敏感个人信息，应把学生端查分改为服务端按考号精确返回单条记录（页面仍可托管在 GitHub Pages）
