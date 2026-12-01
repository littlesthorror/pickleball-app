import { useEffect, useMemo, useRef, useState } from "react";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Tooltip,
  Filler,
} from "chart.js";
import { Line } from "react-chartjs-2";
import { supabase } from "../supabaseClient";
import Avatar from "../components/Avatar";
import ShareCard from "../components/ShareCard";
import MatchPredictor from "../components/MatchPredictor";
import SeasonWrappedCard from "../components/SeasonWrappedCard";
import { computeBadges, computeCompletionistBadge, dedupeBadges, getFrameTier } from "../lib/badges";
import type { MonthlyFinish, CompetitionPlacement, SeasonTop10Finish, FrameTier, QuarterlyCupEntry } from "../lib/badges";
import { fireConfetti, fireBalloons } from "../lib/confetti";
import { useToast } from "../components/Toast";
import { computeSeasonWrappedStats } from "../lib/seasonWrapped";
import type { SeasonWrappedStats } from "../lib/seasonWrappedImage";
import { isBirthdayToday } from "../lib/birthday";
import { getTier, getNextTier } from "../lib/tiers";
import { getCurrentSeason, getTrackedSeasons, getSeasonEndInfo } from "../lib/seasons";
import NextEventHero from "../components/NextEventHero";
import { getEventForecast } from "../lib/weather";
import type { EventForecast } from "../lib/weather";
import type { Season } from "../lib/seasons";
import type { EventRow, LegacyBadgeRow, PlayerMatchHistoryRow, PlayerStatus } from "../types";
import PageLoading from "../components/PageLoading";
import { ShowMoreLess } from "../components/ShowMoreLess";
import { useBodyScrollLock } from "../lib/useBodyScrollLock";

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Tooltip, Filler);

const NAVY = "#0f2547";
const ORANGE_BAND = "rgba(255, 122, 26, 0.14)";
// Dark-mode equivalents (2026-09-01, Ben: "the bar chart in dark mode
// isn't very visible") — the light-mode colors above were hardcoded into
// the chart's canvas draw calls, which don't pick up index.css's
// [data-theme="dark"] variable overrides the way regular DOM elements do.
// NAVY (near-black) was nearly invisible against the dark theme's own
// near-black background, and the same low-opacity orange band read as a
// muddy smear instead of a clean wash. Picked to match the dark theme's
// existing palette: the rating line uses --text's dark value so it pops
// against the dark background, the band opacity is bumped up so it still
// reads clearly, and grid/ticks reuse dark --border/--text-muted.
const NAVY_DARK = "#e7ecf5";
const ORANGE_BAND_DARK = "rgba(255, 122, 26, 0.28)";
const GRID_LIGHT = "#eef1f6";
const GRID_DARK = "#262f3d";
const TICKS_LIGHT = "#667085";
const TICKS_DARK = "#8b96a5";
const BADGE_PAGE_SIZE = 6;
const RECENT_MATCHES_PAGE_SIZE = 5;
const HEAD_TO_HEAD_PAGE_SIZE = 5;

// Tracks the app's dark/light theme (see App.tsx — a data-theme attribute
// on <html>, driven by the signed-in viewer's own saved preference) so the
// canvas-drawn chart below can pick matching colors. Regular DOM elements
// pick this up automatically via CSS variables; Chart.js can't, since it
// draws to a canvas rather than styled HTML, so this mirrors the attribute
// into React state via a MutationObserver.
function useIsDarkTheme(): boolean {
  const [isDark, setIsDark] = useState(
    () => document.documentElement.getAttribute("data-theme") === "dark"
  );
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.getAttribute("data-theme") === "dark");
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return isDark;
}

type XAxisMode = "games" | "date";

interface SeasonHistoryEntry {
  season: Season;
  rank: number;
  rating: number;
  games: number;
  wins: number;
  ratingGain: number;
}

