// Shared by delete-match, edit-match, and recompute-ratings. Rebuilds
// every player's rating from the complete CONFIRMED match history,
// replayed in chronological order from scratch — as if every game were
// being confirmed fresh, one after another, right now.
//
// Added 2026-08-10 alongside the ability to delete an OLDER game (not
// just each player's most recent one). Deleting an old game breaks the
// normal one-step rollback, because every game after it in the chain was
// computed using ratings that included it — see the conversation this
// was built from. Replaying the whole history sidesteps that: instead of
// trying to undo one game's effect on a rating that's since moved many
// times, every game gets recomputed in order against whatever the
// history says the ratings were at that moment (with the deleted game
// simply absent).
//
// One important wrinkle: reset-player (admin "reset history" per player)
// force-resets a player's LIVE rating back to defaults without touching
// any historical match rows — the old games stay in the log, they just
// stop counting toward that player's own current rating from that point
// on. A naive full replay would ignore that and silently resurrect
// everything the admin reset away. To avoid that, each player's reset_at
// timestamp is treated as its own event in the replay timeline: when the
// replay reaches it, that player's working rating is forced back to
// fresh defaults right then, exactly like reset-player does live — while
// everyone they played before that point keeps the rating changes those
// real historical games actually produced, since that's genuinely what
// happened.
//
// ── 2026-08-10 atomicity pass ────────────────────────────────
// The math and replay logic below stay in TypeScript (already validated
// against live data), but the final write step now goes through a single
// Postgres function — apply_recompute_results — instead of several
// independent client calls. That function's whole body runs as one
// transaction, so a failure partway through can no longer leave
// player_ratings updated while match_participant_ratings is left empty
// (or any other partial mix) — it's all-or-nothing.

import { updateRating, type Glicko2Player } from "./glicko2.ts";

interface WorkingPlayer extends Glicko2Player {
  games_played: number;
  // games_played at the player's last "rating-only reset" (0 if none). Games
  // since then (games_played - base_games) drive the provisional rules (gain
  // cap, opponent-confidence damping); games_played itself keeps counting
  // everything, so badges/leaderboard eligibility are untouched.
  base_games: number;
}

// Matches created at/after this instant use per-player rating updates
// (2026-10-13 00:00 UTC, Ben's request) instead of one team-averaged swing.
const PER_PLAYER_UPDATE_FROM = Date.parse("2026-10-13T00:00:00Z");

// ── 1 Jan 2027 rules (Ben's request, agreed 2026-11-30) ─────────────────────
// Applies to matches created at/after NEW_RULES_FROM (and competition results
// recorded then), so no earlier rating moves. Must stay identical to
// confirm-match/index.ts.
//   1. A WINNER can never lose rating points (a win where they did worse than
//      predicted leaves them level; gains still come from the normal maths, so
//      doing better than predicted is rewarded more).
//   2. Games that belong to a competition (competition_matches.match_id): any
//      rating GAIN is multiplied by 1.5. Losses are not magnified.
//   3. When a competition is completed (competition_results rows), every player
//      on the 1st/2nd/3rd-placed teams gets +15/+10/+5 rating points, on top of
//      the multiplier. RD/volatility are untouched.
// The existing 25-point cap for provisional players still applies afterwards.
const NEW_RULES_FROM = Date.parse("2027-01-01T00:00:00Z");
const TOURNAMENT_GAIN_MULTIPLIER = 1.5;
const PLACEMENT_BONUS: Record<number, number> = { 1: 15, 2: 10, 3: 5 };

const DEFAULT_PLAYER: WorkingPlayer = { rating: 1500, rd: 350, volatility: 0.06, games_played: 0, base_games: 0 };
const provisionalGames = (p: WorkingPlayer) => p.games_played - p.base_games;

type MatchRow = {
  id: string;
  created_at: string;
  team_a_player_1_id: string;
  team_a_player_2_id: string;
  team_b_player_1_id: string;
  team_b_player_2_id: string;
  team_a_score: number;
  team_b_score: number;
};

