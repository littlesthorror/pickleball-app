-- Season standings only list players who have played at least one game in
-- that season (2026-12-01, Ben's request). Previously anyone with 12+ lifetime
-- games appeared, even with 0 games in the season. Everything else unchanged.
create or replace function public.get_season_standings(p_season_start timestamp with time zone, p_as_of timestamp with time zone)
 returns table(player_id uuid, rank bigint, rating numeric, games integer, wins integer, rating_gain numeric)
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select
    id,
    row_number() over (order by rating desc) as rank,
    rating,
    games,
    wins,
    rating_gain
  from (
    select
      p.id,
      public.player_rating_as_of(p.id, p_as_of) as rating,
      coalesce(ms.games, 0)::int as games,
      coalesce(ms.wins, 0)::int as wins,
      coalesce(ms.rating_gain, 0) as rating_gain
    from public.players p
    left join (
      select player_id, count(*) as games, count(*) filter (where won) as wins, sum(rating_delta) as rating_gain
      from public.player_match_history
      where played_at >= p_season_start and played_at <= p_as_of
      group by player_id
    ) ms on ms.player_id = p.id
    where p.is_active
      and p.profile_visible
      and coalesce(ms.games, 0) >= 1
      and (
        select count(*)
        from public.matches m
        join public.match_participant_ratings mpr on mpr.match_id = m.id
        join public.player_ratings pr on pr.player_id = mpr.player_id
        where mpr.player_id = p.id
          and m.status = 'confirmed'
          and m.played_at <= p_as_of
          and (pr.reset_at is null or m.played_at > pr.reset_at)
      ) >= 12
  ) eligible
  where rating is not null
  order by rating desc;
$function$;
