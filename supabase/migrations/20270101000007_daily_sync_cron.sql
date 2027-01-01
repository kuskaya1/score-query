-- ----------------------------------------------------------------------------
-- 每天早上 8 点（北京时间）定时重新内置成绩
-- 原理：pg_cron 定时执行 enqueue_site_sync()（SECURITY DEFINER，从 vault 取
--       service_key 调 sync-scores Edge Function，与成绩触发器走同一链路）。
-- cron.schedule 使用 UTC：北京时间 08:00 = UTC 00:00（北京无夏令时，恒定偏移）。
-- 幂等：重复执行迁移会先取消同名任务再重建；Edge Function 侧有内容哈希去重，
--       当天成绩无变化时同步会跳过，不会产生多余提交。
-- ----------------------------------------------------------------------------

create extension if not exists pg_cron;

-- 重建同名任务（幂等）
do $$
begin
  if exists (select 1 from cron.job where jobname = 'daily-0800-sync-scores') then
    perform cron.unschedule('daily-0800-sync-scores');
  end if;
end $$;

select cron.schedule(
  'daily-0800-sync-scores',
  '0 0 * * *', -- UTC 00:00 = 北京时间 08:00
  $job$ select public.enqueue_site_sync(); $job$
);
