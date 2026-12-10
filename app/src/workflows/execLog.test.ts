import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOG_PAGE_SIZE,
  NO_FILTERS,
  durationText,
  emptyText,
  historyQuery,
  isFiltered,
  loadLogFilters,
  logTime,
  pageCount,
  pageLabel,
  parseLogFilters,
  saveLogFilters,
  triggerText,
  validFilters,
} from "./execLog";

const range = { start: "2026-06-01", end: "2026-06-07" };

describe("execution log filters", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("parses saved filters and drops anything unknown", () => {
    expect(parseLogFilters(null)).toEqual(NO_FILTERS);
    expect(parseLogFilters("not json")).toEqual(NO_FILTERS);
    expect(parseLogFilters("[1]")).toEqual(NO_FILTERS);
    expect(parseLogFilters(JSON.stringify({ workflowId: "abc", origin: "manual", status: "error" }))).toEqual({
      workflowId: "abc", origin: "manual", status: "error",
    });
    expect(parseLogFilters(JSON.stringify({ workflowId: 3, origin: "robot", status: "weird" }))).toEqual(NO_FILTERS);
  });

  it("keeps filters between visits", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    expect(loadLogFilters()).toEqual(NO_FILTERS);
    saveLogFilters({ workflowId: "w1", origin: "automatic", status: "" });
    expect(loadLogFilters()).toEqual({ workflowId: "w1", origin: "automatic", status: "" });
  });

  it("survives storage that throws", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } });
    expect(loadLogFilters()).toEqual(NO_FILTERS);
    expect(() => saveLogFilters(NO_FILTERS)).not.toThrow();
  });

  it("forgets a workflow that no longer exists", () => {
    const f = { workflowId: "gone", origin: "manual" as const, status: "" as const };
    expect(validFilters(f, ["a", "b"])).toEqual({ ...f, workflowId: "" });
    expect(validFilters(f, null)).toBe(f); // workflows not loaded yet: keep it
    expect(validFilters({ ...f, workflowId: "a" }, ["a"]).workflowId).toBe("a");
  });

  it("knows when something is filtered", () => {
    expect(isFiltered(NO_FILTERS)).toBe(false);
    expect(isFiltered({ ...NO_FILTERS, status: "error" })).toBe(true);
    expect(emptyText(NO_FILTERS, "week")).toBe("Nothing ran this week.");
    expect(emptyText({ ...NO_FILTERS, origin: "manual" }, "day")).toBe("No runs match these filters.");
  });
});

describe("history query and pages", () => {
  it("builds the query, leaving out empty filters", () => {
    expect(historyQuery(range, NO_FILTERS, 0)).toEqual({ ...range, offset: 0, limit: LOG_PAGE_SIZE });
    expect(historyQuery(range, { workflowId: "w1", origin: "automatic", status: "done" }, 2, 10)).toEqual({
      ...range, offset: 20, limit: 10, workflow_id: "w1", origin: "automatic", status: "done",
    });
    expect(historyQuery(range, NO_FILTERS, -3).offset).toBe(0);
  });

  it("labels pages", () => {
    expect(pageLabel(0, 25, 63)).toBe("1–25 of 63");
    expect(pageLabel(50, 13, 63)).toBe("51–63 of 63");
    expect(pageLabel(0, 0, 0)).toBe("No runs");
    expect(pageCount(0)).toBe(1);
    expect(pageCount(25)).toBe(1);
    expect(pageCount(26)).toBe(2);
    expect(pageCount(63, 10)).toBe(7);
  });
});

describe("row labels", () => {
  it("shows the duration", () => {
    const base = { started_at: "2026-06-01T09:00:00Z", finished_at: "2026-06-01T09:01:05Z" };
    expect(durationText({ ...base, status: "running", duration_seconds: null })).toBe("…");
    expect(durationText({ ...base, status: "done", duration_seconds: 65 })).toBe("1 min 5 s");
    expect(durationText({ ...base, status: "done", duration_seconds: 0.2 })).toBe("< 1 s");
    expect(durationText({ ...base, status: "done", duration_seconds: undefined })).toBe("1 min 5 s"); // older answers
    expect(durationText({ ...base, finished_at: null, status: "stopped", duration_seconds: null })).toBe("—");
  });

  it("names the trigger", () => {
    expect(triggerText({ trigger: "Every day", trigger_node_name: "Morning" })).toBe("Morning");
    expect(triggerText({ trigger: "Run now", trigger_node_name: null })).toBe("Run now");
    expect(triggerText({ trigger: "", trigger_node_name: undefined })).toBe("—");
  });

  it("gives the time, with the day on longer ranges", () => {
    const iso = "2026-06-03T09:05:00";
    const t = logTime(iso, true);
    expect(t).toMatch(/9|09/);
    expect(t).not.toContain("·");
    expect(logTime(iso, false)).toContain(" · ");
    expect(logTime(iso, false).endsWith(t)).toBe(true);
    expect(logTime("garbage", true)).toBe("");
  });
});
