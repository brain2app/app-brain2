import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WfPlanned, WfRunSummary } from "../lib/workflowTypes";
import {
  MIN_VISUAL_MS,
  MONITOR_VIEW_KEY,
  PLANNED_MS,
  bucketByDay,
  bucketByHour,
  firstHour,
  layoutDayColumn,
  loadMonitorView,
  monitorCounts,
  monitorItems,
  monthEntries,
  onDay,
  plannedItems,
  runItem,
  saveMonitorView,
  stepCursor,
  viewRange,
  viewTitle,
  weekStart,
} from "./monitorLayout";

const at = (day: string, hm: string) => new Date(`${day}T${hm}:00`).toISOString();
const run = (id: string, start: string, end: string | null, status: WfRunSummary["status"] = "done"): WfRunSummary => ({
  id,
  workflow_id: "w1",
  workflow: "Daily notes",
  trigger: "Schedule",
  origin: "automatic" as WfRunSummary["origin"],
  trigger_node: "n1",
  trigger_node_name: "Every morning",
  status,
  started_at: start,
  finished_at: end,
  steps: 2,
  error: null,
});
const plan = (when: string, extra: Partial<WfPlanned> = {}): WfPlanned => ({ workflow_id: "w2", workflow: "Backup", node_id: "n9", at: when, label: "Every day at 09:00", ...extra });

describe("view range", () => {
  it("day is one day", () => {
    expect(viewRange("day", "2026-12-08")).toEqual({ start: "2026-12-08", end: "2026-12-08", days: ["2026-12-08"] });
  });
  it("week runs Monday to Sunday", () => {
    // 2026-12-08 is a Tuesday
    const r = viewRange("week", "2026-12-08");
    expect(r.start).toBe("2026-12-07");
    expect(r.end).toBe("2026-12-13");
    expect(r.days).toHaveLength(7);
    expect(weekStart("2026-12-13")).toBe("2026-12-07");
    expect(weekStart("2026-12-07")).toBe("2026-12-07");
  });
  it("month is six whole weeks (42 days, the API's limit) from the Monday on or before the 1st", () => {
    const r = viewRange("month", "2026-12-20");
    expect(r.start).toBe("2026-11-30"); // Dec 1st 2026 is a Tuesday
    expect(r.days).toHaveLength(42);
    expect(r.end).toBe("2027-01-10");
    expect(r.days).toContain("2026-12-31");
  });
  it("steps by a day, a week or a month", () => {
    expect(stepCursor("day", "2026-12-31", 1)).toBe("2027-01-01");
    expect(stepCursor("week", "2026-12-08", -1)).toBe("2026-12-01");
    expect(stepCursor("month", "2026-12-08", 1)).toBe("2027-01-01");
    expect(stepCursor("month", "2026-03-31", -1)).toBe("2026-02-01");
  });
  it("titles the week across months and years", () => {
    expect(viewTitle("week", "2026-12-08", "en-US").replace(/\s/g, " ")).toBe("Dec 7 – 13, 2026");
    expect(viewTitle("week", "2026-12-30", "en-US").replace(/\s/g, " ")).toBe("Dec 28, 2026 – Jan 3, 2027");
    expect(viewTitle("month", "2026-12-08", "en-US")).toBe("December 2026");
  });
});

describe("view preference", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  it("defaults to day and remembers the choice", () => {
    expect(loadMonitorView()).toBe("day");
    saveMonitorView("month");
    expect(localStorage.getItem(MONITOR_VIEW_KEY)).toBe("month");
    expect(loadMonitorView()).toBe("month");
    localStorage.setItem(MONITOR_VIEW_KEY, "agenda");
    expect(loadMonitorView()).toBe("day");
  });
  it("falls back to day when storage isn't there", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(loadMonitorView()).toBe("day");
    expect(() => saveMonitorView("week")).not.toThrow();
  });
});

