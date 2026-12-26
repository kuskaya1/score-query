-- ============================================================================
-- 增量迁移：成绩单只读姓名，考号由权威名单按姓名重分配
-- 规则：
--   1) 导入时忽略成绩单中的考号列，只以姓名匹配花名册；
--   2) 命中名单 → 使用名单里的考号 + 跨考试固定序号；
--   3) 不在名单内的姓名 → 该行直接跳过（不写入 scores，也不新增花名册条目）；
--   4) 名单由教师通过 public.import_roster() 维护。
-- ============================================================================

-- 只查不建：按姓名哈希返回已登记的序号与考号，未登记返回空行
create or replace function public.lookup_roster(p_name text, p_scope_key text)
returns table(student_seq integer, exam_no text)
language sql
stable
security definer
set search_path = public, extensions, pg_catalog
as $$
  select r.seq, r.exam_no
    from public.student_roster r
   where r.scope_key = p_scope_key
     and r.name_hash = encode(
       digest(public.roster_salt() || '|' || p_scope_key || '|' || public.normalize_name(p_name), 'sha256'),
       'hex');
$$;

revoke all on function public.lookup_roster(text, text) from public, anon, authenticated;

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
  v_name text;
  v_no text;
  v_seq integer;
  v_score numeric;
  v_count integer := 0;
  v_skipped integer := 0;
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
    v_name := public.normalize_name(v_row->>'name');

    -- 考号完全不采信成绩单，只按姓名从权威名单重分配
    select student_seq, exam_no into v_seq, v_no
      from public.lookup_roster(v_name, v_exam.roster_scope);
    if not found or v_seq is null or coalesce(v_no, '') = '' then
      v_skipped := v_skipped + 1;   -- 不在名单内：相关内容直接删除
      continue;
    end if;
    if v_seen ? v_no then
      raise exception '名单内姓名重复导致考号重复：%', v_no;
    end if;
    v_seen := v_seen || jsonb_build_object(v_no, true);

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
  values (auth.uid(), 'import_scores', p_exam_id,
          jsonb_build_object('rows', v_count, 'skipped', v_skipped));

  return jsonb_build_object('imported', v_count, 'skipped', v_skipped,
                            'version', v_exam.version + 1);
end;
$$;
