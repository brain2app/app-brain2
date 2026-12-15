import { describe, expect, it } from "vitest";
import { DEFAULT_IDLE_MINUTES, autoSyncOf, dueVaults, withAutoSync, syncLockOn, lastSyncLabel } from "./idleSync";

const MIN = 60_000;
const git = (id: string) => ({ id, connections: { git: ["https://github.com/me/notes.git"] } });

describe("autoSyncOf / withAutoSync", () => {
  it("is off with a 4 minute idle time by default", () => {
    expect(autoSyncOf({}, "v1")).toEqual({ on: false, idleMinutes: DEFAULT_IDLE_MINUTES });
    expect(DEFAULT_IDLE_MINUTES).toBe(4);
  });
  it("updates one vault without touching the others, and keeps the idle time sane", () => {
    const a = withAutoSync({ v2: { on: true, idleMinutes: 10 } }, "v1", { on: true });
    expect(a).toEqual({ v2: { on: true, idleMinutes: 10 }, v1: { on: true, idleMinutes: 4 } });
    expect(withAutoSync(a, "v1", { idleMinutes: 0 }).v1.idleMinutes).toBe(1);
  });
});

describe("dueVaults", () => {
  const base = {
    vaults: [git("v1"), git("v2"), { id: "plain", connections: {} }],
    autoSync: { v1: { on: true, idleMinutes: 4 }, v2: { on: false, idleMinutes: 4 }, plain: { on: true, idleMinutes: 4 } },
    lastSync: {} as Record<string, number>,
    busy: {} as Record<string, boolean>,
  };

  it("syncs an enabled git vault once the user was away for the idle time", () => {
    expect(dueVaults({ ...base, now: 10 * MIN, lastActivity: 7 * MIN })).toEqual([]);
    expect(dueVaults({ ...base, now: 11 * MIN, lastActivity: 7 * MIN })).toEqual(["v1"]);
  });

  it("while still away, syncs again every idle period (picks up changes pushed elsewhere)", () => {
    const lastSync = { v1: 11 * MIN };
    expect(dueVaults({ ...base, lastSync, now: 13 * MIN, lastActivity: 7 * MIN })).toEqual([]);
    expect(dueVaults({ ...base, lastSync, now: 15 * MIN, lastActivity: 7 * MIN })).toEqual(["v1"]);
  });

  it("never runs while the user is active, while a sync is running, or for vaults without a repository", () => {
    expect(dueVaults({ ...base, now: 11 * MIN, lastActivity: 10 * MIN })).toEqual([]);
    expect(dueVaults({ ...base, busy: { v1: true }, now: 11 * MIN, lastActivity: 7 * MIN })).toEqual([]);
  });
});

describe("syncLockOn", () => {
  it("pauses editing by default and only lets a vault opt out", () => {
    expect(syncLockOn(undefined, "v")).toBe(true);
    expect(syncLockOn({}, "v")).toBe(true);
    expect(syncLockOn({ v: true }, "v")).toBe(true);
    expect(syncLockOn({ v: false }, "v")).toBe(false);
    expect(syncLockOn({ other: false }, "v")).toBe(true);
  });
});

describe("lastSyncLabel", () => {
  const now = new Date(2026, 11, 15, 16, 0);
  const time = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  it("shows only the time for a sync today", () => {
    const t = new Date(2026, 11, 15, 14, 32);
    expect(lastSyncLabel(t.toISOString(), now)).toBe(`Last sync ${time(t)}`);
  });
  it("shows the weekday within the past week, only the date before that", () => {
    const t = new Date(2026, 11, 12, 9, 5);
    const day = t.toLocaleDateString([], { weekday: "short" });
    expect(lastSyncLabel(t.toISOString(), now)).toBe(`Last sync ${day} ${time(t)}`);
    expect(lastSyncLabel(new Date(2026, 10, 1, 9, 5).toISOString(), now)).not.toMatch(/:/);
    expect(lastSyncLabel(new Date(2025, 0, 3, 9, 5).toISOString(), now)).toMatch(/2025/);
  });
  it("says never synced without a time", () => {
    expect(lastSyncLabel(null, now)).toBe("Never synced");
    expect(lastSyncLabel("garbage", now)).toBe("Never synced");
  });
});
