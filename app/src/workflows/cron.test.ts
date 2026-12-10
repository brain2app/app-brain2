import { describe, expect, it } from "vitest";
import {
  type Recurrence,
  compressList,
  cronToRecurrence,
  defaultRecurrence,
  describeRecurrence,
  formatRun,
  legacyIntervalMinutes,
  legacyToCron,
  nodeCron,
  nodeRecurrence,
  recurrenceNote,
  recurrenceToCron,
  scheduleSummary,
} from "./cron";

const R = defaultRecurrence;

// widget settings, CRON, summary
const TABLE: [Partial<Recurrence>, string, string][] = [
  [{ freq: "minute", interval: 1 }, "* * * * *", "Every minute"],
  [{ freq: "minute", interval: 15 }, "*/15 * * * *", "Every 15 minutes"],
  [{ freq: "hour", interval: 1, minute: 0 }, "0 * * * *", "Every hour at :00"],
  [{ freq: "hour", interval: 2, minute: 15 }, "15 */2 * * *", "Every 2 hours at :15"],
  [{ freq: "day", interval: 1, times: ["09:00"] }, "0 9 * * *", "Every day at 09:00"],
  [{ freq: "day", interval: 3, times: ["07:05"] }, "5 7 */3 * *", "Every 3 days at 07:05"],
  [{ freq: "day", interval: 1, times: ["09:00", "17:00"] }, "0 9,17 * * *", "Every day at 09:00 and 17:00"],
  [{ freq: "day", interval: 1, times: ["08:00", "08:30"] }, "0,30 8 * * *", "Every day at 08:00 and 08:30"],
  [{ freq: "week", times: ["08:30"], weekdays: [1, 2, 3, 4, 5] }, "30 8 * * 1-5", "Every weekday at 08:30"],
  [{ freq: "week", times: ["10:00"], weekdays: [1, 3] }, "0 10 * * 1,3", "Weekly on Mon and Wed at 10:00"],
  [{ freq: "week", times: ["10:00"], weekdays: [0, 1, 5] }, "0 10 * * 0,1,5", "Weekly on Mon, Fri and Sun at 10:00"],
  [{ freq: "week", times: ["11:00"], weekdays: [0, 6] }, "0 11 * * 0,6", "Every weekend at 11:00"],
  [{ freq: "week", times: ["06:00"], weekdays: [2] }, "0 6 * * 2", "Every Tuesday at 06:00"],
  [{ freq: "month", interval: 1, times: ["09:00"], monthly: "day", monthDay: 15 }, "0 9 15 * *", "Monthly on day 15 at 09:00"],
  [{ freq: "month", interval: 3, times: ["09:00"], monthly: "day", monthDay: 1 }, "0 9 1 */3 *", "Every 3 months on day 1 at 09:00"],
  [{ freq: "month", interval: 1, times: ["09:00"], monthly: "weekday", nth: 2, nthWeekday: 2 }, "0 9 * * 2#2", "Monthly on the second Tuesday at 09:00"],
  [{ freq: "month", interval: 1, times: ["18:00"], monthly: "weekday", nth: -1, nthWeekday: 5 }, "0 18 * * 5L", "Monthly on the last Friday at 18:00"],
  [{ freq: "month", interval: 12, times: ["00:00"], monthly: "day", monthDay: 1 }, "0 0 1 */12 *", "Yearly on day 1 at 00:00"],
];

