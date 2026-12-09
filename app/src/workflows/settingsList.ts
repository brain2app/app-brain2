// Settings → Workflow: the rules behind the workflow list (order, schedule counts, last run text).
import type { MonitorSchedule, MonitorScheduleKind, WfRun, Workflow } from "../lib/workflowTypes";

/** The WHEN node each kind of monitor schedule comes from. */
export const SCHEDULE_KIND_LABEL: Record<MonitorScheduleKind, string> = {
  schedule: "On Schedule",
  always: "Always on",
  file: "File changed",
  repo: "Repo changed",
  calendar: "Calendar event",
};

const RUN_STATUS: Record<WfRun["status"], string> = { running: "Running", done: "Finished", error: "Failed", stopped: "Stopped" };

/** "No schedules", "1 schedule", "3 schedules". */
export function scheduleCountText(n: number | undefined): string {
  const c = Math.max(0, n ?? 0);
  if (!c) return "No schedules";
  return `${c} schedule${c === 1 ? "" : "s"}`;
}

/** Workflows as the Workflow home lists them: by sort order, then name. */
export function sortWorkflows(list: Workflow[]): Workflow[] {
  return [...list].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name));
}

/** How long ago, in words ("just now", "5 min ago", "3 h ago", or the date). */
export function agoText(iso: string, now: Date = new Date()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.round((now.getTime() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

/** The last run of a workflow, in words: "Never run", "Running", "Finished 5 min ago (manual)". */
export function lastRunText(run: WfRun | null | undefined, now: Date = new Date()): string {
  if (!run) return "Never run";
  if (run.status === "running") return `Running · started ${agoText(run.started_at, now)}`;
  const when = agoText(run.finished_at ?? run.started_at, now);
  const origin = run.origin === "manual" ? "manual" : run.origin === "automatic" ? "automatic" : "";
  return `${RUN_STATUS[run.status]} ${when}${origin ? ` · ${origin}` : ""}`.trim();
}

/** Per workflow: the names of its monitor schedules ("Every morning (On Schedule)"), for the count's tooltip. */
export function scheduleNames(schedules: MonitorSchedule[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const s of schedules) {
    const kind = SCHEDULE_KIND_LABEL[s.kind] ?? s.kind;
    const name = s.node && s.node !== kind ? `${s.node} (${kind})` : kind;
    (out[s.workflow_id] ??= []).push(name);
  }
  return out;
}

/** Totals shown above the list: "3 workflows · 2 active · 4 schedules". */
export function totalsText(list: Workflow[]): string {
  const active = list.filter((w) => w.enabled).length;
  const schedules = list.reduce((n, w) => n + Math.max(0, w.schedule_count ?? 0), 0);
  return [
    `${list.length} workflow${list.length === 1 ? "" : "s"}`,
    `${active} active`,
    schedules ? scheduleCountText(schedules).toLowerCase() : "no schedules",
  ].join(" · ");
}