interface ViewerMatchRow {
  team_a_player_1_id: string;
  team_a_player_2_id: string;
  team_b_player_1_id: string;
  team_b_player_2_id: string;
  team_a_score: number;
  team_b_score: number;
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Small "weather today" widget (2026-08-29, Ben's request) — same
// Open-Meteo/venue-forecast plumbing as the Events page's per-event
// WeatherPill (lib/weather.ts), just always for today rather than tied to
// a specific event's own weather_enabled toggle. Renders nothing while
// loading or if a forecast genuinely isn't available, so it never leaves a
// half-finished-looking gap on the dashboard.
function TodayWeatherCard() {
  const [forecast, setForecast] = useState<EventForecast | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    const todayStr = new Date().toISOString().slice(0, 10);
    getEventForecast(todayStr, null).then((f) => {
      if (!cancelled) setForecast(f);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!forecast) return null;

  return (
    <div className="card">
      <p className="stat-meta" style={{ marginTop: 0, marginBottom: 4, color: "var(--sky-600)", fontWeight: 700 }}>
        Weather today
      </p>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: "1.6rem", fontWeight: 800 }}>
          {forecast.emoji} {forecast.tempC}°C
        </span>
        <span className="stat-meta" style={{ margin: 0 }}>
          {forecast.description}
          {forecast.precipitationChance != null && forecast.precipitationChance >= 30
            ? ` · ${forecast.precipitationChance}% chance of rain`
            : ""}
        </span>
      </div>
    </div>
  );
}

export default function Dashboard({
  playerId,
  isOwnProfile = false,
  viewerId,
  onViewEvents,
  hidePrivateEvents = false,
}: {
  // True while an admin is previewing the app "as a player".
  hidePrivateEvents?: boolean;
  playerId: string;
  // The full opponent-by-opponent head-to-head breakdown and the "share my
  // card" action are only shown on your own dashboard — not when viewing a
  // clubmate's, via the leaderboard click-through. Keeps that full
  // breakdown purely self-reflective rather than something people can
  // browse to see how a clubmate stacks up against everyone else, per
  // Ben's "no unnecessary gloating or unfairness" note (2026-08-04).
  isOwnProfile?: boolean;
  // The signed-in user's own player id — only needed (and only used) when
  // viewing someone else's dashboard, to show "your own record against
  // this specific person" (added 2026-08-14). Unlike the full breakdown
  // above, this is about the viewer's own relationship with this one
  // player, not exposing the viewed player's data, so it's fine to show
  // on a clubmate's profile.
  viewerId?: string;
  // Lets the "next event" block jump to the Events tab — only wired up on
  // your own dashboard, same as above.
  // Optionally takes an event id so the Events tab can open that event's
  // details popup directly (2026-11-26).
  onViewEvents?: (eventId?: string) => void;
}) {
  const isDarkTheme = useIsDarkTheme();
  const toast = useToast();
  const [player, setPlayer] = useState<PlayerStatus | null>(null);
  const [history, setHistory] = useState<PlayerMatchHistoryRow[]>([]);
  const [monthlyFinishes, setMonthlyFinishes] = useState<MonthlyFinish[]>([]);
  // Competition placements (1st/2nd) this player's team earned — feeds the
  // Competition winner/runner-up badges. Added 2026-08-27.
  const [competitionPlacements, setCompetitionPlacements] = useState<CompetitionPlacement[]>([]);
  const [quarterlyCupEntries, setQuarterlyCupEntries] = useState<QuarterlyCupEntry[]>([]);
  // Admin-granted legacy badges (2026-08-28) — see legacy_badges migration.
  // Merged alongside the computed badges below, not part of computeBadges()
  // itself, since these are the one manually-entered exception rather than
  // derived from match/competition data.
  const [legacyBadges, setLegacyBadges] = useState<LegacyBadgeRow[]>([]);
  const [nextEvent, setNextEvent] = useState<EventRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [xAxis, setXAxis] = useState<XAxisMode>("games");
  const [showShareCard, setShowShareCard] = useState(false);
  // Season Wrapped (2026-08-28) — which past season's recap card is
  // currently open, if any. Only ever set on your own dashboard (see the
  // "Wrapped" link next to each season-history row below).
  const [wrappedSeasonKey, setWrappedSeasonKey] = useState<string | null>(null);
  // The badge grid's tooltip previously relied on the native `title`
  // attribute, which only shows on desktop hover — silent on a phone,
  // which is how most people actually use this. Tapping a badge now
  // toggles it "selected" and shows its description below the grid
  // instead, which works identically for a tap or a click. Added
  // 2026-08-11 at Ben's request.
  const [selectedBadgeId, setSelectedBadgeId] = useState<string | null>(null);
  useBodyScrollLock(selectedBadgeId !== null);
  // Keeps the badges card from growing unbounded as someone racks up more
  // and more of them — shows the first 6 (most recently earned first) with
  // a "Show more" toggle beneath. Added 2026-08-13 at Ben's request.
  const [showAllBadges, setShowAllBadges] = useState(false);
  // Same "show more" pattern for Recent matches and Head-to-head, both of
  // which used to hard-cut at 5 with no way to see more. Added 2026-09-02
  // at Ben's request.
  const [visibleRecentCount, setVisibleRecentCount] = useState(RECENT_MATCHES_PAGE_SIZE);
  const [visibleH2HCount, setVisibleH2HCount] = useState(HEAD_TO_HEAD_PAGE_SIZE);
  // Raw match rows involving the viewer — only fetched when looking at a
  // clubmate's dashboard, to compute "your record vs this specific
  // player" below. Uses the `matches` table directly (not
  // player_match_history) because it needs real player ids on both teams
  // to match this one specific person regardless of who their partner was
  // in any given game — player_match_history only has opponent names.
  const [viewerMatches, setViewerMatches] = useState<ViewerMatchRow[]>([]);
  // Seasons — one row per tracked season this player was already
  // established (12+ games) for, fetched via the same live
  // get_season_standings() function the Leaderboard's season card uses.
  // Shown on any profile (own or a clubmate's), same as Personal Best /
  // Best Partner — it's about this player's own trajectory, not a
  // comparison against anyone specific.
  const trackedSeasons = useMemo(() => getTrackedSeasons(), []);
  const currentSeason = useMemo(() => getCurrentSeason(), []);
  // "Ends [date] · N days left" shown on the current season widget below
  // (2026-09-02, Ben's request).
  const seasonEndInfo = useMemo(() => getSeasonEndInfo(currentSeason), [currentSeason]);
  const [seasonEntries, setSeasonEntries] = useState<SeasonHistoryEntry[]>([]);
  const [seasonLoading, setSeasonLoading] = useState(trackedSeasons.length > 0);
  // Live overall leaderboard position — only fetched on your own profile
  // (same "own profile only" scoping as the share button itself), since
  // it's just for the share card below. Mirrors the Leaderboard page's own
  // ranking rule: sorted by current rating, provisional players excluded
  // (they're not ranked there either), so null here means either not
  // fetched yet or genuinely not-yet-ranked.
  const [leaderboardPosition, setLeaderboardPosition] = useState<{ rank: number; totalRanked: number } | null>(
    null
  );

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const [{ data: playerRow, error: playerErr }, { data: historyRows, error: historyErr }] =
        await Promise.all([
          supabase.from("player_status").select("*").eq("id", playerId).single(),
          supabase
            .from("player_match_history")
            .select("*")
            .eq("player_id", playerId)
            .order("game_number", { ascending: true }),
        ]);
      if (cancelled) return;
      if (playerErr) setError(playerErr.message);
      else setPlayer(playerRow as PlayerStatus);
      if (historyErr) setError(historyErr.message);
      else setHistory((historyRows ?? []) as PlayerMatchHistoryRow[]);
      setLoading(false);
    }
    load();

    supabase
      .from("monthly_leaderboard_snapshots")
      .select("year_month, rank")
      .eq("player_id", playerId)
      .then(({ data, error }) => {
        if (cancelled || error) return;
        setMonthlyFinishes(
          (data ?? []).map((r) => ({ yearMonth: r.year_month as string, rank: r.rank as number }))
        );
      });

    supabase
      .from("legacy_badges")
      .select("*")
      .eq("player_id", playerId)
      .then(({ data, error }) => {
        if (cancelled || error) return;
        setLegacyBadges((data ?? []) as LegacyBadgeRow[]);
      });

    // Competition winner/runner-up badges — find every team this player
    // was on, then any 1st/2nd place result for those teams. Two steps
    // (rather than one join) since competition_teams doesn't have a
    // single "player_id" column to filter on directly — a player could be
    // either player1 or player2 on a team.
    supabase
      .from("competition_teams")
      .select("id")
      .or(`player1_id.eq.${playerId},player2_id.eq.${playerId}`)
      .then(({ data: teamRows, error: teamsError }) => {
        if (cancelled || teamsError || !teamRows || teamRows.length === 0) return;
        const teamIds = teamRows.map((t) => t.id as string);
        supabase
          .from("competition_results")
          .select("placement, created_at, competitions(name)")
          .in("team_id", teamIds)
          .in("placement", [1, 2])
          .then(({ data: resultRows, error: resultsError }) => {
            if (cancelled || resultsError || !resultRows) return;
            setCompetitionPlacements(
              resultRows
                .filter((r) => r.competitions)
                .map((r) => ({
                  placement: r.placement as 1 | 2,
                  competitionName: (r.competitions as unknown as { name: string }).name,
                  achievedAt: r.created_at as string,
                }))
            );
          });
      });

    // Quarterly Cup badges — every Cup team this player is on, plus any
    // podium result for those teams.
    supabase
      .from("quarterly_cup_teams")
      // "!quarterly_cup_teams_cup_id_fkey" names the exact relationship —
      // without it PostgREST returns HTTP 300 (ambiguous: teams↔cups can also
      // be reached through quarterly_cup_results/matches).
      .select("id, created_at, quarterly_cups!quarterly_cup_teams_cup_id_fkey(name, end_date)")
      .or(`player1_id.eq.${playerId},player2_id.eq.${playerId}`)
      .then(({ data: cupTeams, error: cupTeamsError }) => {
        if (cancelled || cupTeamsError || !cupTeams) return;
        const teamIds = cupTeams.map((t) => t.id as string);
        // Badge date = when the result was recorded (podium) or the Cup's end
        // date (took part, capped at now) so new badges sort to the top of the
        // grid rather than being dated back to when the team was created.
        const toEntries = (
          placementByTeam: Map<string, { placement: 1 | 2 | 3; at: string }>,
          playedTeamIds: Set<string>
        ) =>
          cupTeams
            .filter((t) => t.quarterly_cups && playedTeamIds.has(t.id as string))
            .map((t) => {
              const cup = t.quarterly_cups as unknown as { name: string; end_date: string | null };
              const result = placementByTeam.get(t.id as string);
              const endIso = cup.end_date ? new Date(cup.end_date).toISOString() : null;
              const nowIso = new Date().toISOString();
              return {
                cupName: cup.name,
                placement: result?.placement ?? null,
                achievedAt: result?.at ?? (endIso && endIso < nowIso ? endIso : (t.created_at as string)),
              };
            });
        if (teamIds.length === 0) return;
        // Only Cups where this player's team actually played a game count
        // (entering without playing earns nothing).
        Promise.all([
          supabase
            .from("quarterly_cup_results")
            .select("team_id, placement, created_at")
            .in("team_id", teamIds)
            .in("placement", [1, 2, 3]),
          supabase
            .from("quarterly_cup_matches")
            .select("team_a_id, team_b_id")
            .not("match_id", "is", null)
            .or(`team_a_id.in.(${teamIds.join(",")}),team_b_id.in.(${teamIds.join(",")})`),
        ]).then(([{ data: results }, { data: played }]) => {
          if (cancelled) return;
          const map = new Map<string, { placement: 1 | 2 | 3; at: string }>();
          for (const r of results ?? [])
            map.set(r.team_id as string, { placement: r.placement as 1 | 2 | 3, at: r.created_at as string });
          const playedTeamIds = new Set<string>();
          for (const m of played ?? []) {
            playedTeamIds.add(m.team_a_id as string);
            playedTeamIds.add(m.team_b_id as string);
          }
          setQuarterlyCupEntries(toEntries(map, playedTeamIds));
        });
      });