describe("items", () => {
  it("a finished run spans start to finish, and short runs get a clickable height", () => {
    const it = runItem(run("a", at("2026-12-08", "09:00"), at("2026-12-08", "09:00").replace(":00.000", ":05.000")), 0);
    expect(it.kind).toBe("run");
    expect(it.visualEnd - it.start).toBe(MIN_VISUAL_MS);
    expect(it.detail).toBe("Every morning");
  });
  it("a running run grows until now", () => {
    const start = at("2026-12-08", "09:00");
    const now = new Date(start).getTime() + 3 * 3_600_000;
    const it = runItem(run("b", start, null, "running"), now);
    expect(it.end).toBe(now);
    expect(it.visualEnd).toBe(now);
  });
  it("a single planned run is a fixed-size block", () => {
    const [it] = plannedItems(plan(at("2026-12-09", "09:00")), 0);
    expect(it.visualEnd - it.start).toBe(PLANNED_MS);
    expect(it.band).toBeUndefined();
  });
  it("an hourly repeat from the day answer is unfolded, a 5-minute one is one band", () => {
    const hourly = plannedItems(plan(at("2026-12-09", "09:00"), { repeat: { minutes: 60, count: 4 } }), 0);
    expect(hourly).toHaveLength(4);
    expect(new Date(hourly[3].start).getHours()).toBe(12);
    const dense = plannedItems(plan(at("2026-12-09", "09:00"), { repeat: { minutes: 5, count: 13 } }), 1);
    expect(dense).toHaveLength(1);
    expect(dense[0].band).toEqual({ every: 5, count: 13 });
    expect(new Date(dense[0].end).getHours()).toBe(10);
  });
  it("a dense repeat from a range answer is a band until its last run", () => {
    const [it] = plannedItems(plan(at("2026-12-09", "00:00"), { repeat: { minutes: 30, every: 30, count: 48, until: at("2026-12-09", "23:30") } }), 0);
    expect(it.band).toEqual({ every: 30, count: 48 });
    expect(new Date(it.end).getHours()).toBe(23);
  });
  it("counts ran, failed, running and planned (bands count each run)", () => {
    const runs = [run("a", at("2026-12-08", "01:00"), at("2026-12-08", "01:01")), run("b", at("2026-12-08", "02:00"), at("2026-12-08", "02:01"), "error"), run("c", at("2026-12-08", "03:00"), null, "running")];
    const planned = [plan(at("2026-12-08", "09:00")), plan(at("2026-12-08", "10:00"), { repeat: { minutes: 5, count: 10 } })];
    expect(monitorCounts(runs, planned)).toEqual({ ran: 2, failed: 1, running: 1, planned: 11 });
  });
});

describe("bucket by day and hour", () => {
  const days = viewRange("week", "2026-12-08").days;
  const items = monitorItems(
    [
      run("a", at("2026-12-08", "09:15"), at("2026-12-08", "09:16")),
      run("night", at("2026-12-09", "23:30"), at("2026-12-10", "00:40")),
      run("old", at("2026-12-01", "09:00"), at("2026-12-01", "09:01")),
    ],
    [plan(at("2026-12-11", "09:00")), plan(at("2026-12-11", "09:00"), { workflow_id: "w3", workflow: "Report" })],
    0,
  );
  it("puts each item on its days (crossing midnight: both) and skips days outside the range", () => {
    const by = bucketByDay(items, days);
    expect([...by.keys()]).toEqual(days);
    expect(by.get("2026-12-08")!.map((i) => i.key)).toEqual(["r:a"]);
    expect(by.get("2026-12-09")!.map((i) => i.key)).toEqual(["r:night"]);
    expect(by.get("2026-12-10")!.map((i) => i.key)).toEqual(["r:night"]);
    expect(by.get("2026-12-11")).toHaveLength(2);
    expect([...by.values()].flat().some((i) => i.key === "r:old")).toBe(false);
  });
  it("a run that ends exactly at midnight is not on the next day", () => {
    const [it] = monitorItems([run("m", at("2026-12-08", "23:00"), new Date(2026, 11, 9).toISOString())], [], 0);
    expect(onDay(it, "2026-12-08")).toBe(true);
    expect(onDay(it, "2026-12-09")).toBe(false);
  });
  it("counts items per hour", () => {
    const h = bucketByHour(items, "2026-12-11");
    expect(h[9]).toBe(2);
    expect(h.reduce((a, b) => a + b, 0)).toBe(2);
    expect(bucketByHour(items, "2026-12-10")[0]).toBe(1); // continues from the day before: counted at midnight
  });
  it("lays out overlapping items side by side and clips at midnight", () => {
    const col = layoutDayColumn(items, "2026-12-11");
    expect(col.map((p) => [p.col, p.cols])).toEqual([[0, 2], [1, 2]]);
    expect(col[0].top).toBe(9);
    expect(col[0].height).toBe(0.5);
    const night = layoutDayColumn(items, "2026-12-09")[0];
    expect(night.top).toBe(23.5);
    expect(night.top + night.height).toBe(24);
    const next = layoutDayColumn(items, "2026-12-10")[0];
    expect(next.top).toBe(0);
    expect(next.height).toBeCloseTo(40 / 60);
  });
  it("items that don't overlap each get the whole width", () => {
    const seq = monitorItems([run("x", at("2026-12-08", "08:00"), at("2026-12-08", "08:30")), run("y", at("2026-12-08", "09:00"), at("2026-12-08", "09:10"))], [], 0);
    expect(layoutDayColumn(seq, "2026-12-08").map((p) => p.cols)).toEqual([1, 1]);
  });
  it("scrolls near now on a range with today, else near the first item", () => {
    expect(firstHour(items, days, "2026-12-08", new Date(2026, 11, 8, 15, 0))).toBe(13);
    expect(firstHour(items, days, "2026-12-20", new Date(2026, 11, 20, 15, 0))).toBe(8);
    expect(firstHour([], days, "2026-12-20", new Date())).toBe(7);
  });
});

