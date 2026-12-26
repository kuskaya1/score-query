# 成绩查询系统部署手册

按本文从第 1 步做到第 8 步即可上线。采用**单文件数据内嵌链路**（参照 `tricellular-circulation` 项目）：前端 JS 全部内联在 `web/index.html` 中，Edge Function 同步时将已发布成绩以 base64 内嵌到该 HTML 的 `SCORE_PAYLOAD_B64` 常量；学生打开页面时，页面与全部成绩数据**一次性下载到本地**，查分与成绩单 CSV 导出全在浏览器本地完成，无需请求外部 JSON 文件；把网页另存为单个 HTML 即可离线打开。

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
   - 若是对**已部署项目**升级，不要重跑 init.sql，按顺序执行一次 `20261226000001_name_exam_no.sql`、`20261226000002_import_roster.sql`、`20261226000003_name_only_import.sql`、`20261226000004_sub_scores.sql`（分别提供花名册考号列、名单登记函数、按姓名重分配考号的导入规则、小题分明细字段与导入清洗）。
4. 仍在 SQL Editor，执行一次（把盐换成长随机字符串，用于姓名加盐哈希；**生产环境务必执行**）：

```sql
select vault.create_secret('请替换为一段足够长的随机字符串，例如 32 位以上字母数字', 'roster_name_salt');
```

> 如果提示 `schema "vault" does not exist`，先在 SQL Editor 执行 `create extension if not exists vault with schema extensions;` 后再试；若仍不可用，可跳过，函数会自动使用 dev 回退盐，但建议尽快补上。

---

## 第 2 步：创建教师账号

1. **Authentication → Users → Add user → Create new user**：填入教师邮箱与密码，勾选 **Auto Confirm User**（避免先走邮件确认）。
2. 在 **SQL Editor** 执行，把该账号提升为教师：

```sql
update public.profiles set role = 'teacher' where email = '你的教师邮箱@example.com';
```

3. 验证：`select id, email, role from public.profiles;` 应看到 `role = teacher`。

> 前端没有注册入口，其他账号默认 `student`，无法读写成绩表。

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

## 第 5 步：配置 Database Webhook（自动触发同步）

1. Supabase Dashboard → **Database → Webhooks → Create a new hook**。
2. 配置：
   - Name：`exams_sync_github`
   - Table：`public.exams`
   - Events：勾选 **INSERT、UPDATE、DELETE**
   - Type of Webhook：**Supabase Edge Functions**
   - Edge function：`sync-scores`，Method：`POST`
   - HTTP Headers：点 **Add secret key**（自动携带 service_role key，函数入口会校验）
3. 点 **Create webhook**。

> 同步函数收到事件后不使用请求体里的成绩，而是重新从数据库读取所有 `published` 考试与成绩，以 base64 内嵌进从 `main` 分支读取的 `web/index.html` 模板，一次提交更新 `gh-pages` 的 `index.html` 并删除旧 `data/*.json`；因此重复触发是安全的。

---

## 第 6 步：配置前端并上线页面

1. 打开 `web/index.html`，找到顶部脚本开头的两行，替换为第 1 步记录的值：

```js
const SUPABASE_URL = "https://你的项目引用名.supabase.co";
const SUPABASE_ANON_KEY = "你的_anon_public_key";
```

> 只填 `anon public` key；填了 `service_role` key 等于把数据库写权限公开。
> 紧随其后的 `FIXED_CLASS` 是**固定班级**常量（默认 `高三19`）：如需服务其他班级，只改这一行；上线并导入过成绩后不要再改，否则同一学生会被分配新的花名册序号。教师界面不提供学期、年级、班级填空。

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

