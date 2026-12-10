// Edge cases for the monitor layout helpers: month boundaries, year wrap, midnight-crossing bands, overlap
// clusters and month grouping.
import { describe, expect, it } from "vitest";
import type { WfPlanned, WfRunSummary } from "../lib/workflowTypes";
import { bucketByDay, dayKey, layoutDayColumn, monitorItems, monthEntries, parseDay, plannedItems, runItem, stepCursor, viewRange } from "./monitorLayout";

const at = (day: string, hm: string) => new Date(`${day}T${hm}:00`).toISOString();
const run = (id: string, start: string, end: string | null, status: WfRunSummary["status"] = "done", wf = "w1"): WfRunSummary => ({
  id,
  workflow_id: wf,
  workflow: wf === "w1" ? "Daily notes" : "Other",
  trigger: "Schedule",
  origin: "automatic" as WfRunSummary["origin"],
  trigger_node: "n1",
  trigger_node_name: null,
  status,
  started_at: start,
  finished_at: end,
  steps: 1,
  error: null,
});
const plan = (when: string, extra: Partial<WfPlanned> = {}): WfPlanned => ({ workflow_id: "w2", workflow: "Backup", node_id: "n9", at: when, label: "x", ...extra });

describe("ranges and stepping at boundaries", () => {
  it("every month range is 42 consecutive days, Monday first, containing the whole month", () => {
    for (let m = 0; m < 24; m++) {
      const c = dayKey(new Date(2026 + Math.floor(m / 12), m % 12, 15));
      const { days } = viewRange("month", c);
      expect(days).toHaveLength(42);
      expect(new Set(days).size).toBe(42);
      expect(parseDay(days[0]).getDay()).toBe(1);
      for (let i = 1; i < 42; i++) expect(parseDay(days[i]).getTime() - parseDay(days[i - 1]).getTime()).toBeGreaterThan(20 * 3_600_000);
      const first = new Date(parseDay(c).getFullYear(), parseDay(c).getMonth(), 1);
      const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
      expect(days).toContain(dayKey(first));
      expect(days).toContain(dayKey(last));
    }
  });
  it("month steps from the 31st and across the year", () => {
    expect(stepCursor("month", "2026-01-31", 1)).toBe("2026-02-01");
    expect(stepCursor("month", "2026-12-15", 1)).toBe("2027-01-01");
    expect(stepCursor("month", "2026-01-10", -1)).toBe("2025-12-01");
    expect(stepCursor("week", "2026-12-30", 1)).toBe("2027-01-06");
  });
});

describe("items across midnight and overlap clusters", () => {
  it("a dense planned band that runs past midnight is on both days", () => {
    const p = plan(at("2026-12-09", "22:00"), { repeat: { minutes: 10, every: 10, count: 18, until: at("2026-12-10", "00:50") } });
    const items = plannedItems(p, 0);
    expect(items).toHaveLength(1);
    expect(items[0].band?.count).toBe(18);
    const by = bucketByDay(items, ["2026-12-09", "2026-12-10", "2026-12-11"]);
    expect(by.get("2026-12-09")).toHaveLength(1);
    expect(by.get("2026-12-10")).toHaveLength(1);
    expect(by.get("2026-12-11")).toHaveLength(0);
    const next = layoutDayColumn(items, "2026-12-10")[0];
    expect(next.top).toBe(0);
    expect(next.height).toBeCloseTo(50 / 60, 5);
  });
  it("an API-folded half-hourly repeat (with until) stays one band", () => {
    const p = plan(at("2026-12-09", "00:00"), { repeat: { minutes: 30, every: 30, count: 48, until: at("2026-12-09", "23:30") } });
    expect(plannedItems(p, 0)).toHaveLength(1);
  });
  it("three overlapping runs share the width; one starting as another ends doesn't overlap it", () => {
    const now = new Date(`2026-12-09T23:00:00`).getTime();
    const items = monitorItems(
      [
        run("a", at("2026-12-09", "10:00"), at("2026-12-09", "11:00")),
        run("b", at("2026-12-09", "10:10"), at("2026-12-09", "10:50")),
        run("c", at("2026-12-09", "10:20"), at("2026-12-09", "10:40")),
        run("d", at("2026-12-09", "11:00"), at("2026-12-09", "11:30")),
      ],
      [],
      now,
    );
    const placed = layoutDayColumn(items, "2026-12-09");
    const by = Object.fromEntries(placed.map((p) => [p.item.run!.id, p]));
    expect(by.a.cols).toBe(3);
    expect(new Set([by.a.col, by.b.col, by.c.col]).size).toBe(3);
    expect(by.d.cols).toBe(1);
    expect(by.d.top).toBe(11);
  });
  it("a stopped run with no finish time is a short clickable block, not until now", () => {
    const it = runItem(run("s", at("2026-12-09", "09:00"), null, "stopped"), new Date("2026-12-09T15:00:00").getTime());
    expect(it.end).toBe(it.start);
    expect(it.visualEnd - it.start).toBe(20 * 60_000);
  });
});

describe("month grouping", () => {
  it("an error among finished runs makes the group red, and other workflows stay apart", () => {
    const now = Date.now();
    const items = monitorItems(
      [
        run("1", at("2026-12-09", "01:00"), at("2026-12-09", "01:01")),
        run("2", at("2026-12-09", "04:00"), at("2026-12-09", "04:01"), "error"),
        run("3", at("2026-12-09", "07:00"), at("2026-12-09", "07:01")),
        run("4", at("2026-12-09", "08:00"), at("2026-12-09", "08:01"), "done", "w9"),
      ],
      [],
      now,
    );
    const e = monthEntries(items);
    expect(e).toHaveLength(2);
    const g = e.find((x) => x.kind === "group");
    expect(g && g.kind === "group" && g.status).toBe("error");
    expect(g && g.kind === "group" && g.count).toBe(3);
    expect(g && g.kind === "group" && g.failed).toBe(1);
  });
});