describe("month entries", () => {
  const day = "2026-12-08";
  const sweep = (h: number, status: WfRunSummary["status"] = "done") => ({ ...run(`s${h}`, at(day, `${String(h).padStart(2, "0")}:00`), at(day, `${String(h).padStart(2, "0")}:01`), status), workflow_id: "w5", workflow: "Inbox sweep" });
  it("folds a workflow's many runs of a day into one entry with the worst status", () => {
    const items = monitorItems([sweep(0), sweep(3, "error"), sweep(6), run("a", at(day, "09:15"), at(day, "09:16"))], [plan(at(day, "10:00"))], 0);
    const e = monthEntries(items);
    expect(e.map((x) => x.kind)).toEqual(["group", "item", "item"]);
    const g = e[0];
    expect(g.kind === "group" && [g.workflow, g.count, g.failed, g.status, g.of]).toEqual(["Inbox sweep", 3, 1, "error", "run"]);
  });
  it("keeps a running group visible as running, and planned runs apart from runs", () => {
    const items = monitorItems([sweep(1), sweep(2), sweep(4, "running")], [0, 1, 2].map((i) => ({ ...plan(at(day, `2${i}:00`)), workflow_id: "w5", workflow: "Inbox sweep" })), Date.now());
    const e = monthEntries(items);
    expect(e.map((x) => (x.kind === "group" ? `${x.of}:${x.status ?? "-"}:${x.count}` : x.key))).toEqual(["run:running:3", "planned:-:3"]);
  });
  it("leaves two or fewer alone, but a band of dense runs is a group", () => {
    expect(monthEntries(monitorItems([sweep(1), sweep(2)], [], 0)).every((x) => x.kind === "item")).toBe(true);
    const band = monitorItems([], [plan(at(day, "00:00"), { repeat: { minutes: 5, every: 5, count: 288, until: at(day, "23:55") } })], 0);
    const [g] = monthEntries(band);
    expect(g.kind === "group" && g.count).toBe(288);
  });
});

describe("time grid folds runs drawn over each other", () => {
  const day = "2026-12-09";
  const tick = (m: number, status: WfRunSummary["status"] = "done") => {
    const hm = (x: number) => `01:${String(x).padStart(2, "0")}`;
    return { ...run(`t${m}`, at(day, hm(m)), at(day, hm(m)).replace(":00.000Z", ":02.000Z"), status), workflow_id: "w7", workflow: "Auto tick" };
  };
  it("a run every minute is one block with a count, the worst status and the latest run", () => {
    const runs = Array.from({ length: 18 }, (_, i) => tick(i + 8, i === 5 ? "error" : "done"));
    const placed = layoutDayColumn(monitorItems(runs, [], 0), day);
    expect(placed).toHaveLength(1);
    const [p] = placed;
    expect([p.cols, p.item.group?.count, p.item.group?.failed, p.item.status, p.item.run?.id]).toEqual([1, 18, 1, "error", "t25"]);
    expect(p.item.start).toBe(new Date(at(day, "01:08")).getTime());
    expect(p.item.group?.runs.map((r) => r.id)).toEqual(runs.map((r) => r.id));
  });
  it("keeps other workflows, a running run and runs far apart on their own", () => {
    const other = run("o", at(day, "01:10"), at(day, "01:11"));
    const placed = layoutDayColumn(monitorItems([tick(8), tick(9), tick(10, "running"), other, tick(50)], [], 0), day);
    const keys = placed.map((p) => `${p.item.key}:${p.item.group?.count ?? 1}`).sort();
    expect(keys).toEqual(["g:r:t8:2", "r:o:1", "r:t10:1", "r:t50:1"]);
    expect(Math.max(...placed.map((p) => p.cols))).toBe(3); // the grouped runs, the running one, the other workflow
  });
  it("moves a band's label below the runs on its top, keeping the band's width", () => {
    const band = plan(at(day, "01:00"), { repeat: { minutes: 1, every: 1, count: 600, until: at(day, "10:59") } });
    const placed = layoutDayColumn(monitorItems([tick(8), tick(9)], [band], 0), day);
    const b = placed.find((p) => p.item.band)!;
    const g = placed.find((p) => p.item.group)!;
    expect(b.covered).toBeFalsy();
    expect(b.labelTop).toBeCloseTo(g.top + g.height - b.top);
    expect(g.inset).toBeGreaterThan(0);
    expect(layoutDayColumn(monitorItems([], [band], 0), day)[0].labelTop).toBeUndefined();
  });
  it("squeezes a band into its strip when items leave no room for its label", () => {
    const band = plan(at(day, "01:00"), { repeat: { minutes: 1, every: 1, count: 50, until: at(day, "01:49") } });
    const placed = layoutDayColumn(monitorItems([tick(8), tick(9)], [band], 0), day);
    const b = placed.find((p) => p.item.band)!;
    expect(b.covered).toBe(true);
    expect(b.labelTop).toBeUndefined();
  });
});
