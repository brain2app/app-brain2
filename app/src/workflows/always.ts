// Always on (trigger.always): pure helpers for the inspector, the canvas summary and the loop status.
// Mirrors backend/brain2/workflows/always.py: pause_seconds (default 60, min 5), optional window
// {from, to, weekdays (0 = Sunday)} counted on clock_id, back-off after 3 failed runs in a row (x2, max 30 min).
import type { AlwaysStatus } from "../lib/workflowTypes";
import { WEEKDAY_SHORT } from "./cron";

export const DEFAULT_PAUSE = 60;
export const MIN_PAUSE = 5;
export const MAX_PAUSE = 7 * 24 * 3600;
export const ERRORS_BEFORE_BACKOFF = 3;

export type PauseUnit = "s" | "min" | "h";
export const PAUSE_UNITS: { id: PauseUnit; label: string; seconds: number }[] = [
  { id: "s", label: "seconds", seconds: 1 },
  { id: "min", label: "minutes", seconds: 60 },
  { id: "h", label: "hours", seconds: 3600 },
];

export interface AlwaysWindow {
  from: string;
  to: string;
  weekdays: number[];
}

export const DEFAULT_WINDOW: AlwaysWindow = { from: "09:00", to: "18:00", weekdays: [1, 2, 3, 4, 5] };

/** The pause between runs in seconds, as the backend reads it. */
export function pauseOf(d: Record<string, unknown>): number {
  for (const k of ["pause_seconds", "interval_seconds"]) {
    const v = d[k];
    if (v === undefined || v === null || typeof v === "boolean" || v === "") continue;
    const n = Math.trunc(Number(v));
    if (Number.isFinite(n)) return Math.max(MIN_PAUSE, Math.min(MAX_PAUSE, n));
  }
  return DEFAULT_PAUSE;
}

/** Seconds -> the largest unit that shows them exactly (90 s stays seconds, 120 s is 2 minutes). */
export function splitPause(seconds: number): { value: number; unit: PauseUnit } {
  for (const u of [...PAUSE_UNITS].reverse()) if (seconds >= u.seconds && seconds % u.seconds === 0) return { value: seconds / u.seconds, unit: u.id };
  return { value: seconds, unit: "s" };
}

/** A typed value in a unit -> seconds, kept between the minimum (5 s) and a week. */
export function toSeconds(value: number, unit: PauseUnit): number {
  const per = PAUSE_UNITS.find((u) => u.id === unit)?.seconds ?? 1;
  const n = Math.round((Number.isFinite(value) ? value : 0) * per);
  return Math.max(MIN_PAUSE, Math.min(MAX_PAUSE, n));
}

export function describePause(s: number): string {
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** The node's active window, or null (runs at any time). */
export function windowOf(d: Record<string, unknown>): AlwaysWindow | null {
  const w = d.window as Partial<AlwaysWindow> & { enabled?: boolean } | null | undefined;
  if (!w || typeof w !== "object" || w.enabled === false) return null;
  if (typeof w.from !== "string" || typeof w.to !== "string" || !TIME_RE.test(w.from) || !TIME_RE.test(w.to)) return null;
  const days = Array.isArray(w.weekdays) ? [...new Set(w.weekdays.filter((x) => Number.isInteger(x)).map((x) => x % 7))].sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6];
  return { from: w.from, to: w.to, weekdays: days };
}

/** "every day", "weekdays", "weekends", "Mon, Wed, Sun" (week starts on Monday). */
export function describeDays(days: number[]): string {
  const key = [...days].sort((a, b) => a - b).join(",");
  if (key === "0,1,2,3,4,5,6") return "every day";
  if (key === "1,2,3,4,5") return "weekdays";
  if (key === "0,6") return "weekends";
  return [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => WEEKDAY_SHORT[d]).join(", ");
}

export function describeWindow(w: AlwaysWindow): string {
  const span = w.from === w.to ? "all day" : `${w.from}–${w.to}`;
  return `${span} ${describeDays(w.weekdays)}`;
}

/** Overnight windows (end before start) run into the next morning. */
export const isOvernight = (w: AlwaysWindow) => w.to < w.from;

/** Canvas summary: "1 min between runs · 09:00–18:00 weekdays · Tokyo". */
export function alwaysSummary(d: Record<string, unknown>, clockName?: string): string {
  const w = windowOf(d);
  let out = `${describePause(pauseOf(d))} between runs`;
  if (w) out += ` · ${describeWindow(w)}${clockName ? ` · ${clockName}` : ""}`;
  return out;
}

/** "42 s", "4 min", "2 h 5 min". */
export function formatWait(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

export type Tone = "ok" | "idle" | "warn" | "error";

/** What the inspector and the monitor say about a loop: an icon, a sentence and a tone. */
export function alwaysStatusText(st: AlwaysStatus, now: Date = new Date(), tz?: string): { icon: string; text: string; tone: Tone } {
  const wait = st.next_at ? (new Date(st.next_at).getTime() - now.getTime()) / 1000 : 0;
  const when = st.next_at && wait > 0 ? `in ${formatWait(wait)}` : "now";
  switch (st.state) {
    case "off":
      return { icon: "pause_circle", text: "The workflow is off: turn it on to start the loop.", tone: "idle" };
    case "running":
      return { icon: "progress_activity", text: "Running now.", tone: "ok" };
    case "waiting":
      return { icon: "hourglass_top", text: `Next run ${when}.`, tone: "ok" };
    case "starting":
      return { icon: "play_circle", text: "Starts at the next tick.", tone: "ok" };
    case "busy":
      return { icon: "hourglass_top", text: "Waiting for the workflow's current run to finish.", tone: "idle" };
    case "outside_window": {
      const at = st.next_at
        ? new Date(st.next_at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(tz ? { timeZone: tz } : {}) })
        : null;
      return { icon: "bedtime", text: `Outside the active window${at ? `: opens ${at}` : ""}.`, tone: "idle" };
    }
    case "backoff":
      return {
        icon: "warning",
        text: `${st.errors} failed runs in a row: waiting ${formatWait(st.backoff_seconds ?? st.pause_seconds)} between tries. Next try ${when}.`,
        tone: "error",
      };
    default:
      return { icon: "help", text: "", tone: "idle" };
  }
}
