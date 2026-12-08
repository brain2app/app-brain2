import { describe, expect, it } from "vitest";
import type { CalEvent } from "../lib/calTypes";
import {
  CALENDAR_DEFAULTS,
  calendarIssue,
  calendarSummary,
  describeOffset,
  joinOffset,
  matchOf,
  offsetOf,
  parseHour,
  runAtOf,
  searchEvents,
  splitOffset,
} from "./calevent";
import { summary } from "./catalog";

const ev = (id: string, start: string, end: string, extra: Partial<CalEvent> = {}): CalEvent => ({
  id, calendar_id: "c1", source_id: null, title: id, start, end, all_day: false, location: null, description: null, url: null,
  color: "#30a46c", editable: true, provider: null, ...extra,
});

describe("Calendar event data", () => {
  it("reads legacy minutes_before nodes as every event, before the event", () => {
    expect(matchOf({ minutes_before: 15 })).toBe("any");
    expect(runAtOf({ minutes_before: 15 })).toBe("event");
    expect(offsetOf({ minutes_before: 15 })).toBe(-15);
    expect(offsetOf({})).toBe(-10); // older BRAIN2's default
    expect(offsetOf({ minutes_before: 0 })).toBe(0);
    expect(offsetOf({ ...CALENDAR_DEFAULTS })).toBe(0);
    expect(offsetOf({ offset_minutes: 20, minutes_before: 5 })).toBe(20); // the signed offset wins
  });

  it("infers match and run_at like the backend", () => {
    expect(matchOf({ event_id: "e" })).toBe("event");
    expect(matchOf({ hour: "09:00" })).toBe("slot");
    expect(matchOf({ match: "slot" })).toBe("slot");
    expect(runAtOf({ cron: "0 8 * * *" })).toBe("custom");
    expect(runAtOf({ run_at: "event", cron: "0 8 * * *" })).toBe("event");
    expect(parseHour("9")).toEqual([9, 0]);
    expect(parseHour("24:00")).toBeNull();
  });

  it("splits and joins the signed offset", () => {
    expect(splitOffset(-10)).toEqual({ minutes: 10, dir: "before" });
    expect(splitOffset(30)).toEqual({ minutes: 30, dir: "after" });
    expect(splitOffset(0)).toEqual({ minutes: 0, dir: "before" });
    expect(joinOffset(10, "before")).toBe(-10);
    expect(joinOffset(10, "after")).toBe(10);
    expect(joinOffset(99999, "after")).toBe(7 * 24 * 60);
    expect(joinOffset(Number.NaN, "after")).toBe(0);
    expect(describeOffset(-120)).toBe("2 h before");
    expect(describeOffset(0)).toBe("at the event's time");
  });

  it("summarises the node on the canvas", () => {
    expect(calendarSummary({ minutes_before: 10 })).toBe("Every event · 10 min before · any calendar");
    expect(calendarSummary({ match: "event", event_id: "e", event_title: "Standup", run_at: "event", offset_minutes: 5, calendar_id: "c1" }, "Work"))
      .toBe("“Standup” · 5 min after · Work");
    expect(calendarSummary({ match: "slot", hour: "10:00", date: "2026-03-02", run_at: "custom", cron: "0 8 * * *" }))
      .toBe("Events at 10:00 on 2026-03-02 · Every day at 08:00 · any calendar");
    expect(calendarSummary({ match: "event", calendar_id: "gone" })).toBe("Pick an event · at the event's time · Missing calendar");
    const names = { vault: () => undefined, repo: () => undefined, echo: () => undefined, calendar: (id?: string) => (id === "c1" ? "Work" : undefined) };
    expect(summary({ id: "c", type: "trigger.calendar", x: 0, y: 0, data: { calendar_id: "c1", minutes_before: 10 } }, names))
      .toBe("Every event · 10 min before · Work");
  });

  it("says what is missing", () => {
    expect(calendarIssue({ match: "event" })).toMatch(/Pick the event/);
    expect(calendarIssue({ match: "slot" })).toMatch(/hour/);
    expect(calendarIssue({ match: "any", run_at: "custom" })).toMatch(/custom time/);
    expect(calendarIssue({ match: "any", run_at: "event" })).toBeNull();
    expect(calendarIssue({ minutes_before: 10 })).toBeNull();
  });

  it("searches upcoming events, soonest first", () => {
    const now = new Date("2026-03-02T10:00:00Z");
    const list = [
      ev("later", "2026-03-05T09:00:00Z", "2026-03-05T10:00:00Z", { title: "Planning" }),
      ev("past", "2026-03-01T09:00:00Z", "2026-03-01T10:00:00Z", { title: "Planning old" }),
      ev("soon", "2026-03-02T11:00:00Z", "2026-03-02T12:00:00Z", { title: "Standup", location: "Room 4" }),
      ev("going", "2026-03-02T09:30:00Z", "2026-03-02T10:30:00Z", { title: "Ongoing" }),
    ];
    expect(searchEvents(list, "", now).map((e) => e.id)).toEqual(["going", "soon", "later"]);
    expect(searchEvents(list, "plan", now).map((e) => e.id)).toEqual(["later"]);
    expect(searchEvents(list, "room 4", now).map((e) => e.id)).toEqual(["soon"]);
  });
});
