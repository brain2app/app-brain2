// The Monitor's execution log: filters (kept between visits), the history query, and labels.
import type { WfHistoryQuery, WfRun, WfRunOrigin, WfRunSummary } from "../lib/workflowTypes";
import { tookLabel } from "./monitorLayout";

export const LOG_PAGE_SIZE = 25;
const KEY = "brain2.workflow.logFilters";

export interface LogFilters {
  /** "" = every workflow */
  workflowId: string;
  origin: "" | WfRunOrigin;
  status: "" | WfRun["status"];
}

export const NO_FILTERS: LogFilters = { workflowId: "", origin: "", status: "" };
export const RUN_STATUSES: WfRun["status"][] = ["running", "done", "error", "stopped"];

export const ORIGIN_META: Record<WfRunOrigin, { label: string; icon: string; hint: string }> = {
  manual: { label: "Manual", icon: "touch_app", hint: "Started by you, from the app (Run)" },
  automatic: { label: "Automatic", icon: "bolt", hint: "Started by the workflow itself: a schedule, a change or an app event" },
};

export const STATUS_META: Record<WfRun["status"], { label: string; icon: string }> = {
  running: { label: "Running", icon: "progress_activity" },
  done: { label: "Finished", icon: "check_circle" },
  error: { label: "Failed", icon: "error" },
  stopped: { label: "Stopped", icon: "block" },
};

/** Reads the saved filters; anything unknown falls back to "all". */
export function parseLogFilters(raw: string | null): LogFilters {
  let v: Partial<Record<keyof LogFilters, unknown>> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) v = parsed;
  } catch {
    /* damaged value: start over */
  }
  return {
    workflowId: typeof v.workflowId === "string" ? v.workflowId : "",
    origin: v.origin === "manual" || v.origin === "automatic" ? v.origin : "",
    status: typeof v.status === "string" && (RUN_STATUSES as string[]).includes(v.status) ? (v.status as WfRun["status"]) : "",
  };
}

export function loadLogFilters(): LogFilters {
  try {
    return parseLogFilters(localStorage.getItem(KEY));
  } catch {
    return { ...NO_FILTERS };
  }
}

export function saveLogFilters(f: LogFilters) {
  try {
    localStorage.setItem(KEY, JSON.stringify(f));
  } catch {
    /* private mode / full storage: filters just aren't kept */
  }
}

/** A workflow filter that names a workflow that no longer exists shows every workflow instead. */
export function validFilters(f: LogFilters, workflowIds: string[] | null): LogFilters {
  return workflowIds && f.workflowId && !workflowIds.includes(f.workflowId) ? { ...f, workflowId: "" } : f;
}

export const isFiltered = (f: LogFilters) => !!(f.workflowId || f.origin || f.status);

export function historyQuery(range: { start: string; end: string }, f: LogFilters, page: number, size = LOG_PAGE_SIZE): WfHistoryQuery {
  const q: WfHistoryQuery = { start: range.start, end: range.end, offset: Math.max(0, page) * size, limit: size };
  if (f.workflowId) q.workflow_id = f.workflowId;
  if (f.origin) q.origin = f.origin;
  if (f.status) q.status = f.status;
  return q;
}

/** "1–25 of 63" (en dash), or "No runs". */
export function pageLabel(offset: number, shown: number, total: number): string {
  if (!total || !shown) return total ? `${total} runs` : "No runs";
  return `${offset + 1}–${offset + shown} of ${total}`;
}

export const pageCount = (total: number, size = LOG_PAGE_SIZE) => Math.max(1, Math.ceil(total / size));

/** The run's start: the time on a one-day log, else day and time. */
export function logTime(iso: string, oneDay: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return oneDay ? time : `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} · ${time}`;
}

/** How long the run took ("…" while it runs, "—" when unknown). */
export function durationText(r: Pick<WfRunSummary, "status" | "duration_seconds" | "started_at" | "finished_at">): string {
  if (r.status === "running") return "…";
  let s = r.duration_seconds;
  if (s == null && r.finished_at) {
    const ms = new Date(r.finished_at).getTime() - new Date(r.started_at).getTime();
    s = Number.isNaN(ms) ? null : ms / 1000;
  }
  if (s == null) return "—";
  return s < 1 ? "< 1 s" : tookLabel(s);
}

/** The WHEN node the run started from: its name, else the run's trigger label. */
export const triggerText = (r: Pick<WfRunSummary, "trigger" | "trigger_node_name">) => r.trigger_node_name || r.trigger || "—";

/** What to say when the log is empty. */
export function emptyText(f: LogFilters, view: "day" | "week" | "month"): string {
  if (isFiltered(f)) return "No runs match these filters.";
  return `Nothing ran this ${view}.`;
}
