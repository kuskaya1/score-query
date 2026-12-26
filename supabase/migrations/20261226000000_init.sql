-- ============================================================================
-- 成绩查询系统初始化迁移
-- 数据模型：exams（考试主表）1 : N scores（成绩明细表）
-- 支撑表：profiles（角色）、student_roster（姓名哈希→跨考试固定序号映射）
--         sync_jobs（同步租约与幂等）、audit_logs（教师操作审计）
-- 姓名明文不落库：教师端上传后由 name_to_seq() 在数据库内转为加盐哈希并分配序号
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. 角色档案
-- ----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  role text not null default 'student' check (role in ('student', 'teacher', 'admin')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, coalesce(new.email, ''), 'student')
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 2. 两张成绩表
-- ----------------------------------------------------------------------------
create table if not exists public.exams (
  id uuid primary key default gen_random_uuid(),
  exam_name text not null check (char_length(exam_name) between 1 and 120),
  exam_time timestamptz not null,
  subject text not null check (char_length(subject) between 1 and 60),
  semester text,
  grade text,
  roster_scope text not null check (char_length(roster_scope) between 1 and 80),
  -- 花名册作用域，如「2026级3班」，同一作用域内姓名→序号跨考试固定
  full_score numeric(6,2) not null default 100 check (full_score > 0),
  publish_status text not null default 'draft' check (publish_status in ('draft', 'published', 'archived')),
  version integer not null default 1 check (version >= 1),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_exams_status on public.exams (publish_status, exam_time desc);

create table if not exists public.scores (
  id uuid primary key default gen_random_uuid(),
  exam_id uuid not null references public.exams(id) on delete cascade,
  exam_no text not null check (char_length(exam_no) between 1 and 40),
  student_seq integer not null check (student_seq > 0),
  -- 由 name_to_seq() 生成的跨考试固定花名册序号，姓名明文不入库
  score numeric(6,2) not null check (score >= 0),
  class_name text,
  rank integer check (rank is null or rank > 0),
  remark text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_scores_exam_no unique (exam_id, exam_no),
  constraint uq_scores_exam_seq unique (exam_id, student_seq)
);

create index if not exists idx_scores_exam_id on public.scores (exam_id);
create index if not exists idx_scores_seq on public.scores (student_seq);

-- ----------------------------------------------------------------------------
-- 3. 支撑表：花名册映射（仅教师可读，Edge Function 禁止读取）
-- ----------------------------------------------------------------------------
create table if not exists public.student_roster (
  id uuid primary key default gen_random_uuid(),
  scope_key text not null,
  name_hash text not null,
  seq integer not null check (seq > 0),
  created_at timestamptz not null default now(),
  constraint uq_roster_name unique (scope_key, name_hash),
  constraint uq_roster_seq unique (scope_key, seq)
);

create index if not exists idx_roster_scope on public.student_roster (scope_key);

-- ----------------------------------------------------------------------------
-- 4. 支撑表：同步任务与审计
-- ----------------------------------------------------------------------------
create table if not exists public.sync_jobs (
  id integer primary key default 1 check (id = 1),
  status text not null default 'idle' check (status in ('idle', 'running', 'success', 'failed')),
  locked_at timestamptz,
  content_hash text,
  commit_sha text,
  last_error text,
  updated_at timestamptz not null default now()
);

insert into public.sync_jobs (id) values (1) on conflict (id) do nothing;

create table if not exists public.audit_logs (
  id bigint generated always as identity primary key,
  actor uuid references auth.users(id) on delete set null,
  action text not null,
  target_id uuid,
  detail jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_logs_created on public.audit_logs (created_at desc);

-- ----------------------------------------------------------------------------
-- 5. 通用辅助函数
-- ----------------------------------------------------------------------------
create or replace function public.is_teacher()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role in ('teacher', 'admin')
  );
$$;

create or replace function public.normalize_name(p_name text)
returns text
language sql
immutable
as $$
  select regexp_replace(trim(coalesce(p_name, '')), '[\s　]+', '', 'g');
$$;

create or replace function public.normalize_exam_no(p_exam_no text)
returns text
language sql
immutable
as $$
  select upper(regexp_replace(trim(coalesce(p_exam_no, '')), '[\s　]+', '', 'g'));
$$;

-- 读取花名册哈希盐：优先 Supabase Vault，未配置时使用 dev 回退值
-- 生产环境请在 SQL Editor 执行一次：
--   select vault.create_secret('一段足够长的随机字符串', 'roster_name_salt');
create or replace function public.roster_salt()
returns text
language plpgsql
stable
security definer
set search_path = public, vault, pg_catalog
as $$
declare
  v_salt text;
begin
  if to_regclass('vault.decrypted_secrets') is not null then
    select decrypted_secret into v_salt
    from vault.decrypted_secrets
    where name = 'roster_name_salt'
    limit 1;
  end if;
  return coalesce(v_salt, 'dev-only-roster-salt-change-in-prod');
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. 核心函数：姓名 → 跨考试固定序号
-- 输入标准化姓名与作用域，返回稳定序号；同作用域同名永远返回同一序号
-- 姓名只参与加盐 SHA-256 哈希，明文不落库
-- ----------------------------------------------------------------------------
create or replace function public.name_to_seq(p_name text, p_scope_key text)
returns integer
language plpgsql
security definer
set search_path = public, extensions, pg_catalog
as $$
declare
  v_norm text := public.normalize_name(p_name);
  v_hash text;
  v_seq integer;
begin
  if v_norm = '' then
    raise exception '姓名不能为空';
  end if;
  if coalesce(trim(p_scope_key), '') = '' then
    raise exception '花名册作用域不能为空';
  end if;

  v_hash := encode(
    digest(public.roster_salt() || '|' || p_scope_key || '|' || v_norm, 'sha256'),
    'hex'
  );

  -- 同一作用域内串行分配序号，避免并发上传撞号
  perform pg_advisory_xact_lock(hashtext('roster:' || p_scope_key));

  select seq into v_seq
  from public.student_roster
  where scope_key = p_scope_key and name_hash = v_hash;

  if found then
    return v_seq;
  end if;

  select coalesce(max(seq), 0) + 1 into v_seq
  from public.student_roster
  where scope_key = p_scope_key;

  insert into public.student_roster (scope_key, name_hash, seq)
  values (p_scope_key, v_hash, v_seq);

  return v_seq;
end;
$$;

-- ----------------------------------------------------------------------------
-- 7. 批量导入成绩（原子事务：姓名转序号 + 写入 scores）
-- p_rows 元素结构：{ exam_no, name, score, class_name?, rank?, remark? }
-- ----------------------------------------------------------------------------
create or replace function public.import_scores(
  p_exam_id uuid,
  p_rows jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_exam public.exams%rowtype;
  v_row jsonb;
  v_no text;
  v_seq integer;
  v_score numeric;
  v_count integer := 0;
  v_seen jsonb := '{}'::jsonb;
begin
  if not public.is_teacher() then
    raise exception '仅教师可导入成绩';
  end if;

  select * into v_exam from public.exams where id = p_exam_id for update;
  if not found then
    raise exception '考试不存在';
  end if;

  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception '导入数据为空';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception '单次导入不能超过 5000 行';
  end if;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    v_no := public.normalize_exam_no(v_row->>'exam_no');
    if v_no = '' then
      raise exception '存在空考号';
    end if;
    if v_seen ? v_no then
      raise exception '文件内考号重复：%', v_no;
    end if;
    v_seen := v_seen || jsonb_build_object(v_no, true);

    v_score := nullif(v_row->>'score', '')::numeric;
    if v_score is null or v_score < 0 or v_score > v_exam.full_score then
      raise exception '考号 % 的分数超出 0 ~ % 范围', v_no, v_exam.full_score;
    end if;

    -- 入库前将姓名转为跨考试固定的花名册序号
    v_seq := public.name_to_seq(v_row->>'name', v_exam.roster_scope);

    insert into public.scores (exam_id, exam_no, student_seq, score, class_name, rank, remark)
    values (
      p_exam_id,
      v_no,
      v_seq,
      v_score,
      nullif(v_row->>'class_name', ''),
      nullif(v_row->>'rank', '')::integer,
      nullif(v_row->>'remark', '')
    )
    on conflict (exam_id, exam_no) do update set
      student_seq = excluded.student_seq,
      score = excluded.score,
      class_name = excluded.class_name,
      rank = excluded.rank,
      remark = excluded.remark,
      updated_at = now();

    v_count := v_count + 1;
  end loop;

  -- 导入后回到草稿态并递增版本，需教师显式发布才同步到 GitHub
  update public.exams
  set publish_status = 'draft', version = version + 1, updated_at = now()
  where id = p_exam_id;

  insert into public.audit_logs (actor, action, target_id, detail)
  values (auth.uid(), 'import_scores', p_exam_id, jsonb_build_object('rows', v_count));

  return jsonb_build_object('imported', v_count, 'version', v_exam.version + 1);
end;
$$;

-- ----------------------------------------------------------------------------
-- 8. 发布 / 撤回考试（触发 Database Webhook → Edge Function 同步）
-- p_action: 'publish' | 'archive'
-- ----------------------------------------------------------------------------
create or replace function public.set_exam_status(p_exam_id uuid, p_action text)
returns public.exams
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_exam public.exams%rowtype;
  v_status text;
begin
  if not public.is_teacher() then
    raise exception '仅教师可发布或撤回考试';
  end if;
  if p_action not in ('publish', 'archive') then
    raise exception '无效操作';
  end if;

  v_status := case when p_action = 'publish' then 'published' else 'archived' end;

  update public.exams
  set publish_status = v_status, version = version + 1, updated_at = now()
  where id = p_exam_id
  returning * into v_exam;

  if not found then
    raise exception '考试不存在';
  end if;

  insert into public.audit_logs (actor, action, target_id, detail)
  values (auth.uid(), p_action || '_exam', p_exam_id, jsonb_build_object('version', v_exam.version));

  return v_exam;
end;
$$;

-- ----------------------------------------------------------------------------
-- 9. 同步租约（Edge Function 通过 service_role 调用，防止并发重复提交）
-- ----------------------------------------------------------------------------
create or replace function public.sync_lock_try()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ok boolean;
begin
  update public.sync_jobs
  set status = 'running', locked_at = now(), updated_at = now()
  where id = 1
    and (status <> 'running' or locked_at < now() - interval '5 minutes')
  returning true into v_ok;
  return coalesce(v_ok, false);
end;
$$;

create or replace function public.sync_lock_finish(
  p_status text,
  p_content_hash text default null,
  p_commit_sha text default null,
  p_error text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.sync_jobs
  set status = p_status,
      locked_at = null,
      content_hash = coalesce(p_content_hash, content_hash),
      commit_sha = coalesce(p_commit_sha, commit_sha),
      last_error = p_error,
      updated_at = now()
  where id = 1;
end;
$$;

-- ----------------------------------------------------------------------------
-- 10. 行级安全策略（RLS）
-- ----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.exams enable row level security;
alter table public.scores enable row level security;
alter table public.student_roster enable row level security;
alter table public.sync_jobs enable row level security;
alter table public.audit_logs enable row level security;

-- profiles：本人可读自己的档案，角色不可由前端自行修改
create policy profiles_select_self on public.profiles
  for select to authenticated using (id = auth.uid());

-- exams / scores / student_roster：仅教师可读写，anon 完全无权
create policy exams_teacher_all on public.exams
  for all to authenticated using (public.is_teacher()) with check (public.is_teacher());

create policy scores_teacher_all on public.scores
  for all to authenticated using (public.is_teacher()) with check (public.is_teacher());

create policy roster_teacher_all on public.student_roster
  for all to authenticated using (public.is_teacher()) with check (public.is_teacher());

-- 同步任务与审计仅教师可读，写入由 service_role 绕过 RLS 完成
create policy sync_jobs_teacher_read on public.sync_jobs
  for select to authenticated using (public.is_teacher());

create policy audit_teacher_read on public.audit_logs
  for select to authenticated using (public.is_teacher());

-- 最小权限：核心哈希/序号函数不允许前端直接调用，仅由 SECURITY DEFINER RPC 内部使用
revoke all on function public.name_to_seq(text, text) from public, anon, authenticated;
revoke all on function public.roster_salt() from public, anon, authenticated;
revoke all on function public.normalize_name(text) from public, anon, authenticated;
revoke all on function public.normalize_exam_no(text) from public, anon, authenticated;
-- is_teacher() 被 RLS 策略直接引用，authenticated 必须保留执行权限
revoke all on function public.is_teacher() from public, anon;
grant execute on function public.is_teacher() to authenticated;

-- RPC 执行权限：教师可调用导入与发布；同步租约仅 service_role
revoke all on function public.import_scores(uuid, jsonb) from public, anon;
grant execute on function public.import_scores(uuid, jsonb) to authenticated;
revoke all on function public.set_exam_status(uuid, text) from public, anon;
grant execute on function public.set_exam_status(uuid, text) to authenticated;
revoke all on function public.sync_lock_try() from public, anon, authenticated;
revoke all on function public.sync_lock_finish(text, text, text, text) from public, anon, authenticated;
grant execute on function public.sync_lock_try() to service_role;
grant execute on function public.sync_lock_finish(text, text, text, text) to service_role;
