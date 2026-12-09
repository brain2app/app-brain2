import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Calendar, CalendarSource } from "../lib/calTypes";

const remove = vi.fn(async () => ({ ok: true }));
const sync = vi.fn(async () => ({ synced: 1, errors: [] as string[] }));
const navigate = vi.fn();
const toast = vi.fn();
const setState = vi.fn();
const confirm = vi.fn(async () => true);
const load = vi.fn(async () => undefined);
const bump = vi.fn();
let route: Record<string, unknown> = { module: "home" };

vi.mock("../lib/api", () => ({ calendarApi: { remove, sync } }));
vi.mock("../store", () => ({
  useApp: { getState: () => ({ navigate, toast, route }), setState },
  confirmDialog: (...a: unknown[]) => confirm(...(a as [])),
}));
vi.mock("./store", () => ({ useCalendars: { getState: () => ({ load, bump }) } }));

const L = await import("./settingsList");
const A = await import("./settingsActions");

const src = (provider: string, over: Partial<CalendarSource> = {}): CalendarSource => ({
  id: `s-${provider}`, calendar_id: "c", account_id: `acc-${provider}`, provider, account_label: `${provider} nick`,
  remote_id: "r", remote_name: `${provider} cal`, color: null, enabled: true, last_sync: null, error: null, ...over,
});
const cal = (id: string, over: Partial<Calendar> = {}): Calendar => ({
  id, name: id, color: "accent", icon: null, visible: true, sort_order: 0, sources: [], last_sync: null, ...over,
});
const acc = (id: string, email: string | null): Account => ({
  id, provider: "google", kind: "account", nickname: "Nick", email, status: "ok", error: null, created_at: "",
});

afterEach(() => {
  vi.clearAllMocks();
  route = { module: "home" };
});

describe("Settings → Calendars list", () => {
  it("sorts like the sidebar without mutating", () => {
    const list = [cal("b", { sort_order: 1 }), cal("Z"), cal("a", { sort_order: 1 })];
    expect(L.sortCalendars(list).map((c) => c.id)).toEqual(["Z", "a", "b"]);
    expect(list.map((c) => c.id)).toEqual(["b", "Z", "a"]);
  });

  it("labels calendars without accounts as Local and marks Google first", () => {
    expect(L.calendarKinds(cal("x"))).toEqual(["local"]);
    const mixed = cal("m", { sources: [src("apple"), src("google"), src("google", { id: "g2" }), src("weird")] });
    expect(L.calendarKinds(mixed)).toEqual(["google", "apple", "other"]);
    expect(L.isGoogle(mixed)).toBe(true);
    expect(L.isGoogle(cal("x"))).toBe(false);
    expect(L.KIND_LABEL.local).toBe("Local");
    expect(L.KIND_LABEL.google).toBe("Google");
  });

  it("shows account emails, falling back to nicknames, without duplicates", () => {
    const c = cal("c", { sources: [src("google"), src("google", { id: "g2" }), src("apple")] });
    expect(L.calendarAccounts(c, [acc("acc-google", "me@gmail.com")])).toEqual(["me@gmail.com", "apple nick"]);
    expect(L.calendarAccounts(c, null)).toEqual(["google nick", "apple nick"]);
    expect(L.calendarAccounts(cal("l"), [])).toEqual([]);
  });

  it("describes the last sync", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    expect(L.lastSyncText(cal("l"), now)).toBe("");
    expect(L.lastSyncText(cal("g", { sources: [src("google")] }), now)).toBe("Never synced");
    const at = (iso: string) => cal("g", { sources: [src("google")], last_sync: iso });
    expect(L.lastSyncText(at("2026-12-08T11:59:40Z"), now)).toBe("Synced just now");
    expect(L.lastSyncText(at("2026-12-08T11:55:00Z"), now)).toBe("Synced 5 min ago");
    expect(L.lastSyncText(at("2026-12-08T09:00:00Z"), now)).toBe("Synced 3 h ago");
    expect(L.lastSyncText(at("2026-12-07T12:00:00Z"), now)).toBe("Synced 1 day ago");
  });

  it("blocks sync for local calendars and all-disabled sources", () => {
    expect(L.syncBlocker(cal("l"))).toMatch(/Local/);
    expect(L.syncBlocker(cal("g", { sources: [src("google", { enabled: false })] }))).toMatch(/turned off/);
    expect(L.syncBlocker(cal("g", { sources: [src("google")] }))).toBeNull();
  });

  it("summarises sync results", () => {
    expect(L.syncSummary({ synced: 2, errors: [] })).toMatchObject({ ok: true, level: "ok", title: "Synced 2 connected calendars" });
    expect(L.syncSummary({ synced: 1, errors: ["boom"] })).toMatchObject({ ok: false, level: "warn", details: ["boom"] });
    expect(L.syncSummary({ synced: 0, errors: ["boom"] })).toMatchObject({ level: "error", title: "Sync failed" });
  });

  it("explains what delete removes and that remote calendars are not touched", () => {
    expect(L.deleteMessage(cal("Home"))).toMatch(/events are removed from BRAIN2/);
    const g = L.deleteMessage(cal("Work", { sources: [src("google")] }));
    expect(g).toMatch(/removed from BRAIN2/);
    expect(g).toMatch(/remote Google calendar is not touched/);
  });

  it("reports the first source error and totals", () => {
    expect(L.sourceError(cal("g", { sources: [src("google", { error: "401" })] }))).toBe("google cal: 401");
    expect(L.calendarsTotalsText([cal("a"), cal("g", { sources: [src("google")] })])).toBe("2 calendars · 1 Google · 1 local");
  });
});

describe("Settings → Calendars actions", () => {
  it("syncs one calendar and refreshes", async () => {
    expect(await A.syncFromSettings(cal("g"))).toEqual({ synced: 1, errors: [] });
    expect(sync).toHaveBeenCalledWith("g");
    expect(load).toHaveBeenCalled();
    expect(bump).toHaveBeenCalled();
  });

  it("deletes after confirmation and leaves an open calendar page", async () => {
    route = { module: "calendar", calendarId: "g" };
    expect(await A.deleteFromSettings(cal("g"))).toBe(true);
    expect(confirm).toHaveBeenCalledWith("Delete calendar", expect.stringContaining("“g”"), { okLabel: "Delete", danger: true });
    expect(remove).toHaveBeenCalledWith("g");
    expect(navigate).toHaveBeenCalledWith({ module: "calendars" });
    expect(toast).toHaveBeenCalled();
  });

  it("does nothing when delete is cancelled", async () => {
    confirm.mockResolvedValueOnce(false);
    expect(await A.deleteFromSettings(cal("g"))).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it("opens a calendar and closes Settings", () => {
    A.goToCalendar("g");
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "calendar", calendarId: "g" });
  });
});
