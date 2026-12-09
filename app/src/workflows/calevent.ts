// Calendar event (trigger.calendar): pure helpers for the inspector and the canvas summary. Mirrors
// backend/brain2/workflows/calevent.py: data {calendar_id ("" = any calendar), match: any|event|slot, event_id (+ cached
// event_title / event_start), date (YYYY-MM-DD, empty = every day) + hour (HH:MM), run_at: event|custom,
// offset_minutes (signed: negative = before the event), cron / cron_manual / widget / clock_id (custom time)}.
// A legacy node ({calendar_id?, minutes_before}) reads as any event, at the event's time, minutes_before before.
import type { CalEvent } from "../lib/calTypes";
import { describeRecurrence, nodeCron, nodeRecurrence } from "./cron";

export type CalMatch = "any" | "event" | "slot";
export type CalRunAt = "event" | "custom";
export type OffsetDir = "before" | "after";

export const LEGACY_MINUTES_BEFORE = 10;
export const MAX_OFFSET_MINUTES = 7 * 24 * 60;
/** What a new Calendar event node starts with. */
export const CALENDAR_DEFAULTS = { calendar_id: "", match: "event", run_at: "event", offset_minutes: 0 } as const;
/** The custom time a node gets when the user switches to it: every day at 09:00 (on the event's day). */
export const DEFAULT_CUSTOM_CRON = "0 9 * * *";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

/** Saved before the node had match / run_at / offset options. */
export const isLegacy = (d: Record<string, unknown>) => !("match" in d) && !("run_at" in d) && !("offset_minutes" in d);

/** "9" / "09:30" -> [9, 30]; null when it isn't a time of day. */
export function parseHour(v: unknown): [number, number] | null {
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 && v < 24 ? [v, 0] : null;
  const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(str(v));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2] ?? 0);
  return h < 24 && mi < 60 ? [h, mi] : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
export const formatHour = (h: [number, number]) => `${pad(h[0])}:${pad(h[1])}`;

export function matchOf(d: Record<string, unknown>): CalMatch {
  const m = str(d.match).toLowerCase();
  if (m === "any" || m === "event" || m === "slot") return m;
  if (str(d.event_id)) return "event";
  if (parseHour(d.hour)) return "slot";
  return "any";
}

export function runAtOf(d: Record<string, unknown>): CalRunAt {
  const r = str(d.run_at).toLowerCase();
  if (r === "event" || r === "custom") return r;
  return str(d.cron) ? "custom" : "event";
}

/** Minutes from the event's start (negative = before); a legacy minutes_before reads as before. */
export function offsetOf(d: Record<string, unknown>): number {
  const n = num(d.offset_minutes);
  if (n !== null) return Math.max(-MAX_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, n));
  if ("offset_minutes" in d) return 0;
  const before = num(d.minutes_before);
  if (before === null) return isLegacy(d) ? -LEGACY_MINUTES_BEFORE : 0;
  return -Math.max(0, Math.min(MAX_OFFSET_MINUTES, before)) || 0;
}

/** The signed offset as the inspector shows it: a number of minutes and before / after. */
export function splitOffset(offset: number): { minutes: number; dir: OffsetDir } {
  return { minutes: Math.abs(offset), dir: offset > 0 ? "after" : "before" };
}

/** Back to the stored signed offset (clamped to ±7 days). */
export function joinOffset(minutes: number, dir: OffsetDir): number {
  const m = Math.max(0, Math.min(MAX_OFFSET_MINUTES, Math.round(Number.isFinite(minutes) ? minutes : 0)));
  return dir === "after" || m === 0 ? m : -m;
}

export function describeOffset(offset: number): string {
  if (offset === 0) return "at the event's time";
  const n = Math.abs(offset);
  const amount = n % 1440 === 0 ? `${n / 1440} d` : n % 60 === 0 ? `${n / 60} h` : `${n} min`;
  return `${amount} ${offset < 0 ? "before" : "after"}`;
}

/** The custom time in words ("Every day at 08:00"), or "custom time" when it can't be read. */
export function customLabel(d: Record<string, unknown>): string {
  const rec = nodeRecurrence(d);
  if (rec) return describeRecurrence(rec);
  const cron = nodeCron(d);
  return cron ? `CRON ${cron}` : "custom time";
}

/** What triggers the node, in a few words. */
export function matchLabel(d: Record<string, unknown>): string {
  const m = matchOf(d);
  if (m === "event") return str(d.event_id) ? `“${str(d.event_title) || "event"}”` : "Pick an event";
  if (m === "slot") {
    const h = parseHour(d.hour);
    if (!h) return "Pick an hour";
    return `Events at ${formatHour(h)}${str(d.date) ? ` on ${str(d.date)}` : " every day"}`;
  }
  return "Every event";
}

/** Canvas summary, most useful part first: "“Standup” · 10 min before · Work". */
export function calendarSummary(d: Record<string, unknown>, calendarName?: string): string {
  const what = matchLabel(d);
  const when = runAtOf(d) === "custom" ? (str(d.cron) ? customLabel(d) : "custom time") : describeOffset(offsetOf(d));
  const cal = str(d.calendar_id) ? calendarName ?? "Missing calendar" : "any calendar";
  return `${what} · ${when} · ${cal}`;
}

/** Is the node ready to fire? A message for the inspector when it isn't. */
export function calendarIssue(d: Record<string, unknown>): string | null {
  const m = matchOf(d);
  if (m === "event" && !str(d.event_id)) return "Pick the event that starts this workflow.";
  if (m === "slot" && !parseHour(d.hour)) return "Pick the hour: any event happening then starts the workflow.";
  if (runAtOf(d) === "custom" && !str(d.cron)) return "Set the custom time.";
  return null;
}

/** Upcoming events for the picker: not finished yet, matching the search (title, location), soonest first. */
export function searchEvents(events: CalEvent[], query: string, now: Date = new Date(), limit = 50): CalEvent[] {
  const q = query.trim().toLowerCase();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return events
    .filter((e) => (e.all_day ? e.end.slice(0, 10) > today : new Date(e.end).getTime() > now.getTime()))
    .filter((e) => !q || e.title.toLowerCase().includes(q) || (e.location ?? "").toLowerCase().includes(q))
    .sort((a, b) => eventTime(a) - eventTime(b))
    .slice(0, limit);
}

function eventTime(e: CalEvent): number {
  if (e.all_day) {
    const [y, m, d] = e.start.slice(0, 10).split("-").map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  return new Date(e.start).getTime();
}

/** "Mon, Mar 2 · 10:00" / "Mon, Mar 2 · all day" (local time). */
export function eventWhen(e: Pick<CalEvent, "start" | "all_day">): string {
  const t = new Date(e.all_day ? `${e.start.slice(0, 10)}T00:00:00` : e.start);
  if (Number.isNaN(t.getTime())) return e.start;
  const day = t.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return e.all_day ? `${day} · all day` : `${day} · ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}