type Event =
  | { type: "reset"; at: string; playerId: string }
  | { type: "ratingReset"; at: string; playerId: string }
  | { type: "bonus"; at: string; playerId: string; points: number }
  | { type: "match"; at: string; match: MatchRow };

// ids of matches played as part of a competition (paginated; see note below).
async function fetchTournamentMatchIds(
  // deno-lint-ignore no-explicit-any
  supabase: any
): Promise<{ ids: Set<string>; error: { message: string } | null }> {
  const ids = new Set<string>();
  const PAGE = 1000;
  // Competitions AND Quarterly Cups both count as "tournament" games.
  for (const table of ["competition_matches", "quarterly_cup_matches"]) {
    for (let page = 0; page < 200; page++) {
      const { data, error } = await supabase
        .from(table)
        .select("id, match_id")
        .not("match_id", "is", null)
        .order("id", { ascending: true })
        .range(page * PAGE, page * PAGE + PAGE - 1);
      if (error) return { ids, error };
      if (!data || data.length === 0) break;
      // deno-lint-ignore no-explicit-any
      for (const r of data as any[]) ids.add(r.match_id);
      if (data.length < PAGE) break;
    }
  }
  return { ids, error: null };
}

// Placement-bonus events for competitions completed on/after NEW_RULES_FROM.
async function fetchPlacementBonusEvents(
  // deno-lint-ignore no-explicit-any
  supabase: any
): Promise<{ events: Event[]; error: { message: string } | null }> {
  const events: Event[] = [];
  // Knockout competitions and Quarterly Cups store their top three in
  // parallel tables with parallel team tables.
  const sources = [
    { results: "competition_results", teams: "competition_teams" },
    { results: "quarterly_cup_results", teams: "quarterly_cup_teams" },
  ];
  for (const src of sources) {
    // Quarterly Cups carry an optional bonus_at (migration 0086): a Cup
    // completed before 1 Jan 2027 still earns the bonus, dated 1 Jan 2027.
    const isCup = src.results === "quarterly_cup_results";
    const { data: rawResults, error } = await supabase
      .from(src.results)
      .select(isCup ? "team_id, placement, created_at, bonus_at" : "team_id, placement, created_at")
      .in("placement", [1, 2, 3]);
    if (error) return { events: [], error };
    // Effective bonus time; ignore anything before the rules start, and anything
    // dated in the future (so a recompute before 1 Jan changes nothing).
    // deno-lint-ignore no-explicit-any
    const results = (rawResults ?? []).map((r: any) => ({ ...r, at: r.bonus_at ?? r.created_at })).filter((r: any) => {
      const t = new Date(r.at).getTime();
      return t >= NEW_RULES_FROM && t <= Date.now();
    });
    if (results.length === 0) continue;
    // deno-lint-ignore no-explicit-any
    const teamIds = [...new Set((results as any[]).map((r) => r.team_id))];
    const { data: teams, error: teamsError } = await supabase
      .from(src.teams)
      .select("id, player1_id, player2_id")
      .in("id", teamIds);
    if (teamsError) return { events: [], error: teamsError };
    // deno-lint-ignore no-explicit-any
    const teamById = new Map((teams ?? []).map((t: any) => [t.id, t]));
    // deno-lint-ignore no-explicit-any
    for (const r of results as any[]) {
      // deno-lint-ignore no-explicit-any
      const t = teamById.get(r.team_id) as any;
      const points = PLACEMENT_BONUS[r.placement];
      if (!t || !points) continue;
      for (const pid of [t.player1_id, t.player2_id]) {
        if (pid) events.push({ type: "bonus", at: r.at, playerId: pid, points });
      }
    }
  }
  return { events, error: null };
}

