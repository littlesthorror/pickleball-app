-- New rating rules launched early (2026-12-20), applied from 2026-12-19 00:00 UTC
-- (edge functions confirm-match / recompute-ratings / edit-match / delete-match
-- now use NEW_RULES_FROM = 2026-12-19).
-- 1. League podium bonuses count now (they were dated 1 Jan 2027).
update public.quarterly_cup_results
set bonus_at = now()
where bonus_at is not null and bonus_applied_at is null;
-- 2. Pay them out immediately; a later Recompute rebuilds from scratch and
--    includes the same bonus.
select public.apply_quarterly_cup_bonuses_2027();
-- 3. FAQ: real start date, applied now.
do $$
declare def text;
begin
  def := pg_get_functiondef('public.apply_faq_2027_changes()'::regprocedure);
  def := replace(def, 'From 1 January 2027', 'From 19 December 2026');
  def := replace(def, 'available from 1 January 2027', 'available now');
  def := replace(def, '1 January 2027', '19 December 2026');
  execute def;
end
$$;
select public.apply_faq_2027_changes();
-- 4. The one-off 1 Jan jobs are no longer needed.
select cron.unschedule('quarterly-cup-bonuses-2027');
select cron.unschedule('faq-2027-changes');
