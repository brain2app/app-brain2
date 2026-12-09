import { afterEach, describe, expect, it, vi } from "vitest";
import type { MonitorSchedule, WfRun, Workflow } from "../lib/workflowTypes";

const navigate = vi.fn();
const setState = vi.fn();
vi.mock("../lib/api", () => ({ pauseApi: { get: vi.fn(), set: vi.fn() } }));
vi.mock("../store", () => ({ useApp: { getState: () => ({ navigate }), setState } }));

const { agoText, lastRunText, scheduleCountText, scheduleNames, sortWorkflows, totalsText } = await import("./settingsList");
const { goToMonitor, goToWorkflow, goToWorkflows } = await import("./settingsActions");
const { WORKFLOW_TAB_EVENT, WORKFLOW_TAB_KEY } = await import("./pause");

const wf = (id: string, over: Partial<Workflow> = {}): Workflow => ({
  id, name: id, enabled: true, nodes: [], edges: [], sort_order: 0, created_at: "", updated_at: "", ...over,
});
const run = (over: Partial<WfRun>): WfRun => ({
  id: "r", workflow_id: "w", trigger: "Run now", origin: "manual", trigger_node: null, started_at: "", finished_at: null,
  status: "done", steps: [], ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  navigate.mockClear();
  setState.mockClear();
});

describe("Settings → Workflow list", () => {
  it("words schedule counts", () => {
    expect(scheduleCountText(0)).toBe("No schedules");
    expect(scheduleCountText(undefined)).toBe("No schedules");
    expect(scheduleCountText(1)).toBe("1 schedule");
    expect(scheduleCountText(2)).toBe("2 schedules");
  });

  it("sorts like the Workflow home and totals the list", () => {
    const list = [wf("b", { sort_order: 1 }), wf("z", { sort_order: 0, enabled: false }), wf("a", { sort_order: 1, schedule_count: 2 })];
    expect(sortWorkflows(list).map((w) => w.id)).toEqual(["z", "a", "b"]);
    expect(list.map((w) => w.id)).toEqual(["b", "z", "a"]); // not mutated
    expect(totalsText(list)).toBe("3 workflows · 2 active · 2 schedules");
    expect(totalsText([wf("x", { schedule_count: 1 })])).toBe("1 workflow · 1 active · 1 schedule");
    expect(totalsText([wf("x", { enabled: false })])).toBe("1 workflow · 0 active · no schedules");
  });

  it("describes the last run", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    expect(agoText("nope", now)).toBe("");
    expect(agoText("2026-12-08T11:59:40Z", now)).toBe("just now");
    expect(lastRunText(null, now)).toBe("Never run");
    expect(lastRunText(run({ status: "done", started_at: "2026-12-08T11:50:00Z", finished_at: "2026-12-08T11:55:00Z" }), now)).toBe(
      "Finished 5 min ago · manual",
    );
    expect(lastRunText(run({ status: "error", origin: "automatic", started_at: "2026-12-08T09:00:00Z" }), now)).toBe(
      "Failed 3 h ago · automatic",
    );
    expect(lastRunText(run({ status: "running", started_at: "2026-12-08T11:58:00Z" }), now)).toBe("Running · started 2 min ago");
  });

  it("names each workflow's schedules", () => {
    const s = (workflow_id: string, kind: MonitorSchedule["kind"], node: string | null): MonitorSchedule => ({
      id: `${workflow_id}:${node}`, workflow_id, node_id: "n", kind, clock_id: "os", enabled: true, node,
    });
    expect(scheduleNames([s("a", "schedule", "Every morning"), s("a", "file", "File changed"), s("b", "always", null)])).toEqual({
      a: ["Every morning (On Schedule)", "File changed"],
      b: ["Always on"],
    });
  });

  it("goes to a workflow, the monitor or the home, closing Settings", () => {
    const store = new Map<string, string>();
    const target = new EventTarget();
    vi.stubGlobal("localStorage", { setItem: (k: string, v: string) => store.set(k, v), getItem: (k: string) => store.get(k) ?? null });
    vi.stubGlobal("window", target);
    const seen: string[] = [];
    target.addEventListener(WORKFLOW_TAB_EVENT, (e) => seen.push((e as CustomEvent).detail));

    goToWorkflow("w1");
    expect(setState).toHaveBeenLastCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenLastCalledWith({ module: "workflow", workflowId: "w1" });

    goToMonitor();
    expect(setState).toHaveBeenCalledTimes(2);
    expect(store.get(WORKFLOW_TAB_KEY)).toBe("monitor");
    expect(navigate).toHaveBeenLastCalledWith({ module: "workflows" });

    goToWorkflows();
    expect(setState).toHaveBeenCalledTimes(3);
    expect(store.get(WORKFLOW_TAB_KEY)).toBe("workflows");
    expect(seen).toEqual(["monitor", "workflows"]);
  });
});
