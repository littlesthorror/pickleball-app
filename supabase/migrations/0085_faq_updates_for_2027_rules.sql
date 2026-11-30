-- FAQ updates for the 1 Jan 2027 rating/format changes (2026-11-30, Ben's
-- request). The FAQ must not describe the new rules before they start, so the
-- edits live in a function that a one-off pg_cron job runs at 00:05 UTC on
-- 1 Jan 2027 and then removes itself. Every statement is idempotent (guarded
-- by a marker string / existence check), so a manual re-run is harmless.
--
-- Also fixes one answer that was already out of date: "Do both players on a
-- team get the same rating change?" (ratings have been per-player since
-- 13 Oct 2026, so partners do not always move by exactly the same amount).

create or replace function public.apply_faq_2027_changes()
returns void
language plpgsql
security definer
set search_path = public
as $fn$
begin
  -- 1. Match format
  update faq_items
  set answer = $a$From 1 January 2027, competitive games are played the traditional way: first to 11 points. Tournament and Quarterly Cup finals are first to 15. There's no timer any more, so no more big, lopsided scores.

Games start once everyone is ready and Dan has said go. It is your responsibility to keep your own score and to give the correct final score to Dan after each game.$a$
  where question = 'How do competitive matches work?';

  -- 2. How points are calculated
  update faq_items
  set answer = answer || $a$

From 1 January 2027, if you win a game your rating can't go down. If you do as well as the app expected, or better, you gain points - and the bigger your margin over what was expected, the more you gain. If you win but do worse than expected, your rating simply stays level.

Tournament and Quarterly Cup games have their own rewards - see "How do tournament and Quarterly Cup points work?"$a$
  where question = 'How are points calculated in general?'
    and answer not like '%From 1 January 2027%';

  -- 3. Rating going down
  update faq_items
  set answer = answer || $a$

From 1 January 2027, winning a game will never lower your rating.$a$
  where question = 'What if my rating goes down?'
    and answer not like '%From 1 January 2027%';

  -- 4. Same rating change for both players (already out of date)
  update faq_items
  set answer = $a$Not always. Both players on a team share the same result, and the team's rating going into the match is the average of the two players' ratings.

Each player is then updated individually, using their own rating and how settled it is. So partners won't always move by exactly the same number of points - a newer player with a less certain rating can move by a different amount from a settled partner.$a$
  where question = 'Do both players on a team get the same rating change?';

  -- 5. New players
  update faq_items
  set answer = answer || $a$

If you choose to reset your rating (see "Can I reset my rating?"), you go back to the same position as a new player: 1500, with a fresh 12-game establishing period.$a$
  where question = 'What happens if I''m a new player?'
    and answer not like '%Can I reset my rating%';

  -- 6. Seasons
  update faq_items
  set answer = answer || $a$

The one exception is the optional rating reset, available from 1 January 2027 - see "Can I reset my rating?"$a$
  where question = 'How do Seasons work?'
    and answer not like '%Can I reset my rating%';

  -- 7. New questions
  insert into faq_items (question, answer, sort_order)
  select 'How do tournament and Quarterly Cup points work?',
$a$From 1 January 2027, competition games are worth more, because they're harder: more nerves and more at stake.

**Play and score:** any points you gain in a tournament or Quarterly Cup game are multiplied by 1.5, whatever your final placing. Losses aren't made any bigger, so entering is never a risk.

**Finish well:** on top of that, when the competition finishes, every player on the top three teams gets a bonus:

- Winners: +15 points
- Runners-up: +10 points
- Third place: +5 points

A team that wins a tournament could earn around 35 more points than from the same games in a normal session. Even if you don't make the podium, you still earn a few extra points for taking part.$a$,
         5
  where not exists (select 1 from faq_items where question = 'How do tournament and Quarterly Cup points work?');

  insert into faq_items (question, answer, sort_order)
  select 'Can I reset my rating?',
$a$Yes - it's optional. From 1 January 2027 you can ask an admin to reset your rating so you can start the new year afresh under the new system.

Your badges, game history, stats and awards all stay. Only your rating goes back to a brand-new player's: 1500, with your first 12 games after the reset counting as "settling in", the same as when you first joined.

It's most useful if your rating has dropped under the old timed games, or if you've been winning but not climbing. It's probably not worth it if you're happy with your rating.

Only admins can reset ratings, so message an admin if you'd like one.$a$,
         6
  where not exists (select 1 from faq_items where question = 'Can I reset my rating?');
end;
$fn$;

revoke all on function public.apply_faq_2027_changes() from public, anon, authenticated;

-- One-off: 00:05 UTC on 1 Jan, then the job unschedules itself.
select cron.schedule(
  'faq-2027-changes',
  '5 0 1 1 *',
  $cmd$ select public.apply_faq_2027_changes(); select cron.unschedule('faq-2027-changes'); $cmd$
);