// Reads EVERY confirmed match, page by page. A single select is silently capped
// at 1000 rows by the API (2026-11-27 bug: the club passed 1000 confirmed
// games on 14 Nov, so every recompute/edit/delete since then dropped the
// newest games from the replay and left them unrated). Ordered by created_at
// then id so pages never overlap or skip (no created_at ties exist today, so
// the replay order is unchanged).
async function fetchAllConfirmedMatches(
  // deno-lint-ignore no-explicit-any
  supabase: any
  // deno-lint-ignore no-explicit-any
): Promise<{ data: any[] | null; error: { message: string } | null }> {
  // deno-lint-ignore no-explicit-any
  const all: any[] = [];
  const PAGE = 1000;
  for (let page = 0; page < 200; page++) {
    const { data, error } = await supabase
      .from("matches")
      .select(
        "id, created_at, team_a_player_1_id, team_a_player_2_id, team_b_player_1_id, team_b_player_2_id, team_a_score, team_b_score"
      )
      .eq("status", "confirmed")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (error) return { data: null, error };
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < PAGE) break;
  }
  return { data: all, error: null };
}

export async function recomputeAllRatings(
  // deno-lint-ignore no-explicit-any
  supabase: any
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [
    { data: players, error: playersError },
    { data: ratingsRows, error: ratingsError },
    { data: matches, error: matchesError },
    { ids: tournamentMatchIds, error: tournamentError },
    { events: bonusEvents, error: bonusError },
  ] = await Promise.all([
    supabase.from("players").select("id"),
    supabase.from("player_ratings").select("player_id, reset_at, rating_reset_at"),
    fetchAllConfirmedMatches(supabase),
    fetchTournamentMatchIds(supabase),
    fetchPlacementBonusEvents(supabase),
  ]);

  if (playersError || !players) return { ok: false, error: playersError?.message ?? "couldn't load players" };
  if (ratingsError || !ratingsRows) return { ok: false, error: ratingsError?.message ?? "couldn't load ratings" };
  if (matchesError || !matches) return { ok: false, error: matchesError?.message ?? "couldn't load match history" };
  if (tournamentError) return { ok: false, error: tournamentError.message };
  if (bonusError) return { ok: false, error: bonusError.message };

  const events: Event[] = [
    // deno-lint-ignore no-explicit-any
    ...ratingsRows.filter((r: any) => r.reset_at).map((r: any) => ({ type: "reset" as const, at: r.reset_at, playerId: r.player_id })),
    // deno-lint-ignore no-explicit-any
    ...ratingsRows.filter((r: any) => r.rating_reset_at).map((r: any) => ({ type: "ratingReset" as const, at: r.rating_reset_at, playerId: r.player_id })),
    ...(matches as MatchRow[]).map((m) => ({ type: "match" as const, at: m.created_at, match: m })),
    ...bonusEvents,
  ];
  events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  const working = new Map<string, WorkingPlayer>(
    // deno-lint-ignore no-explicit-any
    players.map((p: any) => [p.id as string, { ...DEFAULT_PLAYER }])
  );
  const get = (id: string) => working.get(id) ?? { ...DEFAULT_PLAYER };

  // deno-lint-ignore no-explicit-any
  const participantRows: any[] = [];
  const matchUpdates: {
    id: string;
    teamA: Glicko2Player;
    teamB: Glicko2Player;
    newTeamA: Glicko2Player;
    newTeamB: Glicko2Player;
  }[] = [];

  for (const event of events) {
    if (event.type === "reset") {
      working.set(event.playerId, { ...DEFAULT_PLAYER });
      continue;
    }
    if (event.type === "ratingReset") {
      // Rating-only reset: fresh rating/RD/volatility, but games_played (and
      // all match history) is kept; provisional rules restart from here.
      const cur = get(event.playerId);
      working.set(event.playerId, { ...DEFAULT_PLAYER, games_played: cur.games_played, base_games: cur.games_played });
      continue;
    }
    if (event.type === "bonus") {
      // Competition placement bonus: rating points only (see NEW_RULES_FROM).
      const cur = get(event.playerId);
      working.set(event.playerId, { ...cur, rating: cur.rating + event.points });
      continue;
    }

    const m = event.match;
    const newRules = new Date(m.created_at).getTime() >= NEW_RULES_FROM;
    const isTournament = tournamentMatchIds.has(m.id);
    const rA1 = get(m.team_a_player_1_id);
    const rA2 = get(m.team_a_player_2_id);
    const rB1 = get(m.team_b_player_1_id);
    const rB2 = get(m.team_b_player_2_id);

    // Team split + margin-of-victory scoring: identical to confirm-match.
    const teamA: Glicko2Player = {
      rating: (rA1.rating + rA2.rating) / 2,
      rd: (rA1.rd + rA2.rd) / 2,
      volatility: (rA1.volatility + rA2.volatility) / 2,
    };
    const teamB: Glicko2Player = {
      rating: (rB1.rating + rB2.rating) / 2,
      rd: (rB1.rd + rB2.rd) / 2,
      volatility: (rB1.volatility + rB2.volatility) / 2,
    };

    const totalScore = m.team_a_score + m.team_b_score;
    const actualA = totalScore > 0 ? m.team_a_score / totalScore : 0.5;
    const actualB = 1 - actualA;

    // Confidence-damping fix (2026-09-10, Ben's request): a team's own
    // rating swing is damped when the OPPOSING team contains a still-
    // provisional player, using the weaker (fewer games played BEFORE this
    // match) of the two opponents — same "weakest link" convention as the
    // Bracket Buster badge's opponent_min_game_number. 12 games = full
    // confidence, matching MENTOR_PROVISIONAL_GAMES elsewhere. This only
    // damps each team's OWN delta — the opposing (provisional) team's own
    // updateRating() call always uses confidence 1, so new players still
    // converge to their true rating at normal speed. Identical logic to
    // confirm-match/index.ts, applied here during full-history replay too.
    const confidenceForTeamA = Math.min(1, Math.max(0, Math.min(provisionalGames(rB1), provisionalGames(rB2))) / 12);
    const confidenceForTeamB = Math.min(1, Math.max(0, Math.min(provisionalGames(rA1), provisionalGames(rA2))) / 12);

    const newTeamA = updateRating(teamA, teamB, actualA, confidenceForTeamA);
    const newTeamB = updateRating(teamB, teamA, actualB, confidenceForTeamB);

    const deltaA = newTeamA.rating - teamA.rating;
    const deltaB = newTeamB.rating - teamB.rating;

    // Per-player updates from PER_PLAYER_UPDATE_FROM onward (2026-10-13,
    // Ben's request) — see the same comment in confirm-match/index.ts.
    // Games before that date keep the original team-averaged behaviour, so
    // no historical rating moves. Must stay identical to confirm-match.
    const perPlayer = new Date(m.created_at).getTime() >= PER_PLAYER_UPDATE_FROM;
    const individual = (p: WorkingPlayer, team: Glicko2Player, opp: Glicko2Player, actual: number, confidence: number) => {
      if (!perPlayer) {
        const t = team === teamA ? { d: deltaA, n: newTeamA } : { d: deltaB, n: newTeamB };
        return { delta: t.d, rd: t.n.rd, volatility: t.n.volatility };
      }
      const res = updateRating({ rating: team.rating, rd: p.rd, volatility: p.volatility }, opp, actual, confidence);
      const raw = res.rating - team.rating;
      const teamDelta = team === teamA ? deltaA : deltaB;
      // Capped at the old team-averaged swing (see confirm-match).
      let capped = Math.sign(raw) === Math.sign(teamDelta) ? Math.sign(raw) * Math.min(Math.abs(raw), Math.abs(teamDelta)) : raw;
      // 1 Jan 2027 rules: winners never lose points; competition gains x1.5.
      if (newRules) {
        const won = team === teamA ? m.team_a_score > m.team_b_score : m.team_b_score > m.team_a_score;
        if (won && capped < 0) capped = 0;
        if (isTournament && capped > 0) capped *= TOURNAMENT_GAIN_MULTIPLIER;
      }
      // 2026-10-19 (Ben's request): a player with fewer than 12 games can't
      // GAIN more than 25 points from one game. Losses unaffected. Must stay
      // identical to confirm-match/index.ts.
      if (provisionalGames(p) < 12 && capped > 25) capped = 25;
      return { delta: capped, rd: res.rd, volatility: res.volatility };
    };
    const uA1 = individual(rA1, teamA, teamB, actualA, confidenceForTeamA);
    const uA2 = individual(rA2, teamA, teamB, actualA, confidenceForTeamA);
    const uB1 = individual(rB1, teamB, teamA, actualB, confidenceForTeamB);
    const uB2 = individual(rB2, teamB, teamA, actualB, confidenceForTeamB);

    working.set(m.team_a_player_1_id, { rating: rA1.rating + uA1.delta, rd: uA1.rd, volatility: uA1.volatility, games_played: rA1.games_played + 1, base_games: rA1.base_games });
    working.set(m.team_a_player_2_id, { rating: rA2.rating + uA2.delta, rd: uA2.rd, volatility: uA2.volatility, games_played: rA2.games_played + 1, base_games: rA2.base_games });
    working.set(m.team_b_player_1_id, { rating: rB1.rating + uB1.delta, rd: uB1.rd, volatility: uB1.volatility, games_played: rB1.games_played + 1, base_games: rB1.base_games });
    working.set(m.team_b_player_2_id, { rating: rB2.rating + uB2.delta, rd: uB2.rd, volatility: uB2.volatility, games_played: rB2.games_played + 1, base_games: rB2.base_games });

    participantRows.push(
      { match_id: m.id, player_id: m.team_a_player_1_id, team: "a", pre_rating: rA1.rating, pre_rd: rA1.rd, post_rating: rA1.rating + uA1.delta, post_rd: uA1.rd },
      { match_id: m.id, player_id: m.team_a_player_2_id, team: "a", pre_rating: rA2.rating, pre_rd: rA2.rd, post_rating: rA2.rating + uA2.delta, post_rd: uA2.rd },
      { match_id: m.id, player_id: m.team_b_player_1_id, team: "b", pre_rating: rB1.rating, pre_rd: rB1.rd, post_rating: rB1.rating + uB1.delta, post_rd: uB1.rd },
      { match_id: m.id, player_id: m.team_b_player_2_id, team: "b", pre_rating: rB2.rating, pre_rd: rB2.rd, post_rating: rB2.rating + uB2.delta, post_rd: uB2.rd }
    );

    matchUpdates.push({ id: m.id, teamA, teamB, newTeamA, newTeamB });
  }

  const finalRatingRows = Array.from(working.entries()).map(([player_id, p]) => ({
    player_id,
    rating: p.rating,
    rd: p.rd,
    volatility: p.volatility,
    games_played: p.games_played,
    rating_reset_games: p.base_games,
  }));

  const matchUpdateRows = matchUpdates.map((u) => ({
    id: u.id,
    team_a_pre_rating: u.teamA.rating,
    team_a_pre_rd: u.teamA.rd,
    team_b_pre_rating: u.teamB.rating,
    team_b_pre_rd: u.teamB.rd,
    team_a_post_rating: u.newTeamA.rating,
    team_a_post_rd: u.newTeamA.rd,
    team_b_post_rating: u.newTeamB.rating,
    team_b_post_rd: u.newTeamB.rd,
  }));

  // Everything below happens inside ONE Postgres function call — see the
  // apply_recompute_results migration. Either the whole thing lands, or
  // none of it does; there's no partial-write state to worry about.
  const { error: rpcError } = await supabase.rpc("apply_recompute_results", {
    rating_rows: finalRatingRows,
    participant_rows: participantRows,
    match_update_rows: matchUpdateRows,
  });

  if (rpcError) return { ok: false, error: rpcError.message };

  return { ok: true };
}