1. 打开站点 → **教师管理** → 用第 2 步的账号登录。
2. **（首次使用或名单变动时）登记「姓名 ↔ 考号」权威名单**，见下方「花名册对应关系」小节；成绩单里的考号列不会被读取。
3. **新建考试**：只需填考试名称、考试时间、科目、满分（默认 100）；班级固定显示为 `高三19`，无学期/年级/班级填空 → 点「创建考试（草稿）」。
4. 点该考试的「导入成绩」，二选一：
   - **CSV**：点「下载 CSV 模板」，按「姓名,分数,名次,备注」填写（**无需考号列**）后另存为 **CSV UTF-8**；
   - **Excel 成绩单（推荐，直接导入）**：直接选择学校导出的 `.xlsx`，无需整理格式。解析器会：自动在多张工作表中挑最像成绩单的一张；在前 30 行内定位表头行（含考号类或姓名类列名），跳过标题、制表说明、合并表头与空行；兼容列顺序任意、多科成绩单（按本场考试的**科目**自动选同名分数列）；列名不规范时按数据数值分布兜底推断分数列。识别不准时在「分数列」下拉手动指定，选「自动识别」恢复。CSV 同时支持 UTF-8 与 Excel ANSI(GBK)；旧版 `.xls` 需先另存为 `.xlsx`。
   - **导入只读取「姓名」列**：成绩单自带的考号列一律忽略，预览的考号列显示「考号 忽略（按名单重分配）」，入库前由数据库 `lookup_roster()` 按姓名从名单取考号与固定序号；**不在名单内的姓名该行直接丢弃**，结果会提示跳过的行数。
   - **小题分（可选）**：表头为题号（`1`、`第1题`、`T1`）或分项名（`客观题`、`主观题`、`选择题`）且数据为数值的列会自动识别，预览显示「小题分 N 列」并列出列名；导入时只保留「标签 + 得分」写入 `scores.sub_scores`，学生端按考试展示明细，下载 CSV 也含该列。无小题分列的成绩单不受影响。
   - 确认预览无错误 → 点「确认导入成绩」。预览中的「姓名」仅用于人工核对，**导入后姓名不入库**，数据库只保留加盐哈希与序号；班级统一写为固定班级常量。
5. 回到考试列表，点「发布」。
6. 在教师页底部「同步状态」点「刷新同步状态」，等待显示 **同步成功**（含最近 commit SHA）。
7. 等待 1–5 分钟 CDN 生效，再到 GitHub 仓库切到 `gh-pages` 分支检查 `index.html`：
   - 顶部 `const SCORE_PAYLOAD_B64 = "..."` 已由占位符替换为真实 base64 数据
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

- **编辑**：修改考试名称、时间、科目、满分（班级固定不可改），走 REST `PATCH /rest/v1/exams?id=eq.<id>`；已发布考试的改动会由 Database Webhook 自动同步到页面。
- **删除**：需二次确认，走 REST `DELETE /rest/v1/exams?id=eq.<id>`；`scores` 通过外键级联删除，Webhook 随后同步移除该考试的数据。
- 考试时间在页面上统一按北京时间展示与填写（`datetime-local` 值按 `Asia/Shanghai` 解释）。

---

## 常见坑与排障

| 现象 | 原因 / 处理 |
|---|---|
| 教师登录报 401 / Invalid login credentials | 第 2 步未勾选 Auto Confirm，或邮箱密码错误；先在 Authentication 中确认用户已激活 |
| 导入报「仅教师可导入成绩」 | `profiles.role` 未改为 `teacher`，回到第 2 步执行 SQL |
| 学生端一直提示「未查询到该考号」 | ① 考试未点「发布」；② 同步未完成或失败，看 `sync_jobs` 的 `last_error`；③ 考号与导入时不一致（前后空格/全角会被标准化） |
| Edge Function 报 401 unauthorized | Webhook 未选「Add secret key」，或密钥与 `SUPABASE_SERVICE_ROLE_KEY` 不一致 |
| Edge Function 报 GitHub 403 | PAT 过期、权限不足或范围不包含目标仓库；重新生成 PAT 并更新 Secrets |
| Edge Function 报 409 conflict | 并发提交冲突，同步租约会在 5 分钟后自动释放并重试；若持续失败检查 `sync_jobs.last_error` |
| 页面 404 | Pages 未指向 `gh-pages` 分支，或 Edge Function 尚未成功提交 `index.html`；检查 Settings → Pages 与 `sync_jobs.last_error` |
| 发布后数据没更新 | GitHub Pages CDN 通常有 1–5 分钟延迟；浏览器按 Ctrl+F5 强制刷新，并检查 `sync_jobs` 是否为 `success` |
| CSV 中文乱码 | UTF-8 与 Excel ANSI(GBK) 均可自动处理；若仍乱码请用 Excel 另存为 **CSV UTF-8** |
| 选完 Excel 后报 `Failed to construct 'DecompressionStream': Unsupported compression format: 'deflate-raw'` | 旧版浏览器不支持原生 raw-DEFLATE 解压；当前版本已内置纯 JS 解压兜底，Ctrl+F5 强刷页面后重试即可，无需升级浏览器 |
| Excel 报「未识别成绩单」 | 所有工作表前 30 行内都要有含考号类或姓名类列名的表头行，且表头至少 2 个非空单元格；图片型报告、纯合并大标题请另存为标准表格 `.xlsx` |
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
