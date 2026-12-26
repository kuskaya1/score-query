-- ============================================================================
-- 增量迁移：花名册「姓名 ↔ 考号」对应关系批量登记
-- 教师可调用 public.import_roster(scope, rows, overwrite) 灌入权威名单；
-- 之后「仅姓名」成绩单由 resolve_exam_no 按姓名反查考号。
-- 名单与成绩单中出现的考号若冲突，一律报错，避免学生查分凭据漂移。
-- ============================================================================

create or replace function public.import_roster(
  p_scope_key text,
  p_rows jsonb,
  p_overwrite boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_catalog
as $$
declare
  v_row jsonb;
  v_name text;
  v_no text;
  v_seq integer;
  v_prev text;
  v_count integer := 0;
  v_seen jsonb := '{}'::jsonb;
begin
  if not public.is_teacher() then
    raise exception '仅教师可导入花名册';
  end if;
  if coalesce(trim(p_scope_key), '') = '' then
    raise exception '花名册作用域不能为空';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception '名单为空';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception '单次导入不能超过 5000 行';
  end if;

  for v_row in select * from jsonb_array_elements(p_rows)
  loop
    v_name := public.normalize_name(v_row->>'name');
    v_no := public.normalize_exam_no(v_row->>'exam_no');
    if v_name = '' then
      raise exception '名单中存在空姓名';
    end if;
    if v_no = '' then
      raise exception '姓名 % 的考号为空', v_name;
    end if;
    if v_seen ? v_no then
      raise exception '名单内考号重复：%', v_no;
    end if;
    v_seen := v_seen || jsonb_build_object(v_no, true);

    -- 姓名 → 跨考试固定序号（姓名明文不入库，只留加盐哈希）
    v_seq := public.name_to_seq(v_name, p_scope_key);

    if exists (
      select 1 from public.student_roster
       where scope_key = p_scope_key and exam_no = v_no and seq <> v_seq
    ) then
      raise exception '考号 % 已登记给其他姓名，请核对名单', v_no;
    end if;

    select exam_no into v_prev
      from public.student_roster
     where scope_key = p_scope_key and seq = v_seq;
    if coalesce(v_prev, '') <> '' and v_prev <> v_no and not p_overwrite then
      raise exception '姓名 % 已登记考号 %，与名单 % 不一致（如需更正请显式覆盖）', v_name, v_prev, v_no;
    end if;
    update public.student_roster
       set exam_no = v_no
     where scope_key = p_scope_key and seq = v_seq;

    v_count := v_count + 1;
  end loop;

  insert into public.audit_logs (actor, action, detail)
  values (auth.uid(), 'import_roster', jsonb_build_object('scope', p_scope_key, 'rows', v_count));

  return jsonb_build_object('imported', v_count);
end;
$$;

revoke all on function public.import_roster(text, jsonb, boolean) from public, anon;
grant execute on function public.import_roster(text, jsonb, boolean) to authenticated;
