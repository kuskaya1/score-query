-- ============================================================================
-- 增量迁移：支持「仅姓名」成绩单导入
-- 花名册登记姓名哈希对应的考号；成绩单无考号列时按姓名反查补全
-- 依赖 20261226000000_init.sql（name_to_seq / import_scores）
-- ============================================================================

alter table public.student_roster add column if not exists exam_no text;

-- 同一作用域内一个考号只能属于一个花名册序号；未登记（NULL/空）不参与唯一约束
create unique index if not exists uq_roster_exam_no
  on public.student_roster (scope_key, exam_no)
  where exam_no is not null and exam_no <> '';

comment on column public.student_roster.exam_no is
  '姓名对应的考号；由含考号列成绩的导入自动登记，供无考号成绩单反查';

-- 姓名 → 考号：先取跨考试固定序号，再查该序号已登记的考号
create or replace function public.resolve_exam_no(p_name text, p_scope_key text)
returns text
language plpgsql
security definer
set search_path = public, extensions, pg_catalog
as $$
declare
  v_seq integer;
  v_no text;
begin
  v_seq := public.name_to_seq(p_name, p_scope_key);
  select exam_no into v_no
    from public.student_roster
   where scope_key = p_scope_key and seq = v_seq;
  if coalesce(v_no, '') = '' then
    raise exception '姓名「%」尚未登记考号：请先导入一份含「考号」列且包含该学生的成绩单', p_name;
  end if;
  return v_no;
end;
$$;

-- 与 name_to_seq 一致：禁止前端直接调用，仅由 SECURITY DEFINER RPC 内部使用
revoke all on function public.resolve_exam_no(text, text) from public, anon, authenticated;

-- 批量导入：exam_no 允许为空（由姓名反查），含考号时自动登记姓名→考号映射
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
  v_prev_no text;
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
    -- 姓名先转固定序号（无考号列时 name 为真实姓名，有姓名列时同样入库前转换）
    v_seq := public.name_to_seq(v_row->>'name', v_exam.roster_scope);
    v_no := public.normalize_exam_no(v_row->>'exam_no');

    -- 成绩单没有考号列：按姓名反查已登记的考号
    if v_no = '' then
      v_no := public.resolve_exam_no(v_row->>'name', v_exam.roster_scope);
    end if;
    if v_no = '' then
      raise exception '存在空考号';
    end if;
    if v_seen ? v_no then
      raise exception '文件内考号重复：%', v_no;
    end if;
    v_seen := v_seen || jsonb_build_object(v_no, true);

    -- 登记或校验「姓名哈希 → 考号」映射，保证学生查分凭据跨考试稳定
    select exam_no into v_prev_no
      from public.student_roster
     where scope_key = v_exam.roster_scope and seq = v_seq;
    if coalesce(v_prev_no, '') <> '' and v_prev_no <> v_no then
      raise exception '姓名「%」已登记考号 %，与本次 % 不一致', v_row->>'name', v_prev_no, v_no;
    end if;
    if coalesce(v_prev_no, '') = '' then
      update public.student_roster
         set exam_no = v_no
       where scope_key = v_exam.roster_scope and seq = v_seq;
    end if;

    v_score := nullif(v_row->>'score', '')::numeric;
    if v_score is null or v_score < 0 or v_score > v_exam.full_score then
      raise exception '考号 % 的分数超出 0 ~ % 范围', v_no, v_exam.full_score;
    end if;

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
