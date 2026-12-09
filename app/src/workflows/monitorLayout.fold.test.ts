// Week / month answers send a schedule with 24 or fewer runs a day as separate planned runs: the layout folds the
// dense ones (under BAND_UNDER_MINUTES apart) into one band, as the day answer does.
import { describe, expect, it } from "vitest";
import type { WfPlanned } from "../lib/workflowTypes";
import { bucketByDay, foldPlanned, layoutDayColumn, monitorCounts, monitorItems, monthEntries, plannedItems, viewRange } from "./monitorLayout";

const at = (day: string, hm: string) => new Date(`${day}T${hm}:00`).toISOString();
const plan = (when: string, extra: Partial<WfPlanned> = {}): WfPlanned => ({
  workflow_id: "w7", workflow: "Pulse check", node_id: "n1", at: when, label: "*/10 13-15 * * *", node: "Every 10 min", ...extra,
});
/** "*\/10 13-15 * * *" for one day, as a range answer sends it: 18 separate runs. */
const pulse = (day: string, extra: Partial<WfPlanned> = {}) =>
  [13, 14, 15].flatMap((h) => [0, 10, 20, 30, 40, 50].map((m) => plan(at(day, `${h}:${String(m).padStart(2, "0")}`), extra)));

describe("dense planned runs from a week / month answer", () => {
  it("18 runs every 10 minutes become one band per day with its name, span and count", () => {
    const week = viewRange("week", "2026-12-09");
    const planned = week.days.slice(2).flatMap((d) => pulse(d));
    const items = monitorItems([], planned, 0);
    expect(items).toHaveLength(5);
    const byDay = bucketByDay(items, week.days);
    const [band] = byDay.get("2026-12-10")!;
    expect(band.band).toEqual({ every: 10, count: 18 });
    expect(band.workflow).toBe("Pulse check");
    expect(new Date(band.start).getHours()).toBe(13);
    expect(new Date(band.end).getHours()).toBe(15);
    expect(new Date(band.end).getMinutes()).toBe(50);
    expect(band.plan?.repeat).toMatchObject({ every: 10, count: 18 });
    // One full-width block, not a staircase of narrow columns.
    const placed = layoutDayColumn(items, "2026-12-10");
    expect(placed).toHaveLength(1);
    expect(placed[0].cols).toBe(1);
    expect(placed[0].height).toBeCloseTo(170 / 60);
  });
  it("counts and month groups still count every run", () => {
    const planned = pulse("2026-12-10");
    expect(monitorCounts([], planned).planned).toBe(18);
    const [g] = monthEntries(monitorItems([], planned, 0));
    expect(g.kind).toBe("group");
    if (g.kind === "group") expect(g.count).toBe(18);
  });
  it("matches what the day answer's folded repeat looks like", () => {
    const [dayBand] = plannedItems(plan(at("2026-12-10", "13:00"), { repeat: { minutes: 10, count: 18 } }), 0);
    const [weekBand] = monitorItems([], pulse("2026-12-10"), 0);
    expect(weekBand.start).toBe(dayBand.start);
    expect(weekBand.end).toBe(dayBand.end);
    expect(weekBand.visualEnd).toBe(dayBand.visualEnd);
    expect(weekBand.band).toEqual(dayBand.band);
  });
  it("keeps runs 30 minutes or more apart as separate blocks", () => {
    const half = ["09", "10"].flatMap((h) => [plan(at("2026-12-10", `${h}:00`)), plan(at("2026-12-10", `${h}:30`))]);
    const items = monitorItems([], half, 0);
    expect(items).toHaveLength(4);
    expect(items.every((i) => !i.band)).toBe(true);
  });
  it("splits a chain at a 30-minute gap and keeps a lone run apart", () => {
    const planned = [
      ...["08:00", "08:10", "08:20"].map((t) => plan(at("2026-12-10", t))),
      plan(at("2026-12-10", "09:00")),
      ...["10:00", "10:15"].map((t) => plan(at("2026-12-10", t))),
    ];
    const items = monitorItems([], planned, 0);
    expect(items.map((i) => i.band?.count ?? 1)).toEqual([3, 1, 2]);
    expect(items[2].band?.every).toBe(15);
  });
  it("does not fold different nodes, workflows, days or calendar events together", () => {
    const d = "2026-12-10";
    const planned = [
      plan(at(d, "08:00")), plan(at(d, "08:05"), { node_id: "n2" }),
      plan(at(d, "09:00")), plan(at(d, "09:05"), { workflow_id: "w8", workflow: "Other" }),
      plan(at(d, "23:50")), plan(at("2026-12-11", "00:00")),
      plan(at(d, "12:00"), { kind: "calendar", event_id: "e1" }), plan(at(d, "12:05"), { kind: "calendar", event_id: "e2" }),
    ];
    expect(monitorItems([], planned, 0).every((i) => !i.band)).toBe(true);
  });
  it("uses the usual spacing when gaps are uneven and leaves existing bands alone", () => {
    const uneven = ["13:00", "13:10", "13:20", "13:25", "13:35"].map((t) => plan(at("2026-12-10", t)));
    const [b] = foldPlanned(uneven.flatMap(plannedItems));
    expect(b.band).toEqual({ every: 10, count: 5 });
    const folded = plannedItems(plan(at("2026-12-10", "00:00"), { repeat: { minutes: 5, every: 5, count: 288, until: at("2026-12-10", "23:55") } }), 0);
    expect(foldPlanned(folded)).toEqual(folded);
  });
});

describe("took label", () => {
  it("reads seconds, minutes and hours", async () => {
    const { tookLabel } = await import("./monitorLayout");
    expect(tookLabel(4.2)).toBe("4 s");
    expect(tookLabel(180)).toBe("3 min");
    expect(tookLabel(182)).toBe("3 min 2 s");
    expect(tookLabel(3900)).toBe("1 h 5 min");
    expect(tookLabel(7200)).toBe("2 h");
    expect(tookLabel(-3)).toBe("0 s");
  });
});

describe("items over a band", () => {
  it("leave the band full width and sit over its right side", async () => {
    const { BAND_INSET } = await import("./monitorLayout");
    const d = "2026-12-10";
    const sweep = plan(at(d, "15:00"), { workflow_id: "w9", workflow: "Inbox sweep", node_id: "s1" });
    const later = plan(at(d, "18:00"), { workflow_id: "w9", workflow: "Inbox sweep", node_id: "s1" });
    const placed = layoutDayColumn(monitorItems([], [...pulse(d), sweep, later], 0), d);
    const band = placed.find((p) => p.item.band)!;
    expect(band).toMatchObject({ col: 0, cols: 1, inset: 0 });
    const over = placed.find((p) => p.item.start === new Date(sweep.at).getTime())!;
    expect(over).toMatchObject({ col: 0, cols: 1, inset: BAND_INSET });
    const free = placed.find((p) => p.item.start === new Date(later.at).getTime())!;
    expect(free.inset).toBe(0);
  });
  it("overlapping items over a band still share the rest side by side", () => {
    const d = "2026-12-10";
    const a = plan(at(d, "14:00"), { workflow_id: "a", workflow: "A", node_id: "x" });
    const b = plan(at(d, "14:10"), { workflow_id: "b", workflow: "B", node_id: "y" });
    const placed = layoutDayColumn(monitorItems([], [...pulse(d), a, b], 0), d).filter((p) => !p.item.band);
    expect(placed.map((p) => [p.col, p.cols, p.inset])).toEqual([[0, 2, 0.3], [1, 2, 0.3]]);
  });
});