    return () => {
      cancelled = true;
    };
  }, [playerId]);

  useEffect(() => {
    if (isOwnProfile || !viewerId) {
      setViewerMatches([]);
      return;
    }
    supabase
      .from("matches")
      .select("team_a_player_1_id, team_a_player_2_id, team_b_player_1_id, team_b_player_2_id, team_a_score, team_b_score")
      .eq("status", "confirmed")
      .or(
        `team_a_player_1_id.eq.${viewerId},team_a_player_2_id.eq.${viewerId},team_b_player_1_id.eq.${viewerId},team_b_player_2_id.eq.${viewerId}`
      )
      .then(({ data, error }) => {
        if (!error) setViewerMatches((data ?? []) as ViewerMatchRow[]);
      });
  }, [isOwnProfile, viewerId]);

  useEffect(() => {
    if (trackedSeasons.length === 0) {
      setSeasonEntries([]);
      return;
    }
    let cancelled = false;
    setSeasonLoading(true);
    Promise.all(
      trackedSeasons.map((season) => {
        const isCurrent = season.key === currentSeason.key;
        const asOf = isCurrent ? new Date() : new Date(season.nextStart.getTime() - 1000);
        return supabase
          .rpc("get_season_standings", { p_season_start: season.start.toISOString(), p_as_of: asOf.toISOString() })
          .then(({ data, error }) => {
            if (error || !data) return null;
            const row = (
              data as { player_id: string; rank: number; rating: number; games: number; wins: number; rating_gain: number }[]
            ).find((r) => r.player_id === playerId);
            if (!row) return null;
            const entry: SeasonHistoryEntry = {
              season,
              rank: row.rank,
              rating: row.rating,
              games: row.games,
              wins: row.wins,
              ratingGain: row.rating_gain,
            };
            return entry;
          });
      })
    ).then((results) => {
      if (cancelled) return;
      setSeasonEntries(results.filter((r): r is SeasonHistoryEntry => !!r));
      setSeasonLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [trackedSeasons, currentSeason, playerId]);

  useEffect(() => {
    if (!isOwnProfile) return;
    const todayStr = new Date().toISOString().slice(0, 10);
    let nextEventQuery = supabase.from("events").select("*").gte("event_date", todayStr);
    // "View as player" preview hides private events from the Home card too.
    if (hidePrivateEvents) nextEventQuery = nextEventQuery.eq("is_private", false);
    nextEventQuery
      .order("event_date", { ascending: true })
      // Tiebreak by time-of-day when two events land on the same date
      // (2026-09-15, fixing a real case: Tickleball at 14:00 vs. Chinese
      // Dinner Social at 19:45, both on the 19th) — without this, rows
      // sharing a date came back in an arbitrary order, so the "next"
      // event could be the later one of the two. Mirrors Events.tsx's own
      // load(), including its "all-day (no time) sorts first" convention.
      .order("event_time", { ascending: true, nullsFirst: true })
      .limit(1)
      .then(({ data }) => setNextEvent(((data ?? [])[0] as EventRow) ?? null));
  }, [isOwnProfile, hidePrivateEvents]);

  useEffect(() => {
    if (!isOwnProfile) return;
    supabase
      .from("player_status")
      .select("id, rating, is_provisional")
      .eq("is_active", true)
      .then(({ data, error }) => {
        if (error || !data) return;
        const ranked = (data as { id: string; rating: number; is_provisional: boolean }[])
          .filter((p) => !p.is_provisional)
          .sort((a, b) => b.rating - a.rating);
        const idx = ranked.findIndex((p) => p.id === playerId);
        setLeaderboardPosition(idx === -1 ? null : { rank: idx + 1, totalRanked: ranked.length });
      });
  }, [isOwnProfile, playerId]);

  const chartData = useMemo(() => {
    if (!player) return null;

    // Synthetic "game 0" point so the chart starts at the fresh-join rating
    // rather than jumping straight into the first match.
    const points = [
      { label: xAxis === "games" ? "Start" : formatDate(player.date_joined), rating: 1500, rd: 350 },
      ...history.map((h) => ({
        label: xAxis === "games" ? String(h.game_number) : formatDate(h.played_at),
        rating: h.post_rating,
        rd: h.post_rd,
      })),
    ];

    const labels = points.map((p) => p.label);
    const upper = points.map((p) => Math.round(p.rating + p.rd));
    const lower = points.map((p) => Math.round(p.rating - p.rd));
    const rating = points.map((p) => Math.round(p.rating));

    const lineColor = isDarkTheme ? NAVY_DARK : NAVY;
    const bandColor = isDarkTheme ? ORANGE_BAND_DARK : ORANGE_BAND;

    return {
      labels,
      datasets: [
        {
          label: "RD lower",
          data: lower,
          borderWidth: 0,
          pointRadius: 0,
          fill: false,
        },
        {
          label: "RD upper",
          data: upper,
          borderWidth: 0,
          pointRadius: 0,
          backgroundColor: bandColor,
          fill: "-1" as const,
        },
        {
          label: "Rating",
          data: rating,
          borderColor: lineColor,
          backgroundColor: lineColor,
          pointRadius: history.length > 40 ? 0 : 3,
          borderWidth: 2.5,
          tension: 0.25,
          fill: false,
        },
      ],
    };
  }, [player, history, xAxis, isDarkTheme]);

  // Explicit y-axis bounds (2026-09-15, Ben's request) — left to Chart.js's
  // own auto-scaling, the axis stretched to fit the RD confidence band on
  // EVERY point, including the very first ones where RD starts at 350 (so
  // "game 0" alone spans 1150-1850). That's the correct band to draw, but
  // it flattened the actual rating line's visible detail across the rest of
  // the chart. Rescoped to only what should drive the range: every actual
  // rating value reached, plus the error margin of just the most recent
  // game (the only band value a player actually cares about "now") — early
  // wide bands still draw, they just draw outside the visible range.
  const yBounds = useMemo(() => {
    if (!player || history.length === 0) return null;
    const ratings = [1500, ...history.map((h) => h.post_rating)];
    const last = history[history.length - 1];
    const values = [...ratings, last.post_rating - last.post_rd, last.post_rating + last.post_rd];
    const min = Math.min(...values);
    const max = Math.max(...values);
    const pad = Math.max(8, (max - min) * 0.08);
    return { min: Math.floor(min - pad), max: Math.ceil(max + pad) };
  }, [player, history]);

  // Seasonal Top 10 badges — derived from seasonEntries (already fetched
  // live above for the Seasons history card), filtered to seasons that
  // have actually finished (excludes the current in-progress one, whose
  // rank can still change) and to Top 10 finishes only. Added 2026-08-28.
  const seasonTop10Finishes = useMemo<SeasonTop10Finish[]>(
    () =>
      seasonEntries
        .filter((e) => e.season.key !== currentSeason.key && e.rank <= 10)
        .map((e) => ({
          seasonName: e.season.name,
          label: e.season.label,
          achievedAt: e.season.nextStart.toISOString(),
        })),
    [seasonEntries, currentSeason]
  );

  const badges = useMemo(() => {
    const computed = computeBadges(
      history,
      player?.games_played ?? 0,
      player?.date_joined ?? "",
      monthlyFinishes,
      competitionPlacements,
      seasonTop10Finishes,
      quarterlyCupEntries
    );
    // Admin-granted legacy badges (2026-08-28) merged in alongside the
    // computed set — see legacy_badges migration for why these exist.
    const legacy = legacyBadges.map((b) => ({
      id: `legacy-${b.id}`,
      emoji: b.emoji,
      label: b.label,
      description: b.description,
      achievedAt: b.achieved_at,
    }));
    // Deduped by label (2026-09-07) — a legacy grandfather grant and a
    // live computeBadges() check can both independently award the same
    // badge (e.g. Rollercoaster), which showed up as a visible duplicate.
    // Trophy badges (competition/cup placements) are exempt — see
    // dedupeBadges' own comment. Most recently earned first — badges with
    // no known date (shouldn't happen in practice) sort to the end rather
    // than the top.
    const deduped = dedupeBadges([...computed, ...legacy]);
    // Completionist (2026-09-07, 50-badge threshold) has to be computed
    // AFTER dedup, on the final merged set, since it needs to see legacy
    // grants too and must not double-count a badge that was deduped away —
    // see computeCompletionistBadge's own comment for why it lives outside
    // computeBadges() entirely.
    const completionist = computeCompletionistBadge(deduped);
    const withCompletionist = completionist ? [...deduped, completionist] : deduped;
    return withCompletionist.sort((a, b) => {
      if (!a.achievedAt && !b.achievedAt) return 0;
      if (!a.achievedAt) return 1;
      if (!b.achievedAt) return -1;
      return new Date(b.achievedAt).getTime() - new Date(a.achievedAt).getTime();
    });
  }, [history, player, monthlyFinishes, competitionPlacements, seasonTop10Finishes, legacyBadges, quarterlyCupEntries]);

  // Cosmetic avatar frame — purely decorative, visible to anyone viewing
  // this profile (not a self-facing preference like hide_own_rating).
  const frameTier = useMemo(() => getFrameTier(badges.length), [badges]);

  // 30-day change and personal best — both derived from the same history
  // array already loaded for the chart, so no extra query needed. Mirrors
  // the leaderboard's delta_30d logic: null means the player joined less
  // than 30 days ago, so there's no meaningful "30 days ago" to compare to.
  const delta30d = useMemo(() => {
    if (!player) return null;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);
    if (new Date(player.date_joined) > cutoff) return null;

    let ratingAsOf = 1500;
    for (const h of history) {
      if (new Date(h.played_at) <= cutoff) ratingAsOf = h.post_rating;
      else break;
    }
    return player.rating - ratingAsOf;
  }, [player, history]);

  const personalBest = useMemo(() => {
    let best = { rating: 1500, date: player?.date_joined ?? null as string | null };
    for (const h of history) {
      if (h.post_rating > best.rating) best = { rating: h.post_rating, date: h.played_at };
    }
    return best;
  }, [history, player]);

  // Rolling count-up animation for the rating number (2026-09-02, Ben's
  // request — part of the same "fun stuff" batch as the confetti below).
  // Dashboard fetches fresh on every mount, so there's no in-memory "old"
  // value to tween from — instead the last-shown rating is persisted per
  // player in localStorage, and if it differs from the freshly loaded
  // rating we animate from old to new over ~900ms rather than just
  // snapping straight to the new number. Own profile only: for someone
  // else's profile there's no meaningful "since you last looked" baseline.
  const [displayedRating, setDisplayedRating] = useState<number | null>(null);
  const ratingAnimFrame = useRef<number | null>(null);
  useEffect(() => {
    if (!isOwnProfile || loading || !player) return;
    const key = `sideline_last_rating_${player.id}`;
    const current = Math.round(player.rating);
    let stored: number | null = null;
    try {
      const raw = localStorage.getItem(key);
      stored = raw !== null ? parseInt(raw, 10) : null;
    } catch {
      stored = null;
    }

    if (stored === null || stored === current || Number.isNaN(stored)) {
      setDisplayedRating(current);
    } else {
      const from = stored;
      const to = current;
      const durationMs = 900;
      const start = performance.now();
      const tick = (now: number) => {
        const progress = Math.min(1, (now - start) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        setDisplayedRating(Math.round(from + (to - from) * eased));
        if (progress < 1) {
          ratingAnimFrame.current = requestAnimationFrame(tick);
        }
      };
      ratingAnimFrame.current = requestAnimationFrame(tick);
    }

    try {
      localStorage.setItem(key, String(current));
    } catch {
      // ignore — non-critical
    }

    return () => {
      if (ratingAnimFrame.current !== null) cancelAnimationFrame(ratingAnimFrame.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwnProfile, loading, player?.id, player?.rating]);

  // Confetti + toast the first time you see a new badge, frame tier, tier
  // promotion, or personal best on your OWN dashboard (2026-09-02, Ben's
  // request). All four are recomputed fresh every render, so "new" is
  // tracked client-side via a per-player localStorage snapshot of what's
  // already been seen. First-ever load just seeds the snapshot silently —
  // nobody with 15 existing badges should get 15 confetti bursts the
  // moment this feature ships. Only genuinely new achievements after that
  // baseline fire anything. Deliberately skipped when browsing someone
  // else's profile (isOwnProfile false) — this is a celebration for the
  // account owner, not something to trigger by looking at others.
  //
  // At most one confetti burst fires per visit even if several things
  // happened at once (richest achievement wins: frame > tier > personal
  // best > badge) so it doesn't turn into a chaotic pile-up — but every
  // achievement still gets its own toast, since the toast stack already
  // handles multiple messages fine.
  useEffect(() => {
    if (!isOwnProfile || loading || !player) return;

    const seenBadgesKey = `sideline_seen_badges_${player.id}`;
    const seenFrameKey = `sideline_seen_frame_${player.id}`;
    const seenTierKey = `sideline_seen_tier_${player.id}`;
    const seenBestKey = `sideline_seen_best_${player.id}`;

    let seenBadgeIds: string[] | null = null;
    try {
      const raw = localStorage.getItem(seenBadgesKey);
      seenBadgeIds = raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      seenBadgeIds = null;
    }
    const seenFrame = localStorage.getItem(seenFrameKey) as FrameTier | "none" | null;
    const seenTier = localStorage.getItem(seenTierKey);
    const seenBestRaw = localStorage.getItem(seenBestKey);
    const seenBest = seenBestRaw !== null ? Number(seenBestRaw) : null;

    const currentBadgeIds = badges.map((b) => b.id);
    const currentTierLabel = getTier(player.games_played).label;
    const currentBest = Math.round(personalBest.rating);
    const isFirstRun = seenBadgeIds === null;

    if (!isFirstRun) {
      const newlyEarned = badges.filter((b) => !seenBadgeIds!.includes(b.id));
      const frameUpgraded = seenFrame !== null && seenFrame !== (frameTier ?? "none") && frameTier !== null;
      const tierPromoted = seenTier !== null && seenTier !== currentTierLabel;
      const newPersonalBest = seenBest !== null && !Number.isNaN(seenBest) && currentBest > seenBest;

      if (frameUpgraded) {
        fireConfetti({ shape: "pickleball", pieceCount: 220 });
      } else if (tierPromoted) {
        fireConfetti();
      } else if (newPersonalBest) {
        fireConfetti({ pieceCount: 90 });
      } else if (newlyEarned.length > 0) {
        fireConfetti();
      }

      if (frameUpgraded) {
        toast.success(`New avatar frame unlocked: ${frameTier![0].toUpperCase()}${frameTier!.slice(1)}!`);
      }
      if (tierPromoted) {
        toast.success(`Promoted to ${currentTierLabel}!`);
      }
      if (newPersonalBest) {
        toast.success(`New personal best: ${currentBest}!`);
      }
      if (newlyEarned.length > 0) {
        toast.success(
          newlyEarned.length === 1
            ? `New badge earned: ${newlyEarned[0].emoji} ${newlyEarned[0].label}!`
            : `${newlyEarned.length} new badges earned!`
        );
      }
    }

    try {
      localStorage.setItem(seenBadgesKey, JSON.stringify(currentBadgeIds));
      localStorage.setItem(seenFrameKey, frameTier ?? "none");
      localStorage.setItem(seenTierKey, currentTierLabel);
      localStorage.setItem(seenBestKey, String(currentBest));
    } catch {
      // Storage full/unavailable (e.g. private browsing) — non-critical,
      // worst case is a repeated celebration next visit.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwnProfile, loading, player, badges, frameTier, personalBest]);

  // Birthday balloons + cake confetti (2026-09-02, cake added 2026-09-22
  // at Ben's request) — once per calendar day, on your own dashboard, on
  // your actual birthday, only if a DOB is actually on file (isBirthdayToday
  // returns false with no DOB, so nothing fires for players who've never
  // set one). Separate localStorage key per day (rather than reusing the
  // achievement-tracking pattern above) since this needs to re-fire every
  // year, not just once ever. Fires both effects together — rising
  // balloons plus a burst of little cakes reads as a fuller celebration
  // than either alone.
  useEffect(() => {
    if (!isOwnProfile || loading || !player) return;
    if (!isBirthdayToday(player.date_of_birth)) return;
    const todayKey = new Date().toISOString().slice(0, 10);
    const seenKey = `sideline_birthday_shown_${player.id}_${todayKey}`;
    if (localStorage.getItem(seenKey)) return;
    fireBalloons();
    fireConfetti({ shape: "cake", pieceCount: 90 });
    try {
      localStorage.setItem(seenKey, "1");
    } catch {
      // ignore — non-critical
    }
  }, [isOwnProfile, loading, player]);

  // The partner you've won the most games with — added 2026-08-11 at
  // Ben's request, shown beneath the rating graph. Same grouping approach
  // as head-to-head below (a 2v2 team's "teammate" isn't split into
  // individual credit), but this one's purely complimentary (it's about
  // who to team up with again, not anyone's record against you), so
  // unlike head-to-head it isn't restricted to your own profile.
  const bestPartner = useMemo(() => {
    const winsByPartner = new Map<string, number>();
    for (const h of history) {
      if (h.won) winsByPartner.set(h.teammate_name, (winsByPartner.get(h.teammate_name) ?? 0) + 1);
    }
    let name: string | null = null;
    let wins = 0;
    for (const [n, w] of winsByPartner) {
      if (w > wins) {
        name = n;
        wins = w;
      }
    }
    return name ? { name, wins } : null;
  }, [history]);

  // Grouped by exact opponent pairing (that's what the data has — a 2v2
  // match's "opponent" is really a pair, and different pairings against the
  // same person are kept separate rather than trying to split credit per
  // individual). Sorted by games played together, most-faced first.
  const headToHead = useMemo(() => {
    const byOpponent = new Map<string, { wins: number; losses: number; draws: number }>();
    for (const h of history) {
      const entry = byOpponent.get(h.opponent_names) ?? { wins: 0, losses: 0, draws: 0 };
      if (h.draw) entry.draws += 1;
      else if (h.won) entry.wins += 1;
      else entry.losses += 1;
      byOpponent.set(h.opponent_names, entry);
    }
    return [...byOpponent.entries()]
      .map(([opponent, record]) => ({ opponent, ...record, total: record.wins + record.losses + record.draws }))
      .sort((a, b) => b.total - a.total);
  }, [history]);

  // The calendar month with the most wins — ties go to the more recent
  // month. Wins only (not win %), so it stays a simple, upbeat "your best
  // stretch" fact rather than another ranking to game.
  const bestMonth = useMemo(() => {
    const byMonth = new Map<string, number>();
    for (const h of history) {
      if (!h.won) continue;
      const d = new Date(h.played_at);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      byMonth.set(key, (byMonth.get(key) ?? 0) + 1);
    }
    let bestKey: string | null = null;
    let bestWins = 0;
    for (const [key, wins] of byMonth) {
      if (wins > bestWins || (wins === bestWins && (!bestKey || key > bestKey))) {
        bestKey = key;
        bestWins = wins;
      }
    }
    if (!bestKey) return null;
    const [y, m] = bestKey.split("-").map(Number);
    const label = new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
    return { label, wins: bestWins };
  }, [history]);

  // Longest winning streak ever, not just the currently active one (that's
  // what Club Stats shows across the whole club) — `history` is already
  // ordered oldest-first by game_number, so a single forward pass works.
  // Also shown on the share card (2026-09-04, replacing "Highest win" —
  // Ben's call, a streak reads better as a highlight-reel stat and it's
  // shorter, which was contributing to the stat box overflowing on some
  // screens).
  const longestStreak = useMemo(() => {
    let best = 0;
    let current = 0;
    for (const h of history) {
      if (h.won) {
        current += 1;
        best = Math.max(best, current);
      } else {
        current = 0;
      }
    }
    return best;
  }, [history]);

  const currentSeasonEntry = seasonEntries.find((e) => e.season.key === currentSeason.key) ?? null;
  const pastSeasonEntries = [...seasonEntries]
    .filter((e) => e.season.key !== currentSeason.key)
    .sort((a, b) => b.season.start.getTime() - a.season.start.getTime());
  // Positive-only, and only from seasons that have actually finished —
  // the current season's rank/gain can still move, so it wouldn't really
  // be a "best" yet.
  const bestRankEntry =
    pastSeasonEntries.length > 0
      ? pastSeasonEntries.reduce((best, e) => (e.rank < best.rank ? e : best))
      : null;
  const bestGainEntry =
    pastSeasonEntries.length > 0
      ? pastSeasonEntries.reduce((best, e) => (e.ratingGain > best.ratingGain ? e : best))
      : null;

  // Season Wrapped stats for whichever past season's card is currently
  // open — computed on demand rather than for every past season up front,
  // since it's just a lookup-and-crunch over data already in memory
  // (history + badges) once wrappedSeasonKey is set.
  const wrappedStats: SeasonWrappedStats | null = useMemo(() => {
    if (!wrappedSeasonKey) return null;
    const entry = pastSeasonEntries.find((e) => e.season.key === wrappedSeasonKey);
    if (!entry) return null;
    return computeSeasonWrappedStats(
      entry.season,
      { games: entry.games, wins: entry.wins, rank: entry.rank, ratingGain: entry.ratingGain, endRating: entry.rating },
      history,
      badges
    );
  }, [wrappedSeasonKey, pastSeasonEntries, history, badges]);

  // Your own record against this one specific player, regardless of who
  // either of you partnered with in any given match — only computed when
  // viewing someone else's dashboard. Matches where you were teammates
  // (rather than opponents), or that don't involve the viewed player at
  // all, are skipped.
  const headToHeadVsViewed = useMemo(() => {
    if (isOwnProfile || !viewerId) return null;
    let wins = 0;
    let losses = 0;
    let draws = 0;
    for (const m of viewerMatches) {
      const viewerOnA = m.team_a_player_1_id === viewerId || m.team_a_player_2_id === viewerId;
      const viewerOnB = m.team_b_player_1_id === viewerId || m.team_b_player_2_id === viewerId;
      const viewedOnA = m.team_a_player_1_id === playerId || m.team_a_player_2_id === playerId;
      const viewedOnB = m.team_b_player_1_id === playerId || m.team_b_player_2_id === playerId;
      if (viewerOnA && viewedOnB) {
        if (m.team_a_score === m.team_b_score) draws++;
        else if (m.team_a_score > m.team_b_score) wins++;
        else losses++;
      } else if (viewerOnB && viewedOnA) {
        if (m.team_a_score === m.team_b_score) draws++;
        else if (m.team_b_score > m.team_a_score) wins++;
        else losses++;
      }
    }
    return wins + losses + draws > 0 ? { wins, losses, draws } : null;
  }, [viewerMatches, viewerId, playerId, isOwnProfile]);

  if (loading) return <PageLoading label="Loading your dashboard…" />;
  if (error) return <p className="error">{error}</p>;
  if (!player) return <p className="error">Couldn't find your player profile.</p>;

  const lastDelta = history.length > 0 ? history[history.length - 1].rating_delta : null;
  // "Today" session delta (2026-09-15, Ben's request) — a second, coarser
  // stat sitting under "since last game": the combined swing across every
  // game played today, not just the most recent one. Uses the viewer's
  // local calendar day (not a rolling 24h window), same as how a real
  // pickleball session naturally groups. Null (hidden) when no games
  // today, same convention as lastDelta above.
  const todayDelta = (() => {
    const todayStr = new Date().toDateString();
    const todaysGames = history.filter((h) => new Date(h.played_at).toDateString() === todayStr);
    if (todaysGames.length === 0) return null;
    return {
      total: todaysGames.reduce((sum, h) => sum + h.rating_delta, 0),
      games: todaysGames.length,
    };
  })();
  // Trimmed from 8 to 5 at Ben's request (2026-08-11) — Game history is
  // there for the full list; this is just a quick recent-form snapshot.
  // Starts at 5 with a "Show more" button (added 2026-09-02) rather than a
  // hard cutoff, so it's still a snapshot by default but not a dead end.
  const recent = [...history].reverse();
  const tier = getTier(player.games_played);
  const nextTier = getNextTier(player.games_played);

  return (
    <div>
      <div className="card" style={{ position: "relative", isolation: "isolate", overflow: "hidden" }}>
        {/* Very faint club photo behind the player card (2026-11-26, Ben's
            request) — same blurred court photo as the share card, at ~10%
            so text stays fully readable. z-index -1 inside an isolated
            stacking context puts it above the card's own background but
            under all the content. */}
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: -1,
            backgroundImage: "url(/player-card-bg.jpg)",
            backgroundSize: "cover",
            backgroundPosition: "center",
            opacity: 0.1,
            pointerEvents: "none",
          }}
        />
        {/* "Share" moved from a full-width bar to a small corner button
            (2026-11-26, Ben's request — "very prominent, I don't believe
            people use it"). Still opens the same share card. */}
        {isOwnProfile && (
          <button
            type="button"
            onClick={() => setShowShareCard(true)}
            aria-label="Share my stats"
            title="Share my stats"
            style={{
              position: "absolute",
              top: 12,
              right: 12,
              width: "auto",
              minHeight: 0,
              height: "auto",
              margin: 0,
              padding: "6px 10px",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: "0.78rem",
              fontWeight: 600,
              lineHeight: 1,
              background: "transparent",
              color: "var(--navy-500)",
              border: "1px solid var(--border)",
              borderRadius: 999,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v12" />
              <path d="M8 7l4-4 4 4" />
              <path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
            </svg>
            Share
          </button>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {/* 55 -> 60 (2026-09-15, Ben's request to experiment with ~9%
              bigger) — was already bumped 15% once before (2026-08-xx). */}
          <Avatar name={player.display_name} url={player.avatar_url} size={60} frameTier={frameTier} />
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="player-name-tag">
              {player.display_name}
              {(isOwnProfile || player.date_of_birth_visible) && isBirthdayToday(player.date_of_birth) && (
                <span title="Happy birthday!" style={{ marginLeft: 6 }}>
                  🎂
                </span>
              )}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span className={`badge ${tier.className}`} title={`${player.games_played} games played`}>
                {tier.label}
              </span>
              {player.role_title && <span className="badge badge-role">{player.role_title}</span>}
            </div>
          </div>
        </div>
        {isOwnProfile && player.hide_own_rating ? (
          <p className="stat-meta" style={{ marginTop: 8 }}>
            You've hidden your rating number from your own dashboard — change this any time in My Account.
          </p>
        ) : (
          // "Today" sits directly under "since last game" in the same
          // column (2026-09-15, Ben's request for a neater layout than two
          // separate full-width lines) — a touch smaller so the two read
          // as headline/detail rather than two equal-weight stats.
          <div className="stat-hero" style={{ alignItems: "center" }}>
            <span className="value">{displayedRating ?? Math.round(player.rating)}</span>
            {(lastDelta !== null || todayDelta !== null) && (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {lastDelta !== null && (
                  <span className={lastDelta > 0 ? "delta-positive" : lastDelta < 0 ? "delta-negative" : "delta-neutral"}>
                    {lastDelta > 0 ? "▲" : lastDelta < 0 ? "▼" : "–"} {Math.abs(Math.round(lastDelta))} since last game
                  </span>
                )}
                {todayDelta !== null && (
                  <span
                    className={
                      todayDelta.total > 0
                        ? "delta-positive-muted"
                        : todayDelta.total < 0
                        ? "delta-negative-muted"
                        : "delta-neutral"
                    }
                    style={{ fontSize: "0.78rem" }}
                  >
                    {todayDelta.total > 0 ? "▲" : todayDelta.total < 0 ? "▼" : "–"}{" "}
                    {Math.abs(Math.round(todayDelta.total))} today ({todayDelta.games} game
                    {todayDelta.games === 1 ? "" : "s"})
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        <p className="stat-meta">
          {player.games_played} game{player.games_played === 1 ? "" : "s"} played
          {nextTier && ` · ${nextTier.gamesToGo} more to become a ${nextTier.tier.label}`}
        </p>
      </div>

      {isOwnProfile && <TodayWeatherCard />}

      {isOwnProfile && nextEvent && (
        <NextEventHero event={nextEvent} playerId={playerId} onViewEvents={onViewEvents} />
      )}

      {/* Partner-finder widget ("Looking for a game?") temporarily switched
          off, 2026-08-28, at Ben's request — code/DB tables left in place
          (see PartnerFinderCard.tsx, 0051_add_partner_requests.sql) so it
          can be turned back on later by re-adding the import + this line. */}

      {badges.length > 0 && (
        <div className="card">
          <h2>Badges</h2>
          <div className="badge-grid">
            {(showAllBadges ? badges : badges.slice(0, BADGE_PAGE_SIZE)).map((b) => (
              <div
                className={`badge-tile${selectedBadgeId === b.id ? " badge-tile-selected" : ""}`}
                key={b.id}
                title={b.description}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedBadgeId((id) => (id === b.id ? null : b.id))}
              >
                <span className="badge-tile-emoji">{b.emoji}</span>
                <span className="badge-tile-label">{b.label}</span>
              </div>
            ))}
          </div>
          {/* Tapping a badge opens a popup (2026-12-01, Ben's request) instead of
              an easy-to-miss line under a long grid — with ‹ › to browse. */}
          {selectedBadgeId && (() => {
            const idx = badges.findIndex((b) => b.id === selectedBadgeId);
            const sel = badges[idx];
            if (!sel) return null;
            const go = (delta: number) => {
              const next = badges[(idx + delta + badges.length) % badges.length];
              if (next) {
                setSelectedBadgeId(next.id);
                // Make sure the next badge is in the visible grid too.
                if (badges.indexOf(next) >= BADGE_PAGE_SIZE) setShowAllBadges(true);
              }
            };
            const earned = sel.achievedAt
              ? new Date(sel.achievedAt).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })
              : null;
            const navBtn = {
              width: 40,
              height: 40,
              marginTop: 0,
              padding: 0,
              borderRadius: "50%",
              fontSize: "1.3rem",
              lineHeight: 1,
              background: "transparent",
              color: "var(--navy-500)",
              border: "1px solid var(--border)",
            } as const;
            return (
              <div className="share-card-overlay" onClick={() => setSelectedBadgeId(null)}>
                <div
                  className="card"
                  role="dialog"
                  aria-label={sel.label}
                  onClick={(e) => e.stopPropagation()}
                  style={{ width: "100%", maxWidth: 340, textAlign: "center", margin: 0 }}
                >
                  <div style={{ fontSize: "3.2rem", lineHeight: 1.1 }}>{sel.emoji}</div>
                  <h2 style={{ margin: "8px 0 6px" }}>{sel.label}</h2>
                  <p style={{ margin: 0 }}>{sel.description}</p>
                  {earned && (
                    <p className="stat-meta" style={{ marginTop: 8, marginBottom: 0 }}>
                      Earned {earned}
                    </p>
                  )}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 16 }}>
                    <button type="button" aria-label="Previous badge" onClick={() => go(-1)} style={navBtn}>
                      ‹
                    </button>
                    <span className="stat-meta">
                      {idx + 1} of {badges.length}
                    </span>
                    <button type="button" aria-label="Next badge" onClick={() => go(1)} style={navBtn}>
                      ›
                    </button>
                  </div>
                  <button type="button" onClick={() => setSelectedBadgeId(null)} style={{ marginTop: 14, width: "100%" }}>
                    Close
                  </button>
                </div>
              </div>
            );
          })()}
          <ShowMoreLess
            hasMore={!showAllBadges && badges.length > BADGE_PAGE_SIZE}
            expanded={showAllBadges}
            moreCount={badges.length - BADGE_PAGE_SIZE}
            onShowMore={() => {
              setShowAllBadges(true);
              setSelectedBadgeId(null);
            }}
            onShowLess={() => {
              setShowAllBadges(false);
              setSelectedBadgeId(null);
            }}
          />
        </div>
      )}

      {isOwnProfile && player.hide_own_rating ? (
        <div className="card">
          <h2 style={{ marginBottom: 4 }}>Rating history</h2>
          <p className="stat-meta" style={{ marginTop: 0 }}>
            You've hidden your rating number from your own dashboard — change this any time in My Account.
          </p>
          {bestPartner && (
            <p className="stat-meta" style={{ marginTop: 8, marginBottom: 0 }}>
              Best partner: <strong style={{ color: "var(--heading)" }}>{bestPartner.name}</strong> — {bestPartner.wins}{" "}
              win{bestPartner.wins === 1 ? "" : "s"} together
            </p>
          )}
        </div>
      ) : (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h2 style={{ marginBottom: 0 }}>Rating history</h2>
            <div className="toggle-group">
              <button disabled={xAxis === "games"} onClick={() => setXAxis("games")}>
                Games
              </button>
              <button disabled={xAxis === "date"} onClick={() => setXAxis("date")}>
                Date
              </button>
            </div>
          </div>

          <div style={{ display: "flex", gap: 24, marginBottom: 16 }}>
            <div>
              <div className="stat-meta" style={{ marginTop: 0 }}>Last 30 days</div>
              {delta30d === null ? (
                <span className="delta-neutral" style={{ fontWeight: 700 }}>New player</span>
              ) : (
                <span
                  className={delta30d > 0 ? "delta-positive" : delta30d < 0 ? "delta-negative" : "delta-neutral"}
                  style={{ fontWeight: 700 }}
                >
                  {delta30d > 0 ? "+" : ""}
                  {Math.round(delta30d)}
                </span>
              )}
            </div>
            <div>
              <div className="stat-meta" style={{ marginTop: 0 }}>Personal best</div>
              <span style={{ fontWeight: 700, color: "var(--heading)" }}>
                {Math.round(personalBest.rating)}
                {personalBest.date && (
                  <span className="stat-meta" style={{ fontWeight: 400 }}> · {formatDate(personalBest.date)}</span>
                )}
              </span>
            </div>
          </div>

          {chartData && (
            <div style={{ height: 220 }}>
              <Line
                data={chartData}
                options={{
                  responsive: true,
                  maintainAspectRatio: false,
                  plugins: { legend: { display: false }, tooltip: { intersect: false, mode: "index" } },
                  scales: {
                    x: {
                      grid: { display: false },
                      ticks: { maxTicksLimit: 6, color: isDarkTheme ? TICKS_DARK : TICKS_LIGHT },
                    },
                    y: {
                      min: yBounds?.min,
                      max: yBounds?.max,
                      grid: { color: isDarkTheme ? GRID_DARK : GRID_LIGHT },
                      ticks: { color: isDarkTheme ? TICKS_DARK : TICKS_LIGHT },
                    },
                  },
                }}
              />
            </div>
          )}
          <p className="stat-meta" style={{ marginTop: 8 }}>
            Shaded band = rating deviation (confidence). Narrows as your rating becomes more established. Chart is
            scaled to your own rating range, so early wide bands may run off the top/bottom of the chart.
          </p>
          {bestPartner && (
            <p className="stat-meta" style={{ marginTop: 8, marginBottom: 0 }}>
              Best partner: <strong style={{ color: "var(--heading)" }}>{bestPartner.name}</strong> — {bestPartner.wins}{" "}
              win{bestPartner.wins === 1 ? "" : "s"} together
            </p>
          )}
        </div>
      )}

      {(history.length > 0 || bestMonth || longestStreak >= 2) && (
        <div className="card">
          <h2>Highlights</h2>
          {history.length > 0 && !(isOwnProfile && player.hide_own_rating) && (
            <div className="match-row">
              <div>
                <div className="opponent">Career high</div>
                {personalBest.date && <div className="meta">{formatDate(personalBest.date)}</div>}
              </div>
              <div className="score">{Math.round(personalBest.rating)}</div>
            </div>
          )}
          {bestMonth && (
            <div className="match-row">
              <div>
                <div className="opponent">Best month</div>
                <div className="meta">{bestMonth.label}</div>
              </div>
              <div className="score">
                {bestMonth.wins} win{bestMonth.wins === 1 ? "" : "s"}
              </div>
            </div>
          )}
          {longestStreak >= 2 && (
            <div className="match-row">
              <div className="opponent">Longest winning streak</div>
              <div className="score">
                {longestStreak} game{longestStreak === 1 ? "" : "s"}
              </div>
            </div>
          )}
        </div>
      )}

      {trackedSeasons.length === 0 ? (
        <div className="card">
          <h2>Season</h2>
          <p className="stat-meta" style={{ marginBottom: 0 }}>
            Seasons kick off with Autumn on 1 September.
          </p>
        </div>
      ) : (
        <div className="card">
          <h2>{currentSeason.label}</h2>
          <p className="stat-meta" style={{ marginTop: 0, marginBottom: 12 }}>
            Ends{" "}
            {seasonEndInfo.lastDay.toLocaleDateString(undefined, {
              weekday: "short",
              month: "short",
              day: "numeric",
            })}
            {seasonEndInfo.daysLeft > 0 &&
              ` · ${seasonEndInfo.daysLeft} day${seasonEndInfo.daysLeft === 1 ? "" : "s"} left`}
          </p>
          {seasonLoading ? (
            <p className="stat-meta">Loading…</p>
          ) : currentSeasonEntry ? (
            <div className="match-row">
              <div>
                <div className="opponent">This season</div>
                <div className="meta">
                  {currentSeasonEntry.games} game{currentSeasonEntry.games === 1 ? "" : "s"} ·{" "}
                  {currentSeasonEntry.games > 0
                    ? Math.round((currentSeasonEntry.wins / currentSeasonEntry.games) * 100)
                    : 0}
                  % wins
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div className="score">#{currentSeasonEntry.rank}</div>
                <div
                  className={
                    currentSeasonEntry.ratingGain > 0
                      ? "delta-positive"
                      : currentSeasonEntry.ratingGain < 0
                      ? "delta-negative"
                      : "delta-neutral"
                  }
                  style={{ fontSize: "0.78rem" }}
                >
                  {currentSeasonEntry.ratingGain > 0 ? "+" : ""}
                  {Math.round(currentSeasonEntry.ratingGain)}
                </div>
              </div>
            </div>
          ) : !player.profile_visible ? (
            // Distinct from the "not enough games" case below (2026-09-15,
            // fixing a real report) — get_season_standings excludes hidden
            // profiles outright, regardless of games played, since season
            // standings are just another leaderboard view. Someone with
            // 29 games was seeing the generic "not yet established"
            // message, which was simply wrong for their actual situation.
            <p className="stat-meta">
              {isOwnProfile
                ? "Your leaderboard visibility is turned off, so you don't appear in season standings either — turn \"Show me on the club leaderboard\" back on in My Account to reappear here."
                : "Not shown — this player's leaderboard visibility is turned off, so they don't appear in season standings either."}
            </p>
          ) : (
            <p className="stat-meta">Not yet established (12+ games) this season.</p>
          )}

          {pastSeasonEntries.length > 0 && (
            <>
              <h2 style={{ marginTop: 16 }}>Season history</h2>
              {pastSeasonEntries.map((e) => (
                <div className="match-row" key={e.season.key}>
                  <div>
                    <div className="opponent">{e.season.label}</div>
                    <div className="meta">
                      {e.games} games · {e.ratingGain > 0 ? "+" : ""}
                      {Math.round(e.ratingGain)} rating
                    </div>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <div className="score">#{e.rank}</div>
                    {isOwnProfile && e.games > 0 && (
                      <span
                        className="link-action"
                        role="button"
                        tabIndex={0}
                        onClick={() => setWrappedSeasonKey(e.season.key)}
                        style={{ fontSize: "0.72rem" }}
                      >
                        Wrapped ✨
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </>
          )}

          {(bestRankEntry || (bestGainEntry && bestGainEntry.ratingGain > 0)) && (
            <>
              <h2 style={{ marginTop: 16 }}>Personal bests</h2>
              {bestRankEntry && (
                <p className="stat-meta" style={{ marginBottom: 4 }}>
                  Best finish: <strong style={{ color: "var(--heading)" }}>#{bestRankEntry.rank}</strong> (
                  {bestRankEntry.season.label})
                </p>
              )}
              {bestGainEntry && bestGainEntry.ratingGain > 0 && (
                <p className="stat-meta" style={{ marginBottom: 0 }}>
                  Best season gain:{" "}
                  <strong style={{ color: "var(--heading)" }}>+{Math.round(bestGainEntry.ratingGain)}</strong> (
                  {bestGainEntry.season.label})
                </p>
              )}
            </>
          )}
        </div>
      )}

      <div className="card">
        <h2>Recent matches</h2>
        {recent.length === 0 && <p className="stat-meta">No confirmed matches yet.</p>}
        {recent.slice(0, visibleRecentCount).map((m) => (
          <div className="match-row" key={m.match_id}>
            <div>
              <div className="opponent">
                {m.draw ? "Drew" : m.won ? "Won" : "Lost"} with {m.teammate_name} vs {m.opponent_names}
              </div>
              <div className="meta">{formatDate(m.played_at)}</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div className="score">
                {m.own_score}–{m.opponent_score}
              </div>
              <div className={m.rating_delta > 0 ? "delta-positive" : m.rating_delta < 0 ? "delta-negative" : "delta-neutral"} style={{ fontSize: "0.78rem" }}>
                {m.rating_delta > 0 ? "+" : ""}
                {Math.round(m.rating_delta)}
              </div>
            </div>
          </div>
        ))}
        <ShowMoreLess
          hasMore={recent.length > visibleRecentCount}
          expanded={visibleRecentCount > RECENT_MATCHES_PAGE_SIZE}
          moreCount={recent.length - visibleRecentCount}
          onShowMore={() => setVisibleRecentCount((n) => n + RECENT_MATCHES_PAGE_SIZE)}
          onShowLess={() => setVisibleRecentCount(RECENT_MATCHES_PAGE_SIZE)}
        />
      </div>

      {isOwnProfile && headToHead.length > 0 && (
        <div className="card">
          <h2>Head-to-head</h2>
          <p className="stat-meta" style={{ marginBottom: 12 }}>
            Only visible to you — your own record against clubmates you've played.
          </p>
          {headToHead.slice(0, visibleH2HCount).map((row) => (
            <div className="match-row" key={row.opponent}>
              <div className="opponent">{row.opponent}</div>
              <div className="score">
                {row.wins}–{row.losses}
                {row.draws > 0 ? `–${row.draws}` : ""}
              </div>
            </div>
          ))}
          <ShowMoreLess
            hasMore={headToHead.length > visibleH2HCount}
            expanded={visibleH2HCount > HEAD_TO_HEAD_PAGE_SIZE}
            moreCount={headToHead.length - visibleH2HCount}
            onShowMore={() => setVisibleH2HCount((n) => n + HEAD_TO_HEAD_PAGE_SIZE)}
            onShowLess={() => setVisibleH2HCount(HEAD_TO_HEAD_PAGE_SIZE)}
          />
        </div>
      )}

      {!isOwnProfile && viewerId && (
        <div className="card">
          <h2>Head-to-head</h2>
          {headToHeadVsViewed ? (
            <div className="match-row">
              <div className="opponent">You vs {player.display_name}</div>
              <div className="score">
                {headToHeadVsViewed.wins}–{headToHeadVsViewed.losses}
                {headToHeadVsViewed.draws > 0 ? `–${headToHeadVsViewed.draws}` : ""}
              </div>
            </div>
          ) : (
            <p className="stat-meta">You haven't played {player.display_name} yet.</p>
          )}
        </div>
      )}

      {isOwnProfile && <MatchPredictor />}

      {isOwnProfile && showShareCard && (
        <ShareCard
          player={player}
          badges={badges}
          bestPartner={bestPartner}
          longestStreak={longestStreak}
          leaderboardPosition={leaderboardPosition}
          onClose={() => setShowShareCard(false)}
        />
      )}

      {isOwnProfile && wrappedStats && (
        <SeasonWrappedCard player={player} stats={wrappedStats} onClose={() => setWrappedSeasonKey(null)} />
      )}
    </div>
  );
}
