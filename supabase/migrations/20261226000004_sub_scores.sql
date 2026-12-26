-- 增量迁移：成绩支持「小题分」明细（题目/分项标签 + 得分）
-- 数据结构：scores.sub_scores jsonb = [{"label":"1","score":25},{"label":"客观题","score":25}]
-- 小题分属于成绩明细，不含姓名与明文考号，可随已发布考试同步到 GitHub Pages。

alter table public.scores
  add column if not exists sub_scores jsonb not null default '[]'::jsonb;

-- CHECK 约束不能包含子查询，用 immutable 函数校验数组结构
create or replace function public.validate_sub_scores(p jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_catalog
as $$
  select jsonb_typeof(coalesce(p, '[]'::jsonb)) = 'array'
     and jsonb_array_length(coalesce(p, '[]'::jsonb)) <= 60
     and not exists (
       select 1
         from jsonb_array_elements(coalesce(p, '[]'::jsonb)) e
        where jsonb_typeof(e) <> 'object'
           or coalesce(e->>'label', '') = ''
           or char_length(coalesce(e->>'label', '')) > 20
           or jsonb_typeof(e->'score') <> 'number'
           or case when jsonb_typeof(e->'score') = 'number'
                   then (e->>'score')::numeric < 0 else true end
     );
$$;

alter table public.scores drop constraint if exists ck_scores_sub_scores;
alter table public.scores
  add constraint ck_scores_sub_scores check (public.validate_sub_scores(sub_scores));

-- ----------------------------------------------------------------------------
-- 重建导入函数：白名单式清洗 sub_scores（只保留 label + 数值分数），随成绩入库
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
  v_name text;
  v_no text;
  v_seq integer;
  v_score numeric;
  v_subs jsonb := '[]'::jsonb;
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

    -- 只保留合法的「标签 + 数值分数」，杜绝其它文本夹带入库/同步
    select coalesce(
      jsonb_agg(jsonb_build_object('label', left(e->>'label', 20),
                                   'score', (e->>'score')::numeric) order by ord),
      '[]'::jsonb)
      into v_subs
      from jsonb_array_elements(
        case when jsonb_typeof(v_row->'sub_scores') = 'array'
             then v_row->'sub_scores' else '[]'::jsonb end
      ) with ordinality as t(e, ord)
     where jsonb_typeof(e) = 'object'
       and coalesce(e->>'label', '') <> ''
       and jsonb_typeof(e->'score') = 'number'
       and (e->>'score')::numeric >= 0
       and (e->>'score')::numeric <= v_exam.full_score * 1.2;

    insert into public.scores (exam_id, exam_no, student_seq, score, class_name, rank, remark, sub_scores)
    values (
      p_exam_id,
      v_no,
      v_seq,
      v_score,
      nullif(v_row->>'class_name', ''),
      nullif(v_row->>'rank', '')::integer,
      nullif(v_row->>'remark', ''),
      v_subs
    )
    on conflict (exam_id, exam_no) do update set
      student_seq = excluded.student_seq,
      score = excluded.score,
      class_name = excluded.class_name,
      rank = excluded.rank,
      remark = excluded.remark,
      sub_scores = excluded.sub_scores,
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
