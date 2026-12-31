-- ============================================================================
-- 增量迁移：科目教师账号（语数英物化地）
-- 规则：
--   1) profiles 增加 subject 列，标记教师所属科目；
--   2) 数学教师可管理「数学」与「全科」考试，其余科目教师仅限本科目；
--   3) 未绑定科目的旧账号保持完全兼容（不限科目）；
--   4) 通过 RLS + 触发器双层约束：直接 REST 写入由 RLS 拦截，
--      SECURITY DEFINER RPC（import_scores / set_exam_status）由行级触发器拦截。
-- 六个科目账号在 Supabase Auth 后台（或 Management API）创建：
--   yuwen@score-query.local  语文   shuxue@score-query.local 数学
--   yingyu@score-query.local 英语   wuli@score-query.local   物理
--   huaxue@score-query.local 化学   dili@score-query.local   地理
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. profiles.subject
-- ----------------------------------------------------------------------------
alter table public.profiles add column if not exists subject text;

-- 旧教师账号视为地理教师（现有考试均为地理，保持可用）
update public.profiles
   set subject = '地理'
 where subject is null
   and email = 'teacher@score-query.local';

-- ----------------------------------------------------------------------------
-- 2. 科目辅助函数
-- ----------------------------------------------------------------------------
create or replace function public.teacher_subject()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select subject from public.profiles where id = auth.uid();
$$;

-- 教师可管理的科目：未绑定（旧账号）不限；数学教师可用 数学/全科；其余仅本科目
create or replace function public.subject_allowed(p_subject text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.teacher_subject(), '') = ''
      or public.teacher_subject() = p_subject
      or (public.teacher_subject() = '数学' and p_subject in ('数学', '全科'));
$$;

revoke all on function public.teacher_subject() from public, anon;
revoke all on function public.subject_allowed(text) from public, anon;
grant execute on function public.teacher_subject() to authenticated;
grant execute on function public.subject_allowed(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. exams RLS：读写仍限教师，新增/更新/删除按科目约束
-- ----------------------------------------------------------------------------
drop policy if exists exams_teacher_all on public.exams;

create policy exams_teacher_select on public.exams
  for select to authenticated
  using (public.is_teacher());

create policy exams_teacher_insert on public.exams
  for insert to authenticated
  with check (public.is_teacher() and public.subject_allowed(subject));

create policy exams_teacher_update on public.exams
  for update to authenticated
  using (public.is_teacher() and public.subject_allowed(subject))
  with check (public.is_teacher() and public.subject_allowed(subject));

create policy exams_teacher_delete on public.exams
  for delete to authenticated
  using (public.is_teacher() and public.subject_allowed(subject));

-- ----------------------------------------------------------------------------
-- 4. 行级触发器兜底：拦截 SECURITY DEFINER RPC 的跨科目写入
--    （service_role / 未绑定科目的旧账号不受限）
-- ----------------------------------------------------------------------------
create or replace function public.guard_exam_subject()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.subject_allowed(new.subject) then
    raise exception '当前教师账号（%）无权管理「%」科目的考试',
      coalesce((select email from public.profiles where id = auth.uid()), '未绑定科目'), new.subject;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_exams_subject on public.exams;
create trigger trg_exams_subject
  before insert or update on public.exams
  for each row
  when (auth.uid() is not null)
  execute function public.guard_exam_subject();

create or replace function public.guard_scores_subject()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_subject text;
begin
  select subject into v_subject from public.exams where id = new.exam_id;
  if v_subject is not null and not public.subject_allowed(v_subject) then
    raise exception '当前教师账号无权写入「%」科目的成绩', v_subject;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_scores_subject on public.scores;
create trigger trg_scores_subject
  before insert or update on public.scores
  for each row
  when (auth.uid() is not null)
  execute function public.guard_scores_subject();
