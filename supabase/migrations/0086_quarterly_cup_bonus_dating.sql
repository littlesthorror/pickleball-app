-- Quarterly Cup placement bonus dating (2026-11-30, Ben's request).
-- Cups completed BEFORE 1 Jan 2027 (the Cups finishing 30 Nov 2026) still earn
-- the +15/+10/+5 top-three bonus, but it is dated 1 Jan 2027 (bonus_at) so it
-- lands when the new rules start and changes nothing before then. No
-- multiplier is applied to these retrospective bonuses.
--   bonus_at          when the bonus counts from (null = created_at, i.e. a Cup
--                     completed on/after 1 Jan 2027, handled by the replay)
--   bonus_applied_at  set by the one-off job below once it has added the points
--                     directly to player_ratings. The rating replay
--                     (recompute-ratings etc.) rebuilds from scratch and also
--                     includes the bonus, so a later recompute is consistent.
alter table public.quarterly_cup_results
  add column if not exists bonus_at timestamptz,
  add column if not exists bonus_applied_at timestamptz;

create or replace function public.apply_quarterly_cup_bonuses_2027()
returns void
language plpgsql
security definer
set search_path = public
as $fn$
begin
  update player_ratings pr
  set rating = pr.rating + s.pts,
      updated_at = now()
  from (
    select pid, sum(pts) as pts
    from (
      select t.player1_id as pid, case r.placement when 1 then 15 when 2 then 10 when 3 then 5 else 0 end as pts
      from quarterly_cup_results r join quarterly_cup_teams t on t.id = r.team_id
      where r.bonus_at is not null and r.bonus_at <= now() and r.bonus_applied_at is null
      union all
      select t.player2_id, case r.placement when 1 then 15 when 2 then 10 when 3 then 5 else 0 end
      from quarterly_cup_results r join quarterly_cup_teams t on t.id = r.team_id
      where r.bonus_at is not null and r.bonus_at <= now() and r.bonus_applied_at is null
    ) x
    group by pid
  ) s
  where pr.player_id = s.pid;

  update quarterly_cup_results
  set bonus_applied_at = now()
  where bonus_at is not null and bonus_at <= now() and bonus_applied_at is null;
end;
$fn$;

revoke all on function public.apply_quarterly_cup_bonuses_2027() from public, anon, authenticated;

-- One-off: 00:01 UTC on 1 Jan, then the job removes itself.
select cron.schedule(
  'quarterly-cup-bonuses-2027',
  '1 0 1 1 *',
  $cmd$ select public.apply_quarterly_cup_bonuses_2027(); select cron.unschedule('quarterly-cup-bonuses-2027'); $cmd$
);
