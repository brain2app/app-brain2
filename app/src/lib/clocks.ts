// Clocks: helpers for showing the OS clock and user clocks (other IANA timezones) with a live time.
import type { Clock, TimezoneInfo } from "./workflowTypes";

/** Whether the browser knows this IANA timezone (the OS clock may only report an abbreviation). */
export function isKnownTimezone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "HH:MM:SS" (24 h) on a clock; the OS clock (or an unknown timezone) uses the computer's time. */
export function clockTime(clock: Pick<Clock, "tz" | "builtin">, at: Date = new Date(), seconds = true): string {
  const tz = !clock.builtin && isKnownTimezone(clock.tz) ? clock.tz : undefined;
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hour12: false, timeZone: tz,
  }).format(at);
}

/** "Mon, 7 Dec" on a clock. */
export function clockDate(clock: Pick<Clock, "tz" | "builtin">, at: Date = new Date()): string {
  const tz = !clock.builtin && isKnownTimezone(clock.tz) ? clock.tz : undefined;
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(at);
}

/** "Asia/Tokyo" → "Tokyo", "America/Argentina/Buenos_Aires" → "Buenos Aires". */
export function cityName(tz: string): string {
  const last = tz.split("/").pop() ?? tz;
  return last.replace(/_/g, " ");
}

/** "+9 h", "−3 h 30 min", "same time" — how far a clock is from the OS clock. */
export function relativeOffset(minutes: number, osMinutes: number): string {
  const diff = minutes - osMinutes;
  if (diff === 0) return "same time";
  const sign = diff > 0 ? "+" : "−";
  const abs = Math.abs(diff);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${h ? `${h} h` : ""}${h && m ? " " : ""}${m ? `${m} min` : ""}`;
}

/** Timezones matching a search: every word must appear in the name or the offset ("tokyo", "sao paulo", "+09"). */
export function filterTimezones(list: TimezoneInfo[], query: string): TimezoneInfo[] {
  const words = query.toLowerCase().replace(/_/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((t) => {
    const hay = `${t.tz.replace(/_/g, " ")} ${t.offset}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
