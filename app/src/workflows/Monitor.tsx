// Workflow monitor: one day at a time (today by default) — what ran, what is running, what is planned.
// Past days come from the run history; planned runs come from the active workflows' schedule and
// calendar triggers. Vault / repo triggers can't be predicted, so they're listed as "listening".
import { useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { workflowApi } from "../lib/api";
import type { WfMonitorDay, WfPlanned, WfRunSummary } from "../lib/workflowTypes";
import { useApp } from "../store";
import { alwaysStatusText } from "./always";
import { watchStatusText } from "./filewatch";
import { repoStatusText } from "./repowatch";
import { useWorkflows } from "./store";

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (k: string) => {
  const [y, m, d] = k.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const shift = (k: string, days: number) => {
  const d = parseDay(k);
  d.setDate(d.getDate() + days);
  return dayKey(d);
};
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const duration = (a: string, b: string | null) => {
  if (!b) return "";
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

const STATUS: Record<WfRunSummary["status"], { icon: string; label: string }> = {
  running: { icon: "progress_activity", label: "Running" },
  done: { icon: "check_circle", label: "Finished" },
  error: { icon: "error", label: "Failed" },
  stopped: { icon: "block", label: "Stopped" },
};

type Row = { kind: "run"; at: string; run: WfRunSummary } | { kind: "planned"; at: string; plan: WfPlanned } | { kind: "now"; at: string };

export function WorkflowMonitor() {
  const navigate = useApp((s) => s.navigate);
  const [day, setDay] = useState(() => dayKey(new Date()));
  const [data, setData] = useState<WfMonitorDay | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useWorkflows((s) => s.live);

  // Reload on day change, when a run starts/finishes, and every minute (planned runs move to "ran").
  useEffect(() => {
    let alive = true;
    const load = () =>
      workflowApi
        .monitor(day)
        .then((d) => alive && (setData(d), setError(null)))
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    const t = window.setTimeout(load, data?.day === day ? 400 : 0);
    const every = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearTimeout(t);
      window.clearInterval(every);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day, live]);

  const today = data?.today ?? dayKey(new Date());
  const shown = data?.day === day ? data : null;

  const rows = useMemo<Row[]>(() => {
    if (!shown) return [];
    const list: Row[] = [
      ...shown.runs.map((run) => ({ kind: "run" as const, at: run.started_at, run })),
      ...shown.planned.map((plan) => ({ kind: "planned" as const, at: plan.at, plan })),
    ];
    if (day === today) list.push({ kind: "now", at: new Date().toISOString() });
    return list.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  }, [shown, day, today]);

  const counts = shown && {
    ran: shown.runs.filter((r) => r.status !== "running").length,
    failed: shown.runs.filter((r) => r.status === "error").length,
    running: shown.runs.filter((r) => r.status === "running").length,
    planned: shown.planned.reduce((n, p) => n + (p.repeat?.count ?? 1), 0),
  };
  const open = (workflowId: string) => navigate({ module: "workflow", workflowId });
  const title = parseDay(day).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const rel = day === today ? "Today" : day === shift(today, -1) ? "Yesterday" : day === shift(today, 1) ? "Tomorrow" : "";

  return (
    <div className="wf-monitor">
      <div className="wf-mon-nav">
        <button className="icon-button" title="Previous day" onClick={() => setDay(shift(day, -1))}>
          <Icon name="chevron_left" size={20} />
        </button>
        <button className="btn btn-small" disabled={day === today} onClick={() => setDay(today)}>
          Today
        </button>
        <button className="icon-button" title="Next day" onClick={() => setDay(shift(day, 1))}>
          <Icon name="chevron_right" size={20} />
        </button>
        <strong className="wf-mon-title">
          {rel && <span className="wf-mon-rel">{rel} · </span>}
          {title}
        </strong>
        <input type="date" className="input wf-mon-date" value={day} aria-label="Go to day" onChange={(e) => e.target.value && setDay(e.target.value)} />
        <span className="spacer" />
        {counts && (
          <span className="wf-mon-counts muted small">
            {counts.running > 0 && <span className="st-running">{counts.running} running · </span>}
            {counts.ran} ran{counts.failed > 0 && <span className="st-error"> · {counts.failed} failed</span>}
            {day >= today && ` · ${counts.planned} planned`}
          </span>
        )}
      </div>

      {shown && day >= today && (shown.ongoing?.length ?? 0) > 0 && (
        <div className="wf-mon-listening wf-mon-ongoing">
          <span className="field-label">Always on <span className="muted tiny">these run again and again, with a pause between runs</span></span>
          {shown.ongoing!.map((o) => {
            const st = alwaysStatusText(o);
            return (
              <button key={`${o.workflow_id}:${o.node_id}`} className={`wf-mon-listen tone-${st.tone}`} onClick={() => open(o.workflow_id)} title={st.text}>
                <Icon name="all_inclusive" size={16} /> <strong>{o.workflow}</strong>
                <span className="muted tiny">{o.label.replace(/^Always on · /, "")} · {st.text}</span>
              </button>
            );
          })}
        </div>
      )}
      {error ? (
        <p className="danger-text small">{error}</p>
      ) : !shown ? (
        <div className="center wf-mon-loading"><Spinner /></div>
      ) : rows.filter((r) => r.kind !== "now").length === 0 ? (
        <div className="wf-mon-empty muted small">
          <Icon name={day < today ? "history" : "event_available"} size={28} />
          {day < today ? "Nothing ran this day." : day === today ? "Nothing ran yet today and nothing is planned." : "Nothing planned for this day."}
        </div>
      ) : (
        <ol className="wf-mon-list">
          {rows.map((r, i) =>
            r.kind === "now" ? (
              <li key="now" className="wf-mon-now"><span>Now · {clock(r.at)}</span></li>
            ) : r.kind === "run" ? (
              <li key={r.run.id} className={`wf-mon-row st-${r.run.status}`} role="button" tabIndex={0} onClick={() => open(r.run.workflow_id)}
                title="Open the workflow (its Runs panel shows every step)">
                <span className="wf-mon-time">{clock(r.at)}</span>
                <Icon name={STATUS[r.run.status].icon} size={18} className="wf-mon-icon" />
                <span className="wf-mon-main">
                  <strong>{r.run.workflow}</strong>
                  <span className="muted tiny">
                    {r.run.trigger} · {STATUS[r.run.status].label}
                    {r.run.finished_at && ` in ${duration(r.run.started_at, r.run.finished_at)}`} · {r.run.steps} step{r.run.steps === 1 ? "" : "s"}
                  </span>
                  {r.run.error && <span className="danger-text tiny wf-mon-err">{r.run.error}</span>}
                </span>
              </li>
            ) : (
              <li key={`p${i}`} className="wf-mon-row planned" role="button" tabIndex={0} onClick={() => open(r.plan.workflow_id)}>
                <span className="wf-mon-time">{clock(r.at)}</span>
                <Icon name={r.plan.kind === "calendar" ? "event" : r.plan.repeat ? "update" : "schedule"} size={18} className="wf-mon-icon" />
                <span className="wf-mon-main">
                  <strong>{r.plan.workflow}</strong>
                  <span className="muted tiny">
                    Planned · {r.plan.label}
                    {r.plan.repeat && r.plan.repeat.count > 1 && ` · then ${r.plan.repeat.count - 1} more this day`}
                  </span>
                </span>
              </li>
            ),
          )}
        </ol>
      )}

      {shown && shown.listening.length > 0 && (
        <div className="wf-mon-listening">
          <span className="field-label">Waiting for changes <span className="muted tiny">these start when something changes, so they can't be planned</span></span>
          {shown.listening.map((l) => {
            const st = !l.state ? null
              : l.kind === "file" ? watchStatusText({ state: l.state, warning: l.warning, watch_seconds: l.watch_seconds ?? 60 })
              : l.kind === "repo" ? repoStatusText({ state: l.state, warning: l.warning })
              : null;
            return (
              <button key={`${l.workflow_id}:${l.node_id}`} className={`wf-mon-listen${st ? ` tone-${st.tone}` : ""}`} onClick={() => open(l.workflow_id)}
                title={st?.text || undefined}>
                <Icon name={l.kind === "file" ? "edit_document" : l.kind === "repo" ? "account_tree" : "sensors"} size={16} /> <strong>{l.workflow}</strong>
                <span className="muted tiny">
                  {l.label}
                  {st && (l.state === "missing" || l.state === "error") && ` · ${st.text}`}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <p className="muted tiny wf-mon-note">
        Workflows start by themselves only while BRAIN2 is open. A schedule that comes due while the app is closed is skipped, not run later.
      </p>
    </div>
  );
}
