import { useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { supabase } from "../supabaseClient";
import { useDraft } from "../lib/useDraft";
import { linkify } from "../lib/linkify";
import { renderRichBody } from "../lib/richBody";
import { getEventForecast } from "../lib/weather";
import type { EventForecast } from "../lib/weather";
import { useBodyScrollLock } from "../lib/useBodyScrollLock";
import { compressImageFile } from "../lib/imageCompress";
import type { EventPosterPlaceholder, EventRow, NoticeAttachment } from "../types";
import { useConfirm } from "../components/ConfirmDialog";
import { useToast } from "../components/Toast";
import PageLoading from "../components/PageLoading";
import { ShowMoreLess } from "../components/ShowMoreLess";

// Small self-contained weather chip — fetches its own forecast (see
// lib/weather.ts) and renders nothing at all if the event doesn't have
// weather turned on, the forecast isn't available yet (more than ~16 days
// out), or the request fails. Used in both the compact row card and the
// full ticket popup.
function WeatherPill({ event }: { event: EventRow }) {
  const [forecast, setForecast] = useState<EventForecast | null>(null);

  useEffect(() => {
    if (!event.weather_enabled) return;
    let cancelled = false;
    getEventForecast(event.event_date, event.event_time).then((f) => {
      if (!cancelled) setForecast(f);
    });
    return () => {
      cancelled = true;
    };
  }, [event.weather_enabled, event.event_date, event.event_time]);

  if (!event.weather_enabled || !forecast) return null;
  return (
    <span title={forecast.description}>
      {" · "}
      {forecast.emoji} {forecast.tempC}°C
      {forecast.precipitationChance != null && forecast.precipitationChance >= 30 ? ` · ${forecast.precipitationChance}% rain` : ""}
    </span>
  );
}

function formatEventDate(dateStr: string) {
  // event_date is a plain date (no time zone) — parse as local, not UTC,
  // so it doesn't shift a day depending on the viewer's time zone.
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function formatEventTime(timeStr: string | null) {
  if (!timeStr) return null;
  const [h, m] = timeStr.split(":").map(Number);
  const date = new Date();
  date.setHours(h, m);
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

// Combines the date + optional time into a real Date object, local time —
// used both for sorting same-day events by time of day, and for working
// out when an event's 24-hour "still visible" window ends.
function eventStart(e: EventRow): Date {
  const [y, m, d] = e.event_date.split("-").map(Number);
  if (e.event_time) {
    const [h, min] = e.event_time.split(":").map(Number);
    return new Date(y, m - 1, d, h, min);
  }
  return new Date(y, m - 1, d);
}

// Events with no upload just reuse the existing "notices" storage bucket
// under an events/ prefix, rather than needing a whole new bucket — its
// RLS is already "admins can write, anyone can read", no path restriction.
function posterUrl(path: string) {
  const { data } = supabase.storage.from("notices").getPublicUrl(path);
  return data.publicUrl;
}

// Attachments (2026-09-07, Ben's request) reuse the exact same file/image
// split and storage approach as Notices' attachments — same "notices"
// bucket, same {path, name} shape (see NoticeAttachment in types.ts).
const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "gif", "webp", "avif", "heic"];

function isImageFile(fileName: string) {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.includes(ext);
}

function toDateStr(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Themed fallback shown in place of a poster until one's been uploaded —
// picked by the admin from a dropdown (see the admin form below). Falls
// back further to a plain calendar icon for events created before this
// feature existed, which have no placeholder choice saved at all.
const PLACEHOLDER_STYLES: Record<EventPosterPlaceholder, { emoji: string; background: string }> = {
  trophy: { emoji: "🏆", background: "linear-gradient(160deg, var(--navy-900), var(--navy-700))" },
  social: { emoji: "🍷", background: "linear-gradient(160deg, var(--orange-600), var(--orange-500))" },
};

function posterVisual(
  e: EventRow
): { kind: "image"; url: string } | { kind: "placeholder"; emoji: string; background: string } {
  if (e.poster_path) return { kind: "image", url: posterUrl(e.poster_path) };
  const style = e.poster_placeholder ? PLACEHOLDER_STYLES[e.poster_placeholder] : null;
  return {
    kind: "placeholder",
    emoji: style?.emoji ?? "📅",
    background: style?.background ?? "linear-gradient(160deg, var(--navy-700), var(--navy-500))",
  };
}

// Monday-first, matching how the club actually thinks about its week
// (2026-08-28) — previously used JS's native Sunday-first getDay(), which
// made Saturday look like the last column when in practice it's the
// second-to-last day of a Mon–Sun week.
const WEEKDAY_LABELS = ["M", "T", "W", "T", "F", "S", "S"];

// Global month-view calendar — shows every event on the club calendar (not
// just the "still visible" ones the lists below show) with a dot on any
// day that has something on, so people can browse forward/back and see
// what's coming up without needing to page through the list.
function MonthCalendar({
  events,
  selectedDate,
  onSelectDate,
}: {
  events: EventRow[];
  selectedDate: string | null;
  onSelectDate: (dateStr: string) => void;
}) {
  const [viewDate, setViewDate] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });

  const eventsByDate = useMemo(() => {
    const map = new Map<string, EventRow[]>();
    for (const e of events) {
      const list = map.get(e.event_date) ?? [];
      list.push(e);
      map.set(e.event_date, list);
    }
    return map;
  }, [events]);

  const year = viewDate.getFullYear();
  const month = viewDate.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  // getDay() is 0=Sunday..6=Saturday; shift so 0=Monday..6=Sunday to match
  // the Monday-first WEEKDAY_LABELS above.
  const startWeekday = (firstOfMonth.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = toDateStr(new Date());

  const cells: (number | null)[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <span
          className="link-action"
          role="button"
          tabIndex={0}
          aria-label="Previous month"
          onClick={() => setViewDate(new Date(year, month - 1, 1))}
          style={{ fontSize: "1.2rem", padding: "0 8px" }}
        >
          ‹
        </span>
        <h2 style={{ marginBottom: 0 }}>{viewDate.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</h2>
        <span
          className="link-action"
          role="button"
          tabIndex={0}
          aria-label="Next month"
          onClick={() => setViewDate(new Date(year, month + 1, 1))}
          style={{ fontSize: "1.2rem", padding: "0 8px" }}
        >
          ›
        </span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, textAlign: "center" }}>
        {WEEKDAY_LABELS.map((label, i) => (
          <div key={i} className="stat-meta" style={{ fontWeight: 700, padding: "4px 0" }}>
            {label}
          </div>
        ))}
        {cells.map((day, i) => {
          if (day === null) return <div key={i} />;
          const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
          const dayEvents = eventsByDate.get(dateStr);
          const isToday = dateStr === todayStr;
          const isSelected = dateStr === selectedDate;
          // A day with any still-private event gets the violet ring
          // instead of the usual orange — a visual flag for admins that
          // fades away on its own the moment "Keep post private" is
          // turned off for that event. Added 2026-08-28.
          const hasPrivate = dayEvents?.some((e) => e.is_private);
          return (
            <div
              key={i}
              onClick={() => dayEvents && onSelectDate(dateStr)}
              style={{
                padding: "4px 0",
                borderRadius: 8,
                cursor: dayEvents ? "pointer" : "default",
                border: isSelected
                  ? "1.5px solid var(--orange-600)"
                  : isToday
                  ? "1px solid var(--navy-500)"
                  : "1px solid transparent",
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 26,
                  height: 26,
                  borderRadius: "50%",
                  border: dayEvents
                    ? `2px solid ${hasPrivate ? "var(--private-600)" : "var(--orange-600)"}`
                    : "2px solid transparent",
                  fontWeight: dayEvents || isToday || isSelected ? 700 : 400,
                }}
              >
                {day}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Compact, legible list row used everywhere an event appears outside the
// ticket popup (Upcoming, Past, and the selected-calendar-day panel) —
// thumbnail + title + when + chevron, tap anywhere to open the full
// ticket. Admin Edit/Remove sit off to the side and stop the click from
// also opening the ticket.
function EventRowCard({
  event,
  isAdmin,
  compact,
  onOpen,
  onEdit,
  onDelete,
}: {
  event: EventRow;
  isAdmin: boolean;
  compact?: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const visual = posterVisual(event);
  const size = compact ? 38 : 44;
  return (
    <div className="match-row" style={{ alignItems: "center" }}>
      <div className="event-row-card" onClick={onOpen} style={{ flex: 1, minWidth: 0 }}>
        <div
          className="event-row-thumb"
          style={{
            width: size,
            height: size,
            fontSize: compact ? 16 : 19,
            ...(visual.kind === "image"
              ? { backgroundImage: `url(${visual.url})` }
              : { background: visual.background }),
          }}
        >
          {visual.kind === "placeholder" && visual.emoji}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="opponent" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {event.title}
          </div>
          <div className="meta">
            {event.is_private && (
              <span
                title="Only admins can see this — disappears once Private is turned off"
                style={{
                  display: "inline-block",
                  background: "var(--private-100)",
                  color: "var(--private-600)",
                  fontWeight: 700,
                  fontSize: "0.68rem",
                  padding: "1px 6px",
                  borderRadius: 999,
                  marginRight: 6,
                }}
              >
                🔒 Private
              </span>
            )}
            {formatEventDate(event.event_date)}
            {formatEventTime(event.event_time) ? ` · ${formatEventTime(event.event_time)}` : ""}
            {event.location ? ` · ${event.location}` : ""}
            <WeatherPill event={event} />
          </div>
        </div>
        <span style={{ color: "var(--text-muted)", fontSize: "1.1rem", flexShrink: 0 }}>›</span>
      </div>
      {isAdmin && (
        <div style={{ display: "flex", gap: 6, flexShrink: 0, marginLeft: 8 }}>
          <span
            className="link-action"
            role="button"
            tabIndex={0}
            onClick={(ev) => {
              ev.stopPropagation();
              onEdit();
            }}
            style={{ fontSize: "0.72rem" }}
          >
            Edit
          </span>
          <span
            className="link-action"
            role="button"
            tabIndex={0}
            onClick={(ev) => {
              ev.stopPropagation();
              onDelete();
            }}
            style={{ fontSize: "0.72rem", color: "var(--danger)" }}
          >
            Remove
          </span>
        </div>
      )}
    </div>
  );
}

// The ticket-style detail popup — re-skinned from Ben's mockup
// (event-details-mockup.html, 2026-08-15) in the site's own navy/orange
// palette rather than the mockup's teal/lime one. Structure lifted as
// closely as possible: 16:9 poster, gradient header block, a perforated
// divider, a body with Format/Hosted-by rows, description, spots bar, and
// an RSVP button that becomes "Join waitlist" or a disabled "Fully
// booked" state.
function EventTicketModal({
  event,
  isAdmin,
  playerId,
  onClose,
  onZoom,
  onEdit,
  onDelete,
}: {
  event: EventRow;
  isAdmin: boolean;
  playerId: string;
  onClose: () => void;
  onZoom: (url: string) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  // Fixes the "opens at the top of the screen" mobile bug (2026-08-28) —
  // see useBodyScrollLock for the full explanation.
  useBodyScrollLock(true);

  // Holds every RSVP row for this event (with the player's name joined
  // in) so both the counts and the "who's coming" list below can be
  // derived from one fetch — this is also how attendance actually gets
  // tracked: admins (or anyone, since RSVPs are readable by any signed-in
  // member) can open an event's ticket and see exactly who's said "I'm
  // in".
  interface RsvpRow {
    player_id: string;
    status: "going" | "waitlist";
    plus_one: boolean;
    players: { display_name: string } | null;
  }
  const [rsvpRows, setRsvpRows] = useState<RsvpRow[] | null>(null);
  const [myStatus, setMyStatus] = useState<"going" | "waitlist" | null>(null);
  const [myPlusOne, setMyPlusOne] = useState(false);
  const [rsvpLoading, setRsvpLoading] = useState(true);
  const [rsvpSaving, setRsvpSaving] = useState(false);
  const [rsvpError, setRsvpError] = useState<string | null>(null);
  // Whether the member is bringing a +1 — only offered/used when
  // event.allow_plus_one is on (2026-09-08, Ben's request). Local to this
  // one RSVP-in-progress; resets automatically each time the ticket modal
  // is opened, since it unmounts/remounts per event (see the parent's
  // `{ticketEvent && <EventTicketModal ... />}`).
  const [wantsPlusOne, setWantsPlusOne] = useState(false);

  async function fetchRsvps() {
    setRsvpLoading(true);
    const { data, error } = await supabase
      .from("event_rsvps")
      .select("player_id, status, plus_one, players(display_name)")
      .eq("event_id", event.id);
    if (!error && data) {
      const rows = data.map((r) => ({
        player_id: r.player_id as string,
        status: r.status as "going" | "waitlist",
        plus_one: !!r.plus_one,
        players: (r.players as unknown as { display_name: string } | null) ?? null,
      }));
      setRsvpRows(rows);
      const mine = rows.find((r) => r.player_id === playerId);
      setMyStatus(mine?.status ?? null);
      setMyPlusOne(mine?.plus_one ?? false);
    }
    setRsvpLoading(false);
  }

  useEffect(() => {
    if (!event.rsvp_enabled) {
      setRsvpLoading(false);
      return;
    }
    fetchRsvps();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.id, event.rsvp_enabled, playerId]);

  const goingRows = rsvpRows?.filter((r) => r.status === "going") ?? [];
  const waitlistRows = rsvpRows?.filter((r) => r.status === "waitlist") ?? [];
  // Headcount, not RSVP count — a +1 occupies 2 spots against capacity,
  // matching promote_event_waitlist's own accounting (0071 migration) so
  // the number shown here never disagrees with what actually gets
  // promoted off the waitlist.
  const occupiedSpots = goingRows.reduce((sum, r) => sum + (r.plus_one ? 2 : 1), 0);
  const goingNames = goingRows
    .map((r) => `${r.players?.display_name ?? "Unknown"}${r.plus_one ? " +1" : ""}`)
    .sort((a, b) => a.localeCompare(b));
  const waitlistNames = waitlistRows
    .map((r) => `${r.players?.display_name ?? "Unknown"}${r.plus_one ? " +1" : ""}`)
    .sort((a, b) => a.localeCompare(b));

  async function handleRsvp() {
    setRsvpSaving(true);
    setRsvpError(null);
    const partySize = event.allow_plus_one && wantsPlusOne ? 2 : 1;
    const wouldWaitlist = event.capacity != null && occupiedSpots + partySize > event.capacity;
    const status: "going" | "waitlist" = wouldWaitlist ? "waitlist" : "going";
    const { error } = await supabase.from("event_rsvps").insert({
      event_id: event.id,
      player_id: playerId,
      status,
      plus_one: event.allow_plus_one ? wantsPlusOne : false,
    });
    if (error) {
      setRsvpError(error.message);
    } else {
      setWantsPlusOne(false);
      await fetchRsvps();
    }
    setRsvpSaving(false);
  }

  // Admin attendee management (2026-11-13, Ben's request) — remove or add
  // anyone without them having to cancel/RSVP themselves. Removal reuses the
  // normal delete path, so the waitlist auto-promotion trigger still fires.
  const adminConfirm = useConfirm();
  const [allPlayers, setAllPlayers] = useState<{ id: string; display_name: string }[]>([]);
  const [addPlayerId, setAddPlayerId] = useState("");
  const [manageOpen, setManageOpen] = useState(false);
  // Compact inline buttons for the attendee rows — the global button style is
  // full-width/tall, which stretched these and wrapped the names.
  const attendeeBtn: React.CSSProperties = {
    width: "auto",
    flexShrink: 0,
    margin: 0,
    minHeight: 0,
    height: "auto",
    padding: "4px 10px",
    fontSize: "0.75rem",
    lineHeight: 1.2,
    whiteSpace: "nowrap",
    background: "transparent",
    border: "1px solid var(--border)",
    borderRadius: 8,
  };
  useEffect(() => {
    if (!isAdmin || !event.rsvp_enabled) return;
    supabase
      .from("players")
      .select("id, display_name")
      .order("display_name")
      .then(({ data }) => setAllPlayers((data as { id: string; display_name: string }[]) ?? []));
  }, [isAdmin, event.rsvp_enabled]);

  async function adminRemove(pid: string, name: string) {
    if (!(await adminConfirm(`Remove ${name} from this event?`))) return;
    setRsvpSaving(true);
    setRsvpError(null);
    const { error } = await supabase.from("event_rsvps").delete().eq("event_id", event.id).eq("player_id", pid);
    if (error) setRsvpError(error.message);
    else await fetchRsvps();
    setRsvpSaving(false);
  }

  async function adminAdd() {
    if (!addPlayerId) return;
    setRsvpSaving(true);
    setRsvpError(null);
    const wouldWaitlist = event.capacity != null && occupiedSpots + 1 > event.capacity;
    const { error } = await supabase.from("event_rsvps").insert({
      event_id: event.id,
      player_id: addPlayerId,
      status: wouldWaitlist ? "waitlist" : "going",
      plus_one: false,
    });
    if (error) setRsvpError(error.message);
    else {
      setAddPlayerId("");
      await fetchRsvps();
    }
    setRsvpSaving(false);
  }

  async function adminTogglePlusOne(pid: string, current: boolean) {
    setRsvpSaving(true);
    setRsvpError(null);
    const { error } = await supabase
      .from("event_rsvps")
      .update({ plus_one: !current })
      .eq("event_id", event.id)
      .eq("player_id", pid);
    if (error) setRsvpError(error.message);
    else await fetchRsvps();
    setRsvpSaving(false);
  }

  async function handleCancelRsvp() {
    setRsvpSaving(true);
    setRsvpError(null);
    const { error } = await supabase
      .from("event_rsvps")
      .delete()
      .eq("event_id", event.id)
      .eq("player_id", playerId);
    if (error) {
      setRsvpError(error.message);
    } else {
      await fetchRsvps();
    }
    setRsvpSaving(false);
  }

  const visual = posterVisual(event);
  // spotsFull: no room left for even one more solo RSVP. wouldWaitlist:
  // whether the party size currently selected (including a pending +1)
  // would need the waitlist — these differ when exactly 1 spot remains
  // and the member has "Bring a +1" checked, since that party needs 2.
  const spotsFull = event.capacity != null && occupiedSpots >= event.capacity;
  const partySize = event.allow_plus_one && wantsPlusOne ? 2 : 1;
  const wouldWaitlist = event.capacity != null && occupiedSpots + partySize > event.capacity;
  const spotsPct = event.capacity ? Math.min(100, Math.round((occupiedSpots / event.capacity) * 100)) : 0;

  return (
    <div className="ticket-overlay" onClick={onClose}>
      <div className="ticket-card" onClick={(ev) => ev.stopPropagation()}>
        <button className="ticket-close" onClick={onClose} aria-label="Close">
          ×
        </button>

        <div
          className="ticket-poster"
          style={visual.kind === "image" ? { backgroundImage: `url(${visual.url})` } : { background: visual.background }}
          onClick={() => visual.kind === "image" && onZoom(visual.url)}
        >
          {visual.kind === "placeholder" && <span className="ticket-poster-icon">{visual.emoji}</span>}
          {visual.kind === "image" && <span className="ticket-poster-hint">Tap to zoom</span>}
        </div>

        <div className="ticket-header">
          {event.format && <div className="ticket-meta">{event.format}</div>}
          {event.is_private && (
            <span
              title="Only admins can see this — disappears once Private is turned off"
              style={{
                display: "inline-block",
                background: "var(--private-600)",
                color: "#fff",
                fontWeight: 700,
                fontSize: "0.7rem",
                padding: "2px 8px",
                borderRadius: 999,
                marginBottom: 4,
              }}
            >
              🔒 Private
            </span>
          )}
          <h2 className="ticket-title">{event.title}</h2>
          <div className="ticket-when">
            📅 <strong>{formatEventDate(event.event_date)}</strong>
            {formatEventTime(event.event_time) ? ` · ${formatEventTime(event.event_time)}` : ""}
            <WeatherPill event={event} />
          </div>
          {event.location && <div className="ticket-when">📍 {event.location}</div>}
        </div>

        <div className="ticket-perforation">
          <span className="ticket-notch ticket-notch-left" />
          <span className="ticket-notch ticket-notch-right" />
        </div>

        <div className="ticket-body">
          {event.format && (
            <div className="ticket-row">
              <span className="ticket-row-label">Format</span>
              <span className="ticket-row-value">{event.format}</span>
            </div>
          )}
          {event.hosted_by && (
            <div className="ticket-row">
              <span className="ticket-row-label">Hosted by</span>
              <span className="ticket-row-value">{event.hosted_by}</span>
            </div>
          )}

          {event.description && (
            <div className="rich-text" style={{ marginTop: 16, marginBottom: 0 }}>
              {renderRichBody(event.description)}
            </div>
          )}

          {(event.attachments ?? []).length > 0 && (() => {
            const imageAtts = (event.attachments ?? []).filter((a) => isImageFile(a.name));
            const fileAtts = (event.attachments ?? []).filter((a) => !isImageFile(a.name));
            return (
              <>
                {imageAtts.length > 0 && (
                  <div className="notice-photo-grid" style={{ marginTop: 12 }}>
                    {imageAtts.map((a) => (
                      <button
                        key={a.path}
                        type="button"
                        className="notice-photo-thumb"
                        onClick={() => onZoom(posterUrl(a.path))}
                      >
                        <img src={posterUrl(a.path)} alt={a.name} loading="lazy" />
                      </button>
                    ))}
                  </div>
                )}
                {fileAtts.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
                    {fileAtts.map((a) => (
                      <span
                        key={a.path}
                        className="link-action"
                        role="button"
                        tabIndex={0}
                        onClick={() => window.open(posterUrl(a.path), "_blank", "noopener,noreferrer")}
                        style={{ display: "inline-block", fontWeight: 600, fontSize: "0.85rem" }}
                      >
                        📎 {a.name}
                      </span>
                    ))}
                  </div>
                )}
              </>
            );
          })()}

          {event.rsvp_enabled && event.capacity != null && (
            <div style={{ marginTop: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.78rem", marginBottom: 6 }}>
                <span className="stat-meta">Spots filled</span>
                <span className="stat-meta">{rsvpLoading ? "…" : `${occupiedSpots} / ${event.capacity}`}</span>
              </div>
              <div className="ticket-spots-bar">
                <div className={`ticket-spots-fill${spotsFull ? " full" : ""}`} style={{ width: `${spotsPct}%` }} />
              </div>
            </div>
          )}

          {event.rsvp_enabled && !rsvpLoading && (goingNames.length > 0 || waitlistNames.length > 0) && (
            <div style={{ marginTop: 12 }}>
              {goingNames.length > 0 && (
                <p className="stat-meta" style={{ marginBottom: waitlistNames.length > 0 ? 4 : 0 }}>
                  <strong style={{ color: "var(--navy-700)" }}>
                    {/* Headcount, not RSVP count (2026-09-10, Ben's request)
                        — a +1 guest now counts toward this number, same
                        occupiedSpots accounting already used for the
                        capacity bar above, so the two numbers never
                        disagree. */}
                    Going ({occupiedSpots}):
                  </strong>{" "}
                  {goingNames.join(", ")}
                </p>
              )}
              {waitlistNames.length > 0 && (
                <p className="stat-meta" style={{ marginBottom: 0 }}>
                  <strong style={{ color: "var(--navy-700)" }}>
                    Waitlist ({waitlistNames.length}):
                  </strong>{" "}
                  {waitlistNames.join(", ")}
                </p>
              )}
            </div>
          )}

          {isAdmin && event.rsvp_enabled && !rsvpLoading && (
            <div style={{ marginTop: 12, border: "1px solid var(--border)", borderRadius: 10, overflow: "hidden" }}>
              <button
                type="button"
                onClick={() => setManageOpen((o) => !o)}
                style={{
                  width: "100%",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  background: "transparent",
                  color: "var(--navy-700)",
                  border: "none",
                  borderRadius: 0,
                  padding: "10px 12px",
                  margin: 0,
                  fontWeight: 700,
                  fontSize: "0.88rem",
                  cursor: "pointer",
                }}
              >
                <span>Manage attendees ({(rsvpRows ?? []).length})</span>
                <span aria-hidden="true">{manageOpen ? "▲" : "▼"}</span>
              </button>
              {manageOpen && (
            <div style={{ padding: "0 12px 10px", borderTop: "1px solid var(--border)" }}>
              <div style={{ maxHeight: "32vh", overflowY: "auto", margin: "6px 0", paddingRight: 4 }}>
              {(rsvpRows ?? []).length === 0 && <p className="stat-meta" style={{ margin: "0 0 6px" }}>No one has RSVP'd yet.</p>}
              {[...(rsvpRows ?? [])]
                .sort((a, b) => (a.players?.display_name ?? "").localeCompare(b.players?.display_name ?? ""))
                .map((r) => {
                  const nm = r.players?.display_name ?? "Unknown";
                  return (
                    <div
                      key={r.player_id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "6px 0",
                        fontSize: "0.85rem",
                        borderBottom: "1px solid var(--border)",
                      }}
                    >
                      <span style={{ flex: 1, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {nm}
                        {r.plus_one ? " +1" : ""}
                        {r.status === "waitlist" ? " (waitlist)" : ""}
                      </span>
                      {event.allow_plus_one && (
                        <button
                          disabled={rsvpSaving}
                          onClick={() => adminTogglePlusOne(r.player_id, r.plus_one)}
                          style={{ ...attendeeBtn, color: "var(--navy-500)" }}
                        >
                          {r.plus_one ? "− +1" : "+ 1"}
                        </button>
                      )}
                      <button
                        disabled={rsvpSaving}
                        onClick={() => adminRemove(r.player_id, nm)}
                        style={{ ...attendeeBtn, color: "var(--danger)" }}
                      >
                        Remove
                      </button>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <select value={addPlayerId} onChange={(e) => setAddPlayerId(e.target.value)} style={{ flex: 1, minWidth: 0, marginTop: 0 }}>
                  <option value="">Add a player…</option>
                  {allPlayers
                    .filter((p) => !(rsvpRows ?? []).some((r) => r.player_id === p.id))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.display_name}
                      </option>
                    ))}
                </select>
                <button disabled={rsvpSaving || !addPlayerId} onClick={adminAdd} style={{ marginTop: 0, width: "auto", flexShrink: 0 }}>
                  Add
                </button>
              </div>
            </div>
              )}
            </div>
          )}

          {event.rsvp_enabled && rsvpError && (
            <p className="error" style={{ marginTop: 10 }}>
              {rsvpError}
            </p>
          )}

          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            {!event.rsvp_enabled ? null : myStatus ? (
              <>
                <p style={{ margin: 0, fontWeight: 600, color: "var(--navy-700)" }}>
                  {myStatus === "going" ? "You're in ✓" : "You're on the waitlist"}
                  {myPlusOne ? " (+1 guest)" : ""}
                </p>
                <button
                  disabled={rsvpSaving}
                  onClick={handleCancelRsvp}
                  style={{ background: "transparent", color: "var(--danger)", border: "1px solid var(--border)" }}
                >
                  {rsvpSaving ? "…" : "Cancel"}
                </button>
              </>
            ) : event.capacity != null && spotsFull && !event.waitlist_enabled ? (
              <button disabled style={{ background: "var(--border)", color: "var(--text-muted)" }}>
                Fully booked
              </button>
            ) : (
              <>
                {event.allow_plus_one && (
                  // Bumped up from a plain small checkbox label (2026-09-08,
                  // Ben: "a little more obvious") — bigger checkbox, bolder
                  // orange text, and a light tinted box around it so it reads
                  // as a real option next to the RSVP button rather than
                  // fine print easy to miss.
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      fontSize: "0.95rem",
                      fontWeight: 700,
                      color: "var(--orange-600)",
                      background: "var(--orange-100)",
                      border: "1px solid var(--orange-500)",
                      borderRadius: 8,
                      padding: "8px 12px",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={wantsPlusOne}
                      onChange={(e) => setWantsPlusOne(e.target.checked)}
                      style={{ width: 18, height: 18, flexShrink: 0 }}
                    />
                    🙋 Bring a +1 (guest)
                  </label>
                )}
                <button disabled={rsvpLoading || rsvpSaving} onClick={handleRsvp}>
                  {rsvpSaving ? "…" : wouldWaitlist ? "Join waitlist" : "I'm in"}
                </button>
              </>
            )}

            {event.external_url && (
              <button className="btn-sky" onClick={() => window.open(event.external_url!, "_blank", "noopener,noreferrer")}>
                More info ↗
              </button>
            )}

            {isAdmin && (
              <div style={{ display: "flex", gap: 14, marginTop: 4 }}>
                <span className="link-action" role="button" tabIndex={0} onClick={onEdit} style={{ fontSize: "0.78rem" }}>
                  Edit
                </span>
                <span
                  className="link-action"
                  role="button"
                  tabIndex={0}
                  onClick={onDelete}
                  style={{ fontSize: "0.78rem", color: "var(--danger)" }}
                >
                  Remove
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// How many events to show per section before a "Show more" button appears
// — keeps the page from growing indefinitely as events pile up over time.
const PAGE_SIZE = 6;

// How long an event stays visible (in both Upcoming and Past) after it
// starts, before it's hidden from the app entirely. The row itself isn't
// deleted — it just stops being shown — so nothing is ever lost.
const VISIBLE_WINDOW_MS = 24 * 60 * 60 * 1000;

const EVENTS_DRAFT_KEY = "sideline-draft-event";
const EMPTY_DRAFT = {
  showForm: "",
  editingId: "",
  title: "",
  description: "",
  eventDate: "",
  eventTime: "",
  location: "",
  format: "",
  hostedBy: "",
  externalUrl: "",
  capacity: "",
  waitlistEnabled: "",
  // Defaults off — most events don't need it; an admin opts in per event
  // (2026-09-08, Ben's request: "an additional 'Bring a +1' button").
  allowPlusOne: "",
  posterPlaceholder: "",
  // Defaults on, so existing behaviour (every event gets an "I'm in"
  // button) doesn't change unless an admin deliberately turns it off.
  rsvpEnabled: "1",
  // Defaults off — weather doesn't apply to every event (indoor socials,
  // announcements, etc.), so an admin opts in rather than out.
  weatherEnabled: "",
  // Defaults off — a "save the date" admins can plant on the calendar
  // without regular members seeing it at all (RLS-enforced, see types.ts).
  isPrivate: "",
};

// Club-wide calendar subscription (2026-11-02, Ben's request). The feed only
// ever contains public events — private "save the date" events are excluded
// server-side by the calendar-feed edge function. The link carries a secret
// token (admins can rotate it) because calendar apps can't sign in.
function CalendarSubscribeCard({ isAdmin }: { isAdmin: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [token, setToken] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    supabase.rpc("get_calendar_feed_token").then(({ data }) => {
      if (!cancelled && typeof data === "string") setToken(data);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!token) return null;

  const base = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/calendar-feed?token=${token}`;
  const webcalUrl = base.replace(/^https?:/, "webcal:");

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(base);
      toast.success("Calendar link copied — paste it into your calendar app's \"subscribe from URL\".");
    } catch {
      toast.error("Couldn't copy automatically — long-press or select the link to copy it.");
    }
  }

  async function rotate() {
    if (
      !(await confirm(
        "Create a new calendar link? Anyone subscribed with the old link will stop receiving updates and will need to subscribe again with the new one.",
        { danger: true }
      ))
    ) {
      return;
    }
    setBusy(true);
    const { data, error } = await supabase.rpc("rotate_calendar_feed_token");
    setBusy(false);
    if (error || typeof data !== "string") {
      toast.error("Couldn't create a new link.");
      return;
    }
    setToken(data);
    toast.success("New calendar link created.");
  }

  const btn = { flex: "1 1 140px", marginTop: 0, padding: "8px", fontSize: "0.85rem" } as const;
  const ghost = { ...btn, background: "transparent", color: "var(--navy-500)", border: "1px solid var(--border)" } as const;

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <h2 style={{ margin: 0 }}>Add to your calendar</h2>
        <span
          className="link-action"
          role="button"
          tabIndex={0}
          onClick={() => setOpen((o) => !o)}
          style={{ fontSize: "0.85rem" }}
        >
          {open ? "Hide" : "Show"}
        </span>
      </div>
      {open && (
        <>
          <p className="stat-meta" style={{ marginTop: 8 }}>
            Subscribe once and the club's events stay up to date in your own calendar automatically. Only public
            events are included. Apple and Outlook refresh every few hours; Google Calendar can take up to a day.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <a href={webcalUrl} style={{ flex: "1 1 140px", textDecoration: "none" }}>
              <button style={{ ...btn, width: "100%" }}>Subscribe</button>
            </a>
            <button onClick={copyLink} style={ghost}>
              Copy link
            </button>
            <a href={`${base}&download=1`} style={{ flex: "1 1 140px", textDecoration: "none" }}>
              <button style={{ ...ghost, width: "100%" }}>Download .ics</button>
            </a>
          </div>
          <p className="stat-meta" style={{ marginTop: 8 }}>
            On Google Calendar: Other calendars → From URL → paste the copied link. Downloading the file gives a
            one-off copy that won't update.
          </p>
          {isAdmin && (
            <span
              className="link-action"
              role="button"
              tabIndex={0}
              onClick={() => !busy && rotate()}
              style={{ fontSize: "0.78rem" }}
            >
              Create a new link (admins)
            </span>
          )}
        </>
      )}
    </div>
  );
}

export default function Events({
  isAdmin,
  playerId,
  openEventId = null,
  onOpenEventHandled,
}: {
  isAdmin: boolean;
  playerId: string;
  // When set (from the Home "Next club event" card), the matching event's
  // details popup opens as soon as the list has loaded.
  openEventId?: string | null;
  onOpenEventHandled?: () => void;
}) {
  const confirm = useConfirm();
  const toast = useToast();
  const [events, setEvents] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Draft-persisted admin form fields — survives the Android "Choose a
  // file" tab reload and a backgrounded-tab discard on Safari/Chrome, same
  // fix as Notices and FAQ (see useDraft.ts). File objects can't be
  // persisted this way, so posterFile/existingPosterPath/removePoster are
  // kept as ordinary state below instead.
  const [draft, setDraft, clearDraft] = useDraft(EVENTS_DRAFT_KEY, EMPTY_DRAFT);
  const showForm = draft.showForm === "1";
  const editingId = draft.editingId || null;

  // Same "form opened off-screen with no visual cue" mobile fix as
  // Notices.tsx's admin form — see the comment there.
  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showForm) {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [showForm]);

  // Description formatting toolbar (2026-11-30, Ben's request) — same
  // bold/italic/underline/list helpers as the News editor (Notices.tsx).
  const descRef = useRef<HTMLTextAreaElement>(null);
  function wrapDescSelection(marker: string) {
    const el = descRef.current;
    if (!el) return;
    const value = draft.description;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const selected = value.slice(start, end);
    const next = value.slice(0, start) + marker + selected + marker + value.slice(end);
    setDraft((d) => ({ ...d, description: next }));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + marker.length, start + marker.length + selected.length);
    });
  }
  function insertDescList() {
    const el = descRef.current;
    if (!el) return;
    const value = draft.description;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const template = "- Item 1\n- Item 2\n- Item 3";
    const prefix = start > 0 && value[start - 1] !== "\n" ? "\n" : "";
    const next = value.slice(0, start) + prefix + template + value.slice(end);
    setDraft((d) => ({ ...d, description: next }));
    requestAnimationFrame(() => {
      el.focus();
      const s = start + prefix.length;
      el.setSelectionRange(s, s + template.length);
    });
  }

  const [posterFile, setPosterFile] = useState<File | null>(null);
  const [existingPosterPath, setExistingPosterPath] = useState<string | null>(null);
  const [removePoster, setRemovePoster] = useState(false);
  // File/photo attachments (2026-09-07, Ben's request) — same "existing +
  // marked for removal + newly chosen" pattern as poster above, and as
  // Notices.tsx's attachments (see that file's own comment on why removal
  // is deferred to save time rather than immediate).
  const [existingAttachments, setExistingAttachments] = useState<NoticeAttachment[]>([]);
  const [removedAttachmentPaths, setRemovedAttachmentPaths] = useState<Set<string>>(new Set());
  const [newAttachmentFiles, setNewAttachmentFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [ticketEvent, setTicketEvent] = useState<EventRow | null>(null);

  // Poster zoom is rendered inline below (not its own component instance,
  // unlike the ticket modal which locks scroll itself) — see
  // useBodyScrollLock for why this is needed on mobile.
  useBodyScrollLock(!!lightboxUrl);

  // Category filter — "category" here is just whatever's been typed into
  // an event's Format field, so the options are built from whatever's
  // actually in use rather than a fixed list. Derived from the full,
  // unfiltered `events` so the dropdown doesn't lose options once one's
  // selected.
  const [categoryFilter, setCategoryFilter] = useState("");
  const categories = useMemo(
    () =>
      Array.from(new Set(events.map((e) => e.format).filter((f): f is string => !!f))).sort((a, b) =>
        a.localeCompare(b)
      ),
    [events]
  );
  const filteredEvents = useMemo(
    () => (categoryFilter ? events.filter((e) => e.format === categoryFilter) : events),
    [events, categoryFilter]
  );

  // Upcoming and Past are paginated separately, since they're really two
  // different lists shown in one place.
  const [visibleUpcoming, setVisibleUpcoming] = useState(PAGE_SIZE);
  const [visiblePast, setVisiblePast] = useState(PAGE_SIZE);

  function load() {
    setLoading(true);
    supabase
      .from("events")
      .select("*")
      // Sorts by date first, then by time of day within the same date —
      // previously two events on the same day could show in the wrong
      // order because only the date was used for sorting. Events with no
      // time set (treated as "all day") sort before timed ones.
      .order("event_date", { ascending: true })
      .order("event_time", { ascending: true, nullsFirst: true })
      .then(({ data, error }) => {
        if (error) setError(error.message);
        // "View as player" preview (isAdmin=false) hides private events too —
        // the database still returns them to a real admin account.
        else setEvents(((data ?? []) as EventRow[]).filter((e) => isAdmin || !e.is_private));
        setLoading(false);
        setVisibleUpcoming(PAGE_SIZE);
        setVisiblePast(PAGE_SIZE);
      });
  }

  useEffect(load, [isAdmin]);

  useEffect(() => {
    if (!openEventId || loading) return;
    const ev = events.find((e) => e.id === openEventId);
    if (ev) setTicketEvent(ev);
    onOpenEventHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openEventId, loading, events]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setLightboxUrl(null);
        setTicketEvent(null);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // If a reload happens mid-edit (the whole point of the draft persisting
  // through it), existingPosterPath can't have survived — it's File-bucket
  // state, not draft state. Re-derive it from the matching event once the
  // list has loaded, same pattern as Notices.tsx's attachment restore.
  useEffect(() => {
    if (!editingId || events.length === 0) return;
    const ev = events.find((e) => e.id === editingId);
    if (ev) {
      setExistingPosterPath(ev.poster_path);
      setExistingAttachments(ev.attachments ?? []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, events]);

  function closeForm() {
    clearDraft();
    setExistingPosterPath(null);
    setPosterFile(null);
    setRemovePoster(false);
    setExistingAttachments([]);
    setRemovedAttachmentPaths(new Set());
    setNewAttachmentFiles([]);
    setSaveError(null);
  }

  function openCreateForm() {
    setDraft({ ...EMPTY_DRAFT, showForm: "1" });
    setExistingPosterPath(null);
    setPosterFile(null);
    setRemovePoster(false);
    setExistingAttachments([]);
    setRemovedAttachmentPaths(new Set());
    setNewAttachmentFiles([]);
    setSaveError(null);
  }

  function openEditForm(e: EventRow) {
    setDraft({
      showForm: "1",
      editingId: e.id,
      title: e.title,
      description: e.description ?? "",
      eventDate: e.event_date,
      eventTime: e.event_time ?? "",
      location: e.location ?? "",
      format: e.format ?? "",
      hostedBy: e.hosted_by ?? "",
      externalUrl: e.external_url ?? "",
      capacity: e.capacity != null ? String(e.capacity) : "",
      waitlistEnabled: e.waitlist_enabled ? "1" : "",
      allowPlusOne: e.allow_plus_one ? "1" : "",
      posterPlaceholder: e.poster_placeholder ?? "",
      rsvpEnabled: e.rsvp_enabled ? "1" : "",
      weatherEnabled: e.weather_enabled ? "1" : "",
      isPrivate: e.is_private ? "1" : "",
    });
    setExistingPosterPath(e.poster_path);
    setPosterFile(null);
    setRemovePoster(false);
    setExistingAttachments(e.attachments ?? []);
    setRemovedAttachmentPaths(new Set());
    setNewAttachmentFiles([]);
    setSaveError(null);
  }

  function handleAttachmentFilesChosen(ev: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(ev.target.files ?? []);
    setNewAttachmentFiles((prev) => [...prev, ...chosen]);
    // Reset so choosing the same file again later still fires a change event.
    ev.target.value = "";
  }

  function toggleRemoveExistingAttachment(path: string) {
    setRemovedAttachmentPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function removeNewAttachment(index: number) {
    setNewAttachmentFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function handlePosterChange(ev: ChangeEvent<HTMLInputElement>) {
    const file = ev.target.files?.[0];
    if (file) {
      setPosterFile(file);
      setRemovePoster(false);
    }
  }

  async function handleSave() {
    if (!draft.title.trim() || !draft.eventDate) return;
    setSaving(true);
    setSaveError(null);

    const payload = {
      title: draft.title.trim(),
      description: draft.description.trim() || null,
      event_date: draft.eventDate,
      event_time: draft.eventTime || null,
      location: draft.location.trim() || null,
      format: draft.format.trim() || null,
      hosted_by: draft.hostedBy.trim() || null,
      external_url: draft.externalUrl.trim() || null,
      capacity: draft.capacity.trim() ? Number(draft.capacity) : null,
      waitlist_enabled: draft.waitlistEnabled === "1",
      allow_plus_one: draft.allowPlusOne === "1",
      poster_placeholder: (draft.posterPlaceholder || null) as EventPosterPlaceholder | null,
      rsvp_enabled: draft.rsvpEnabled === "1",
      weather_enabled: draft.weatherEnabled === "1",
      is_private: draft.isPrivate === "1",
    };

    let eventId = editingId;

    if (editingId) {
      const { error } = await supabase.from("events").update(payload).eq("id", editingId);
      if (error) {
        setSaveError(error.message);
        setSaving(false);
        return;
      }
    } else {
      const { data: userData } = await supabase.auth.getUser();
      const { data: inserted, error } = await supabase
        .from("events")
        .insert({ ...payload, created_by: userData?.user?.id ?? null })
        .select("id")
        .single();
      if (error || !inserted) {
        setSaveError(error?.message ?? "Couldn't create the event.");
        setSaving(false);
        return;
      }
      eventId = inserted.id;
    }

    if (posterFile && eventId) {
      // Downscaled before upload (2026-08-29 bugfix) — this was uploading
      // the original full-resolution photo untouched; posters get fetched
      // by every member who opens the event, so an uncompressed multi-MB
      // photo here was part of what tipped Supabase's Fair Use Policy
      // bandwidth threshold. See imageCompress.ts / Profile.tsx's avatar
      // upload for the other two places this same gap existed.
      let compressedPoster: File;
      try {
        compressedPoster = await compressImageFile(posterFile);
      } catch (err) {
        setSaveError(`Event saved, but the poster couldn't be uploaded: ${err instanceof Error ? err.message : "unknown error"}`);
        setSaving(false);
        load();
        return;
      }
      const ext = compressedPoster.name.split(".").pop() || "jpg";
      // A fresh, unique path per upload — rather than always overwriting
      // events/<id>/poster.<ext> — so the image gets a new URL every time
      // a poster is replaced. The old scheme reused the same URL for every
      // replacement, so browsers kept showing the cached original even
      // though the file underneath had changed. Found and fixed 2026-08-14.
      const path = `events/${eventId}/poster-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error: uploadError } = await supabase.storage.from("notices").upload(path, compressedPoster, { cacheControl: "31536000" });
      if (uploadError) {
        setSaveError(`Event saved, but the poster failed to upload: ${uploadError.message}`);
        setSaving(false);
        load();
        return;
      }
      await supabase.from("events").update({ poster_path: path }).eq("id", eventId);
      // Clean up the old file now that the new one is safely in place —
      // otherwise every replacement leaves an orphaned image in storage.
      if (existingPosterPath && existingPosterPath !== path) {
        await supabase.storage.from("notices").remove([existingPosterPath]);
      }
    } else if (removePoster && eventId) {
      await supabase.from("events").update({ poster_path: null }).eq("id", eventId);
      if (existingPosterPath) {
        await supabase.storage.from("notices").remove([existingPosterPath]);
      }
    }

    // Attachments — uploaded after the event row exists so the storage path
    // can be scoped under the event's own id, same pattern as the poster
    // above. New files are compressed if they're images (same reasoning as
    // the poster: these get fetched by every member who opens the event).
    if (eventId && (newAttachmentFiles.length > 0 || removedAttachmentPaths.size > 0)) {
      const uploaded: NoticeAttachment[] = [];
      for (const f of newAttachmentFiles) {
        let toUpload: File = f;
        if (isImageFile(f.name)) {
          try {
            toUpload = await compressImageFile(f);
          } catch (err) {
            setSaveError(
              `Event saved, but one attachment couldn't be processed: ${err instanceof Error ? err.message : "unknown error"}`
            );
            setSaving(false);
            load();
            return;
          }
        }
        const ext = toUpload.name.split(".").pop() || "dat";
        const path = `events/${eventId}/attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const { error: uploadError } = await supabase.storage
          .from("notices")
          .upload(path, toUpload, { cacheControl: "31536000" });
        if (uploadError) {
          setSaveError(`Event saved, but an attachment failed to upload: ${uploadError.message}`);
          setSaving(false);
          load();
          return;
        }
        uploaded.push({ path, name: f.name });
      }

      const keptExisting = existingAttachments.filter((a) => !removedAttachmentPaths.has(a.path));
      const attachments = [...keptExisting, ...uploaded];
      await supabase.from("events").update({ attachments }).eq("id", eventId);

      const toRemove = existingAttachments.filter((a) => removedAttachmentPaths.has(a.path)).map((a) => a.path);
      if (toRemove.length > 0) {
        await supabase.storage.from("notices").remove(toRemove);
      }
    }

    closeForm();
    setSaving(false);
    load();
    toast.success(editingId ? "Event updated" : "Event posted");
  }

  async function handleDelete(id: string) {
    if (!(await confirm("Remove this event?", { danger: true }))) return;
    const { error } = await supabase.from("events").delete().eq("id", id);
    if (error) {
      toast.error(`Couldn't delete: ${error.message}`);
      return;
    }
    load();
  }

  if (loading) return <PageLoading label="Loading events…" />;
  if (error) return <p className="error">{error}</p>;

  const now = new Date();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Events more than 24 hours past their start time are hidden from the
  // app entirely — the row stays in the database (nothing is deleted),
  // it just doesn't show in either Upcoming or Past any more.
  const visibleEvents = filteredEvents.filter((e) => now.getTime() - eventStart(e).getTime() < VISIBLE_WINDOW_MS);

  const upcoming = visibleEvents.filter((e) => {
    const [y, m, d] = e.event_date.split("-").map(Number);
    return new Date(y, m - 1, d) >= today;
  });
  const past = visibleEvents.filter((e) => !upcoming.includes(e));

  const hasRealPoster = (existingPosterPath && !removePoster) || !!posterFile;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h1 style={{ marginBottom: 0 }}>Events</h1>
        {isAdmin && (
          <button
            style={{ marginTop: 0, width: "auto", padding: "8px 16px" }}
            onClick={() => (showForm ? closeForm() : openCreateForm())}
          >
            {showForm ? "Cancel" : "Add event"}
          </button>
        )}
      </div>

      {categories.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <label>Filter by category</label>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="">All events</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      )}

      {isAdmin && showForm && (
        <div ref={formRef} className="card" style={{ marginTop: 16 }}>
          <label style={{ marginTop: 0 }}>Title</label>
          <input
            type="text"
            value={draft.title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            placeholder="e.g. Club dinner, Saturday round robin"
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label>Date</label>
          <input
            type="date"
            value={draft.eventDate}
            onChange={(e) => setDraft((d) => ({ ...d, eventDate: e.target.value }))}
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label>Time (optional)</label>
          <input
            type="time"
            value={draft.eventTime}
            onChange={(e) => setDraft((d) => ({ ...d, eventTime: e.target.value }))}
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label>Location (optional)</label>
          <input
            type="text"
            value={draft.location}
            onChange={(e) => setDraft((d) => ({ ...d, location: e.target.value }))}
            placeholder="e.g. The clubhouse"
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label>Format (optional)</label>
          <input
            type="text"
            list="event-format-options"
            value={draft.format}
            onChange={(e) => setDraft((d) => ({ ...d, format: e.target.value }))}
            placeholder="e.g. Competition, Social, Trivia Night"
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />
          <datalist id="event-format-options">
            <option value="Competition" />
            <option value="Social" />
            <option value="Trivia Night" />
            <option value="Ladder" />
            <option value="Tournament" />
            <option value="Coaching" />
            <option value="Round Robin" />
          </datalist>

          <label>Hosted by (optional)</label>
          <input
            type="text"
            value={draft.hostedBy}
            onChange={(e) => setDraft((d) => ({ ...d, hostedBy: e.target.value }))}
            placeholder="e.g. Committee, Coach Sam"
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label>External link (optional)</label>
          <input
            type="url"
            value={draft.externalUrl}
            onChange={(e) => setDraft((d) => ({ ...d, externalUrl: e.target.value }))}
            placeholder="e.g. a sign-up form or entry page"
            style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
          />

          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              checked={draft.rsvpEnabled === "1"}
              onChange={(e) => setDraft((d) => ({ ...d, rsvpEnabled: e.target.checked ? "1" : "" }))}
              style={{ width: "auto" }}
            />
            Show an "I'm in" RSVP button
          </label>
          <p className="stat-meta" style={{ marginTop: 2 }}>
            Turn this off for events where attendance isn't tracked (e.g. a general announcement).
          </p>

          <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
            <input
              type="checkbox"
              checked={draft.weatherEnabled === "1"}
              onChange={(e) => setDraft((d) => ({ ...d, weatherEnabled: e.target.checked ? "1" : "" }))}
              style={{ width: "auto" }}
            />
            Show a weather forecast on this event
          </label>
          <p className="stat-meta" style={{ marginTop: 2 }}>
            For the club's own courts — turn on for outdoor sessions, leave off for indoor/social events where it
            doesn't apply. Only shows once the forecast is available (within about 16 days of the event).
          </p>

          {draft.rsvpEnabled === "1" && (
            <>
              <label>Capacity (optional)</label>
              <input
                type="number"
                min={1}
                value={draft.capacity}
                onChange={(e) => setDraft((d) => ({ ...d, capacity: e.target.value }))}
                placeholder="Leave blank for no limit"
                style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
              />

              {draft.capacity.trim() && (
                <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                  <input
                    type="checkbox"
                    checked={draft.waitlistEnabled === "1"}
                    onChange={(e) => setDraft((d) => ({ ...d, waitlistEnabled: e.target.checked ? "1" : "" }))}
                    style={{ width: "auto" }}
                  />
                  Allow a waitlist once full
                </label>
              )}

              <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                <input
                  type="checkbox"
                  checked={draft.allowPlusOne === "1"}
                  onChange={(e) => setDraft((d) => ({ ...d, allowPlusOne: e.target.checked ? "1" : "" }))}
                  style={{ width: "auto" }}
                />
                Allow a +1 (bring a friend)
              </label>
              <p className="stat-meta" style={{ marginTop: 2 }}>
                Adds a "Bring a +1" option when members RSVP. A +1 counts as 2 spots against capacity above.
              </p>
            </>
          )}

          <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
            <input
              type="checkbox"
              checked={draft.isPrivate === "1"}
              onChange={(e) => setDraft((d) => ({ ...d, isPrivate: e.target.checked ? "1" : "" }))}
              style={{ width: "auto" }}
            />
            🔒 Keep post private (admins only)
          </label>
          <p className="stat-meta" style={{ marginTop: 2 }}>
            A "save the date" only admins can see — hidden from the calendar, Upcoming/Past lists, and search for
            everyone else.
          </p>

          <label>Description (optional)</label>
          <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
            <button
              type="button"
              onClick={() => wrapDescSelection("**")}
              title="Bold"
              style={{ width: "auto", marginTop: 0, padding: "4px 12px", fontWeight: 700 }}
            >
              B
            </button>
            <button
              type="button"
              onClick={() => wrapDescSelection("*")}
              title="Italic"
              style={{ width: "auto", marginTop: 0, padding: "4px 12px", fontStyle: "italic" }}
            >
              i
            </button>
            <button
              type="button"
              onClick={() => wrapDescSelection("__")}
              title="Underline"
              style={{ width: "auto", marginTop: 0, padding: "4px 12px", textDecoration: "underline" }}
            >
              U
            </button>
            <button
              type="button"
              onClick={insertDescList}
              title="Insert bulleted list"
              style={{ width: "auto", marginTop: 0, padding: "4px 12px" }}
            >
              List
            </button>
          </div>
          <textarea
            ref={descRef}
            value={draft.description}
            onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
            rows={6}
            style={{
              width: "100%",
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid var(--border)",
              fontFamily: "inherit",
              fontSize: "1rem",
              resize: "vertical",
            }}
          />

          <label>Poster image (optional)</label>
          {existingPosterPath && !removePoster && !posterFile && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
              <img
                src={posterUrl(existingPosterPath)}
                alt=""
                style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 8, border: "1px solid var(--border)" }}
              />
              <span className="link-action" role="button" tabIndex={0} onClick={() => setRemovePoster(true)}>
                Remove poster
              </span>
            </div>
          )}
          {posterFile && <p className="stat-meta" style={{ marginTop: 0 }}>Selected: {posterFile.name}</p>}
          <input type="file" accept="image/*" onChange={handlePosterChange} />

          {!hasRealPoster && (
            <>
              <label>Placeholder (until a poster's added)</label>
              <select
                value={draft.posterPlaceholder}
                onChange={(e) => setDraft((d) => ({ ...d, posterPlaceholder: e.target.value }))}
                style={{ width: "100%", padding: "10px 12px", borderRadius: 8, border: "1px solid var(--border)" }}
              >
                <option value="">No placeholder (plain calendar icon)</option>
                <option value="trophy">🏆 Trophy — competition</option>
                <option value="social">🍷 Wine glass — social</option>
              </select>
            </>
          )}

          <label>Photo attachment (optional)</label>
          <input type="file" accept="image/*" multiple onChange={handleAttachmentFilesChosen} />
          <p className="stat-meta" style={{ marginTop: 4 }}>
            Opens your phone's Photos/Gallery — add as many as you like. Separate from the poster image above,
            which is just the header banner.
          </p>

          <label>File attachment (optional)</label>
          <input type="file" multiple onChange={handleAttachmentFilesChosen} />
          <p className="stat-meta" style={{ marginTop: 4 }}>
            For non-photo files (team sheets, rules, PDFs, etc.).
          </p>

          {existingAttachments.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
              {existingAttachments.map((a) => {
                const removed = removedAttachmentPaths.has(a.path);
                return (
                  <div
                    key={a.path}
                    style={{
                      opacity: removed ? 0.45 : 1,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      padding: "4px 8px",
                      fontSize: "0.78rem",
                    }}
                  >
                    <span>
                      {isImageFile(a.name) ? "🖼️" : "📎"} {a.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleRemoveExistingAttachment(a.path)}
                      style={{
                        marginTop: 0,
                        width: "auto",
                        padding: "2px 6px",
                        fontSize: "0.7rem",
                        background: "transparent",
                        color: removed ? "var(--success)" : "var(--danger)",
                      }}
                    >
                      {removed ? "Undo" : "Remove"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {newAttachmentFiles.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
              {newAttachmentFiles.map((f, i) => (
                <div
                  key={`${f.name}-${i}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: "4px 8px",
                    fontSize: "0.78rem",
                  }}
                >
                  <span>
                    {isImageFile(f.name) ? "🖼️" : "📎"} {f.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeNewAttachment(i)}
                    style={{
                      marginTop: 0,
                      width: "auto",
                      padding: "2px 6px",
                      fontSize: "0.7rem",
                      background: "transparent",
                      color: "var(--danger)",
                    }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          {saveError && <p className="error">{saveError}</p>}

          <button disabled={saving || !draft.title.trim() || !draft.eventDate} onClick={handleSave}>
            {saving ? "Saving…" : editingId ? "Save changes" : "Create event"}
          </button>
        </div>
      )}

      <MonthCalendar events={filteredEvents} selectedDate={selectedDate} onSelectDate={(d) => setSelectedDate(d)} />

      {selectedDate && (
        <div className="card" style={{ marginTop: 16, border: "1.5px solid var(--orange-600)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
            <h2 style={{ marginBottom: 8 }}>{formatEventDate(selectedDate)}</h2>
            <span
              className="link-action"
              role="button"
              tabIndex={0}
              onClick={() => setSelectedDate(null)}
              style={{ fontSize: "0.78rem" }}
            >
              Close
            </span>
          </div>
          {filteredEvents
            .filter((e) => e.event_date === selectedDate)
            .map((e) => (
              <EventRowCard
                key={e.id}
                event={e}
                isAdmin={isAdmin}
                onOpen={() => setTicketEvent(e)}
                onEdit={() => openEditForm(e)}
                onDelete={() => handleDelete(e.id)}
              />
            ))}
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <h2>Upcoming</h2>
        {upcoming.length === 0 && <p className="stat-meta">No upcoming events yet.</p>}
        {upcoming.slice(0, visibleUpcoming).map((e) => (
          <EventRowCard
            key={e.id}
            event={e}
            isAdmin={isAdmin}
            onOpen={() => setTicketEvent(e)}
            onEdit={() => openEditForm(e)}
            onDelete={() => handleDelete(e.id)}
          />
        ))}
        <ShowMoreLess
          hasMore={upcoming.length > visibleUpcoming}
          expanded={visibleUpcoming > PAGE_SIZE}
          moreCount={upcoming.length - visibleUpcoming}
          onShowMore={() => setVisibleUpcoming((c) => c + PAGE_SIZE)}
          onShowLess={() => setVisibleUpcoming(PAGE_SIZE)}
        />
      </div>

      <CalendarSubscribeCard isAdmin={isAdmin} />

      {past.length > 0 && (
        <div className="card">
          <h2>Past</h2>
          {past.slice(0, visiblePast).map((e) => (
            <EventRowCard
              key={e.id}
              event={e}
              isAdmin={isAdmin}
              compact
              onOpen={() => setTicketEvent(e)}
              onEdit={() => openEditForm(e)}
              onDelete={() => handleDelete(e.id)}
            />
          ))}
          <ShowMoreLess
            hasMore={past.length > visiblePast}
            expanded={visiblePast > PAGE_SIZE}
            moreCount={past.length - visiblePast}
            onShowMore={() => setVisiblePast((c) => c + PAGE_SIZE)}
            onShowLess={() => setVisiblePast(PAGE_SIZE)}
          />
        </div>
      )}

      {ticketEvent && (
        <EventTicketModal
          event={ticketEvent}
          isAdmin={isAdmin}
          playerId={playerId}
          onClose={() => setTicketEvent(null)}
          onZoom={(url) => setLightboxUrl(url)}
          onEdit={() => {
            const e = ticketEvent;
            setTicketEvent(null);
            openEditForm(e);
          }}
          onDelete={() => {
            const id = ticketEvent.id;
            setTicketEvent(null);
            handleDelete(id);
          }}
        />
      )}

      {lightboxUrl && (
        <div className="lightbox-overlay" onClick={() => setLightboxUrl(null)}>
          <img src={lightboxUrl} alt="" className="lightbox-image" onClick={(ev) => ev.stopPropagation()} />
          <button className="lightbox-close" onClick={() => setLightboxUrl(null)} aria-label="Close">
            ×
          </button>
        </div>
      )}
    </div>
  );
}
