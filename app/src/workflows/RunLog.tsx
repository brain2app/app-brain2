// The Monitor's execution log: every run of the range shown above (newest first, by pages), telling apart
// runs the user started (Manual) from runs the workflow started by itself (Automatic). A row opens to show
// the run's steps (while the workflow still keeps them) and a link to the workflow.
import { Fragment, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { workflowApi } from "../lib/api";
import type { WfHistoryPage, WfRun, WfRunOrigin, WfRunSummary } from "../lib/workflowTypes";
import { useApp } from "../store";
import { nodeTitle } from "./catalog";
import type { MonitorView } from "./monitorLayout";
import {
  type LogFilters,
  NO_FILTERS,
  ORIGIN_META,
  RUN_STATUSES,
  STATUS_META,
  durationText,
  emptyText,
  historyQuery,
  isFiltered,
  loadLogFilters,
  logTime,
  pageCount,
  pageLabel,
  saveLogFilters,
  triggerText,
  validFilters,
} from "./execLog";
import { RunSteps } from "./RunSteps";
import { useWorkflows } from "./store";

export function OriginBadge({ origin }: { origin: WfRunOrigin }) {
  const m = ORIGIN_META[origin];
  return (
    <span className={`wf-origin wf-origin-${origin}`} title={m.hint}>
      <Icon name={m.icon} size={13} />
      {m.label}
    </span>
  );
}

const COLS = 8;

export function RunLog({ range, view }: { range: { start: string; end: string }; view: MonitorView }) {
  const workflows = useWorkflows((s) => s.workflows);
  const loaded = useWorkflows((s) => s.loaded);
  const live = useWorkflows((s) => s.live);
  const [filters, setFiltersState] = useState<LogFilters>(loadLogFilters);
  // The page belongs to a range: a new range (or new filters) starts on its first page.
  const rangeKey = `${range.start}:${range.end}`;
  const [paging, setPaging] = useState({ rangeKey, page: 0 });
  const page = paging.rangeKey === rangeKey ? paging.page : 0;
  const setPage = (p: number) => setPaging({ rangeKey, page: p });
  const [data, setData] = useState<(WfHistoryPage & { key: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const f = validFilters(filters, loaded ? workflows.map((w) => w.id) : null);
  const setFilters = (patch: Partial<LogFilters>) => {
    const next = { ...f, ...patch };
    setFiltersState(next);
    saveLogFilters(next);
    setPage(0);
    setOpen(null);
  };
  useEffect(() => setOpen(null), [rangeKey]);

  const query = historyQuery(range, f, page);
  const key = JSON.stringify(query);
  useEffect(() => {
    let alive = true;
    const load = () =>
      workflowApi
        .history(query)
        .then((d) => {
          if (!alive) return;
          // Past the last page (runs went away, or a filter shrank the list): go to the last one.
          if (d.total > 0 && d.runs.length === 0 && page > 0) setPage(pageCount(d.total) - 1);
          else (setData({ ...d, key }), setError(null));
        })
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    const t = window.setTimeout(load, data ? 300 : 0);
    const every = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearTimeout(t);
      window.clearInterval(every);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, live]);

  const shown = data?.key === key ? data : null;
  const pages = shown ? pageCount(shown.total) : 1;
  const counts = shown?.counts;
  const oneDay = range.start === range.end;

  return (
    <section className="wf-log" aria-label="Execution log">
      <div className="wf-log-head">
        <div className="wf-log-title">
          <strong>Execution log</strong>
          <span className="muted tiny">
            Every run of this {view}, newest first. <OriginBadge origin="manual" /> you started it ·{" "}
            <OriginBadge origin="automatic" /> the workflow started by itself
          </span>
        </div>
        <div className="wf-log-filters">
          <select className="select select-small" aria-label="Workflow" value={f.workflowId} onChange={(e) => setFilters({ workflowId: e.target.value })}>
            <option value="">All workflows</option>
            {[...workflows].sort((a, b) => a.name.localeCompare(b.name)).map((w) => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
          </select>
          <div className="segmented small wf-log-origin" role="radiogroup" aria-label="Origin">
            {(["", "manual", "automatic"] as const).map((o) => (
              <button key={o || "all"} role="radio" aria-checked={f.origin === o} className={f.origin === o ? "active" : ""}
                onClick={() => setFilters({ origin: o })} title={o ? ORIGIN_META[o].hint : "Manual and automatic runs"}>
                {o && <Icon name={ORIGIN_META[o].icon} size={14} />}
                {o ? ORIGIN_META[o].label : "All"}
                {counts && <span className="wf-log-count">{counts[o || "all"]}</span>}
              </button>
            ))}
          </div>
          <select className="select select-small" aria-label="Status" value={f.status} onChange={(e) => setFilters({ status: e.target.value as LogFilters["status"] })}>
            <option value="">Any status</option>
            {RUN_STATUSES.map((s) => <option key={s} value={s}>{STATUS_META[s].label}</option>)}
          </select>
          {isFiltered(f) && (
            <button className="btn btn-small" onClick={() => setFilters(NO_FILTERS)} title="Show every run">Clear</button>
          )}
        </div>
      </div>

      {error ? (
        <p className="danger-text small">{error}</p>
      ) : !shown ? (
        <div className="center wf-log-loading"><Spinner /></div>
      ) : shown.runs.length === 0 ? (
        <div className="wf-log-empty muted small">
          <Icon name={isFiltered(f) ? "filter_alt_off" : "history"} size={24} />
          {emptyText(f, view)}
        </div>
      ) : (
        <div className="wf-log-scroll">
          <table className="wf-log-table">
            <thead>
              <tr>
                <th>{oneDay ? "Time" : "When"}</th>
                <th>Workflow</th>
                <th>Trigger</th>
                <th>Origin</th>
                <th>Status</th>
                <th className="num">Duration</th>
                <th className="num">Steps</th>
                <th aria-label="Details" />
              </tr>
            </thead>
            <tbody>
              {shown.runs.map((r) => (
                <Fragment key={r.id}>
                  <tr className={`wf-log-row st-${r.status}${open === r.id ? " open" : ""}`} tabIndex={0} aria-expanded={open === r.id}
                    onClick={() => setOpen(open === r.id ? null : r.id)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                      e.preventDefault();
                      setOpen(open === r.id ? null : r.id);
                    }}>
                    <td className="wf-log-time" title={new Date(r.started_at).toLocaleString()}>{logTime(r.started_at, oneDay)}</td>
                    <td className="wf-log-wf"><span>{r.workflow}</span></td>
                    <td className="wf-log-trigger" title={r.trigger}><span>{triggerText(r)}</span></td>
                    <td><OriginBadge origin={r.origin} /></td>
                    <td>
                      <span className={`wf-log-status st-${r.status}`}>
                        <Icon name={STATUS_META[r.status].icon} size={15} />
                        {STATUS_META[r.status].label}
                      </span>
                    </td>
                    <td className="num">{durationText(r)}</td>
                    <td className="num">{r.steps}</td>
                    <td className="wf-log-chev"><Icon name={open === r.id ? "expand_less" : "expand_more"} size={18} /></td>
                  </tr>
                  {open === r.id && (
                    <tr className="wf-log-detail">
                      <td colSpan={COLS}>
                        <RunDetail summary={r} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {shown && shown.total > 0 && (
        <div className="wf-log-pager muted small">
          <span>{pageLabel(shown.offset, shown.runs.length, shown.total)}</span>
          {pages > 1 && (
            <>
              <button className="icon-button" disabled={page === 0} onClick={() => (setPage(page - 1), setOpen(null))} title="Newer runs" aria-label="Newer runs">
                <Icon name="chevron_left" size={18} />
              </button>
              <span className="wf-log-page">Page {page + 1} of {pages}</span>
              <button className="icon-button" disabled={page >= pages - 1} onClick={() => (setPage(page + 1), setOpen(null))} title="Older runs" aria-label="Older runs">
                <Icon name="chevron_right" size={18} />
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** An open row: the run's steps (from the workflow's kept runs) and a link to the workflow. */
function RunDetail({ summary }: { summary: WfRunSummary }) {
  const navigate = useApp((s) => s.navigate);
  const wf = useWorkflows((s) => s.workflows.find((w) => w.id === summary.workflow_id));
  const live = useWorkflows((s) => s.live[summary.workflow_id]);
  const [runs, setRuns] = useState<WfRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const liveTick = live?.id === summary.id ? `${live.status}:${live.steps.length}` : "";
  useEffect(() => {
    let alive = true;
    workflowApi
      .runs(summary.workflow_id)
      .then((r) => alive && setRuns(r))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [summary.workflow_id, liveTick]);
  const label = useMemo(() => {
    const nodes = wf?.nodes ?? [];
    return (id: string) => {
      const n = nodes.find((x) => x.id === id);
      return n ? nodeTitle({ type: n.type, data: n.data }) : "Removed node";
    };
  }, [wf]);
  const run = runs?.find((r) => r.id === summary.id);
  return (
    <div className="wf-log-steps">
      <div className="wf-log-steps-head">
        <span className="muted tiny">
          {new Date(summary.started_at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })}
          {summary.trigger && ` · ${summary.trigger}`}
        </span>
        <span className="spacer" />
        {wf ? (
          <button className="btn btn-small" onClick={() => navigate({ module: "workflow", workflowId: wf.id, runId: summary.id, runSummary: summary })}>
            <Icon name="open_in_new" size={14} /> Open workflow
          </button>
        ) : (
          <span className="muted tiny">This workflow was deleted</span>
        )}
      </div>
      {summary.error && <pre className="danger-text small wf-log-error">{summary.error}</pre>}
      {error ? (
        <p className="danger-text small">{error}</p>
      ) : !runs ? (
        <Spinner />
      ) : run ? (
        run.steps.length ? <RunSteps run={run} label={label} /> : <p className="muted small">No steps yet.</p>
      ) : (
        <p className="muted small wf-old-run-note">
          <Icon name="history" size={14} />
          <span>Its steps and outputs are no longer kept: a workflow keeps its latest 50 runs. The log keeps a one-line summary of every run.</span>
        </p>
      )}
    </div>
  );
}
