// Settings → Calendars: pure helpers for the list (sources, badges, accounts, last sync, sync result).
import type { Account, Calendar } from "../lib/calTypes";

export type CalendarKind = "google" | "microsoft" | "apple" | "local" | "other";

export const KIND_LABEL: Record<CalendarKind, string> = {
  google: "Google", microsoft: "Microsoft", apple: "Apple", local: "Local", other: "Remote",
};
export const KIND_ICON: Record<CalendarKind, string> = {
  google: "mail", microsoft: "window", apple: "phone_iphone", local: "computer", other: "cloud",
};

/** Same order as the Calendars sidebar (sort_order, then name), without mutating the input. */
export function sortCalendars(list: Calendar[]): Calendar[] {
  return [...list].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

const KNOWN: CalendarKind[] = ["google", "microsoft", "apple"];
const kindOf = (provider: string): CalendarKind => (KNOWN.includes(provider as CalendarKind) ? provider as CalendarKind : "other");

/**
 * Badges for a calendar: one per remote provider it pulls from (Google first), or just "local" when it has no
 * connected accounts. A calendar can mix local events with several accounts, so several badges are possible.
 */
export function calendarKinds(cal: Calendar): CalendarKind[] {
  if (!cal.sources.length) return ["local"];
  const kinds = new Set(cal.sources.map((s) => kindOf(s.provider)));
  return (["google", "microsoft", "apple", "other"] as CalendarKind[]).filter((k) => kinds.has(k));
}

export const isGoogle = (cal: Calendar) => cal.sources.some((s) => s.provider === "google");

/** The accounts a calendar syncs from, as emails (or account nicknames when the email is unknown), deduplicated. */
export function calendarAccounts(cal: Calendar, accounts: Account[] | null): string[] {
  const byId = new Map((accounts ?? []).map((a) => [a.id, a]));
  const out: string[] = [];
  for (const s of cal.sources) {
    const a = byId.get(s.account_id);
    const label = a?.email || a?.nickname || s.account_label;
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** "synced 5 min ago" style text for the newest source sync; "" for local calendars. */
export function lastSyncText(cal: Calendar, now = Date.now()): string {
  if (!cal.sources.length) return "";
  if (!cal.last_sync) return "Never synced";
  const t = Date.parse(cal.last_sync);
  if (Number.isNaN(t)) return "Never synced";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "Synced just now";
  const m = Math.round(s / 60);
  if (m < 60) return `Synced ${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `Synced ${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `Synced ${d} day${d === 1 ? "" : "s"} ago`;
  return `Synced ${new Date(t).toLocaleDateString()}`;
}

/** The first source error of a calendar, if any (shown as a warning on the row). */
export function sourceError(cal: Calendar): string | null {
  const s = cal.sources.find((x) => x.error);
  return s ? `${s.remote_name}: ${s.error}` : null;
}

/** Why Sync is not available, or null when it is. */
export function syncBlocker(cal: Calendar): string | null {
  if (!cal.sources.length) return "Local calendar: nothing to sync";
  if (!cal.sources.some((s) => s.enabled)) return "Every connected calendar is turned off";
  return null;
}

export interface CalSyncResult { synced: number; errors: string[] }

export function syncSummary(r: CalSyncResult): { ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[] } {
  if (r.errors.length) {
    return { ok: false, level: r.synced ? "warn" : "error", title: r.synced ? `Synced ${r.synced}, with errors` : "Sync failed", details: r.errors };
  }
  return { ok: true, level: "ok", title: r.synced ? `Synced ${r.synced} connected calendar${r.synced === 1 ? "" : "s"}` : "Nothing to sync", details: [] };
}

/** Confirmation text for Delete: what goes (BRAIN2 calendar, its events) and what stays (remote calendars). */
export function deleteMessage(cal: Calendar): string {
  if (!cal.sources.length) {
    return `Delete “${cal.name}”? Its events are removed from BRAIN2. This cannot be undone.`;
  }
  const names = calendarKinds(cal).map((k) => KIND_LABEL[k]);
  const kinds = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  return `Delete “${cal.name}”? Its local events and the synced copies are removed from BRAIN2. ` +
    `The remote ${kinds} calendar${cal.sources.length === 1 ? " is" : "s are"} not touched, and the accounts stay connected.`;
}

export function calendarsTotalsText(list: Calendar[]): string {
  const google = list.filter(isGoogle).length;
  const local = list.filter((c) => !c.sources.length).length;
  const parts = [`${list.length} calendar${list.length === 1 ? "" : "s"}`];
  if (google) parts.push(`${google} Google`);
  if (local) parts.push(`${local} local`);
  return parts.join(" · ");
}
