import { describe, expect, it } from "vitest";
import type { AlwaysStatus } from "../lib/workflowTypes";
import { alwaysStatusText, alwaysSummary, describeDays, formatWait, isOvernight, pauseOf, splitPause, toSeconds, windowOf } from "./always";

const base: AlwaysStatus = { node_id: "a", state: "waiting", pause_seconds: 60, errors: 0, runs: 1, last_status: "done", clock_id: "os", clock: "OS clock", label: "" };

describe("Always on helpers", () => {
  it("reads the pause like the backend (default 60, at least 5)", () => {
    expect(pauseOf({})).toBe(60);
    expect(pauseOf({ pause_seconds: 2 })).toBe(5);
    expect(pauseOf({ pause_seconds: "90" })).toBe(90);
    expect(pauseOf({ interval_seconds: 30 })).toBe(30);
  });

  it("splits the pause into a unit and back", () => {
    expect(splitPause(60)).toEqual({ value: 1, unit: "min" });
    expect(splitPause(90)).toEqual({ value: 90, unit: "s" });
    expect(splitPause(7200)).toEqual({ value: 2, unit: "h" });
    expect(toSeconds(2, "min")).toBe(120);
    expect(toSeconds(1, "s")).toBe(5);
    expect(toSeconds(Number.NaN, "s")).toBe(5);
  });

  it("reads the window", () => {
    expect(windowOf({})).toBeNull();
    expect(windowOf({ window: { from: "9:00", to: "x" } })).toBeNull();
    expect(windowOf({ window: { from: "09:00", to: "18:00", weekdays: [5, 1, 7] } })).toEqual({ from: "09:00", to: "18:00", weekdays: [0, 1, 5] });
    expect(isOvernight({ from: "22:00", to: "06:00", weekdays: [] })).toBe(true);
  });

  it("describes days and the node", () => {
    expect(describeDays([0, 1, 2, 3, 4, 5, 6])).toBe("every day");
    expect(describeDays([1, 2, 3, 4, 5])).toBe("weekdays");
    expect(describeDays([6, 0])).toBe("weekends");
    expect(describeDays([0, 3, 1])).toBe("Mon, Wed, Sun");
    expect(alwaysSummary({ pause_seconds: 120 })).toBe("2 min between runs");
    expect(alwaysSummary({ pause_seconds: 30, window: { from: "22:00", to: "22:00", weekdays: [6, 0] } }, "Tokyo")).toBe("30 s between runs · all day weekends · Tokyo");
  });

  it("formats waits", () => {
    expect(formatWait(42.4)).toBe("42 s");
    expect(formatWait(240)).toBe("4 min");
    expect(formatWait(3900)).toBe("1 h 5 min");
  });

  it("explains the loop state, including the back-off", () => {
    const now = new Date("2026-06-01T10:00:00Z");
    expect(alwaysStatusText({ ...base, next_at: "2026-06-01T10:00:42Z" }, now).text).toBe("Next run in 42 s.");
    expect(alwaysStatusText({ ...base, state: "off" }, now).tone).toBe("idle");
    const back = alwaysStatusText({ ...base, state: "backoff", errors: 4, backoff_seconds: 240, next_at: "2026-06-01T10:04:00Z" }, now);
    expect(back.tone).toBe("error");
    expect(back.text).toBe("4 failed runs in a row: waiting 4 min between tries. Next try in 4 min.");
    expect(alwaysStatusText({ ...base, state: "outside_window", next_at: "2026-06-02T00:00:00Z" }, now, "Asia/Tokyo").text).toMatch(/^Outside the active window: opens .*09:00/);
    expect(alwaysStatusText({ ...base, state: "outside_window", next_at: "2026-06-02T05:30:00Z" }, now, "Asia/Tokyo").text).not.toMatch(/AM|PM/);
  });
});