describe("recurrence ⇄ CRON", () => {
  it.each(TABLE)("%o ⇄ %s", (patch, cron, words) => {
    const rec = R(patch);
    expect(recurrenceToCron(rec)).toEqual({ cron });
    const back = cronToRecurrence(cron)!;
    expect(back).not.toBeNull();
    expect(recurrenceToCron(back)).toEqual({ cron });
    expect(describeRecurrence(back)).toBe(words);
    expect(describeRecurrence(rec)).toBe(words);
  });

  it("reads equivalent spellings", () => {
    expect(describeRecurrence(cronToRecurrence("30 8 * * MON-FRI")!)).toBe("Every weekday at 08:30");
    expect(describeRecurrence(cronToRecurrence("@daily")!)).toBe("Every day at 00:00");
    expect(describeRecurrence(cronToRecurrence("  0   9 * * 7 ")!)).toBe("Every Sunday at 09:00");
    expect(describeRecurrence(cronToRecurrence("0 9 ? * FRIL")!)).toBe("Monthly on the last Friday at 09:00");
    expect(cronToRecurrence("0 9 * * 1-5")!.weekdays).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns null for CRON the widget can't show", () => {
    for (const c of ["5,35 * * * *", "0 9 1,15 * *", "0 9 * 1-6 *", "0 9 13 * 5", "0 */3 * * 1", "0 9 * * */2", "nonsense", "0 9 * *"]) {
      expect(cronToRecurrence(c)).toBeNull();
    }
  });

  it("anchors every N months on the start month", () => {
    const rec = R({ freq: "month", interval: 3, monthDay: 10, times: ["09:00"] });
    expect(recurrenceToCron(rec, "2026-05-20")).toEqual({ cron: "0 9 10 2/3 *" });
    expect(recurrenceToCron(rec, "2026-01-20")).toEqual({ cron: "0 9 10 */3 *" });
    expect(cronToRecurrence("0 9 10 2/3 *")!.interval).toBe(3);
  });

  it("explains what CRON can't hold", () => {
    expect(recurrenceToCron(R({ freq: "day", times: ["08:30", "17:00"] })).error).toMatch(/same minutes/);
    expect(recurrenceToCron(R({ freq: "day", times: [] })).error).toMatch(/Add a time/);
    expect(recurrenceToCron(R({ freq: "day", times: ["9h"] })).error).toMatch(/hours and minutes/);
    expect(recurrenceToCron(R({ freq: "week", weekdays: [] })).error).toMatch(/at least one day/);
    expect(recurrenceToCron(R({ freq: "week", interval: 2 })).error).toMatch(/skip weeks/);
    expect(recurrenceToCron(R({ freq: "month", interval: 5 })).error).toMatch(/1, 2, 3, 4, 6 or 12/);
    expect(recurrenceToCron(R({ freq: "minute", interval: 90 })).error).toMatch(/1 to 59 minutes/);
  });

  it("notes when CRON restarts a count", () => {
    expect(recurrenceNote(R({ freq: "minute", interval: 15 }))).toBeNull();
    expect(recurrenceNote(R({ freq: "minute", interval: 45 }))).toMatch(/every hour/);
    expect(recurrenceNote(R({ freq: "day", interval: 2 }))).toMatch(/every month/);
  });

  it("compresses lists", () => {
    expect(compressList([5, 1, 2, 3])).toBe("1-3,5");
    expect(compressList([1, 2])).toBe("1,2");
    expect(compressList([0, 1, 2, 3, 4, 5, 6])).toBe("0-6");
  });
});

describe("On Schedule node data", () => {
  it("opens older schedules in the widget", () => {
    expect(legacyToCron({ every: "daily", time: "09:00" })).toBe("0 9 * * *");
    expect(legacyToCron({ every: "weekdays", time: "07:30" })).toBe("30 7 * * 1-5");
    expect(legacyToCron({ every: "minutes", minutes: 20 })).toBe("*/20 * * * *");
    expect(legacyToCron({ every: "minutes", minutes: 45 })).toBeNull();
    expect(describeRecurrence(nodeRecurrence({ every: "daily", time: "09:00" })!)).toBe("Every day at 09:00");
    expect(scheduleSummary({ every: "daily", time: "09:00", minutes: 60 })).toBe("Every day at 09:00");
    expect(scheduleSummary({ every: "minutes", minutes: 45 })).toBe("Every 45 minutes");
    expect(nodeRecurrence({ every: "minutes", minutes: 45 })).toMatchObject({ freq: "minute", interval: 45 });
  });

  it("keeps an older interval CRON can't say as an interval", () => {
    expect(legacyIntervalMinutes({ every: "minutes", minutes: 45 })).toBe(45);
    expect(legacyIntervalMinutes({ every: "minutes", minutes: 90 })).toBe(90);
    expect(legacyIntervalMinutes({ every: "minutes", minutes: 20 })).toBeNull(); // */20 says it
    expect(legacyIntervalMinutes({ every: "minutes", minutes: 45, cron: "*/5 * * * *" })).toBeNull(); // edited since
    expect(legacyIntervalMinutes({ every: "daily", time: "09:00" })).toBeNull();
    expect(legacyIntervalMinutes({})).toBeNull();
  });

  it("prefers the saved widget while it still gives the node's CRON", () => {
    const widget = R({ freq: "week", weekdays: [0, 1, 2, 3, 4, 5, 6], times: ["09:00"] });
    expect(nodeRecurrence({ cron: "0 9 * * 0-6", widget })).toEqual(widget);
    // CRON changed elsewhere (e.g. synced): the CRON wins
    expect(nodeRecurrence({ cron: "0 10 * * *", widget })).toMatchObject({ freq: "day", times: ["10:00"] });
    expect(nodeCron({ cron: "  0  9 * * * " })).toBe("0 9 * * *");
    expect(nodeCron({})).toBe("");
    expect(scheduleSummary({ cron: "5,35 * * * *" })).toBe("CRON 5,35 * * * *");
  });

  it("formats runs on the clock's timezone", () => {
    expect(formatRun("2026-06-08T08:30:00+09:00", "Asia/Tokyo")).toBe("Mon 8 Jun, 08:30");
    expect(formatRun("2026-06-08T08:30:00+09:00", "America/New_York")).toBe("Sun 7 Jun, 19:30");
  });
});
