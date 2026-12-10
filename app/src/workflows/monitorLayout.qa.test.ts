import { describe, expect, it } from "vitest";
import type { WfPlanned } from "../lib/workflowTypes";
import { layoutDayColumn, monitorItems, monthEntries, bucketByDay } from "./monitorLayout";

const at = (d: string, h: number, m: number) => new Date(`${d}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`).toISOString();
const plan = (iso: string, extra: Partial<WfPlanned> = {}): WfPlanned =>
  ({ workflow_id: "w1", workflow: "Pulse", node_id: "n1", node: "Pulse time", label: "CRON", at: iso, kind: "schedule", ...extra }) as WfPlanned;

describe("QA: folding across midnight and mixed items", () => {
  it("a dense chain over midnight becomes one band per local day", () => {
    const p = [at("2026-12-10", 23, 40), at("2026-12-10", 23, 50), at("2026-12-11", 0, 0), at("2026-12-11", 0, 10)].map((x) => plan(x));
    const items = monitorItems([], p, Date.now());
    const bands = items.filter((i) => i.band);
    expect(bands).toHaveLength(2);
    expect(bands.map((b) => b.band!.count)).toEqual([2, 2]);
    const byDay = bucketByDay(items, ["2026-12-10", "2026-12-11"]);
    expect(monthEntries(byDay.get("2026-12-10")!).reduce((n, e) => n + (e.kind === "group" ? e.count : e.item.band?.count ?? 1), 0)).toBe(2);
  });
  it("a single planned run stays a block and is not inset without a band", () => {
    const items = monitorItems([], [plan(at("2026-12-10", 9, 0)), plan(at("2026-12-10", 9, 0), { workflow_id: "w2", workflow: "Other" })], Date.now());
    const placed = layoutDayColumn(items, "2026-12-10");
    expect(placed.every((p) => !p.item.band && p.inset === 0)).toBe(true);
    expect(placed.map((p) => p.cols)).toEqual([2, 2]);
  });
});
