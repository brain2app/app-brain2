// Settings → Workflow: run workflows in the background, and every workflow with its state, how many monitor
// schedules it has and its last run; each row goes to the workflow or to the monitor.
import { useEffect, useMemo, useState } from "react";
import { monitorApi } from "../lib/api";
import type { MonitorSchedule } from "../lib/workflowTypes";
import { goToMonitor, goToWorkflow, goToWorkflows } from "../workflows/settingsActions";
import { lastRunText, scheduleCountText, scheduleNames, sortWorkflows, totalsText } from "../workflows/settingsList";
import { useWorkflows } from "../workflows/store";
import { Icon } from "./Icon";
import { Spinner } from "./Spinner";
import { WorkflowBackgroundSetting } from "./WorkflowBackgroundSetting";

/** Re-render every 30 s so "5 min ago" stays true while Settings is open. */
function useTick(ms = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function WorkflowSettingsSection() {
  const { workflows, loaded, live, error } = useWorkflows();
  const [schedules, setSchedules] = useState<MonitorSchedule[] | null>(null);
  const now = useTick();

  useEffect(() => {
    useWorkflows.getState().load().catch(() => undefined);
  }, []);
  // The schedules' names (for the count's tooltip) follow the list: it reloads on every workflows.changed.
  useEffect(() => {
    let alive = true;
    monitorApi
      .schedules()
      .then((s) => alive && setSchedules(s))
      .catch(() => alive && setSchedules(null));
    return () => {
      alive = false;
    };
  }, [workflows]);

  const list = useMemo(() => sortWorkflows(workflows), [workflows]);
  const names = useMemo(() => scheduleNames(schedules ?? []), [schedules]);

  return (
    <>
      <h2>Workflow</h2>
      <p className="muted small">
        Your workflows and the Monitor that runs them. Each WHEN node that starts runs on its own (On schedule, Always on,
        File changed, Repo changed, Calendar event) is one schedule of the Monitor.
      </p>
      <WorkflowBackgroundSetting />
      <div className="connector-group" data-testid="workflow-settings-list">
        <div className="connector-group-head">
          <h3>Workflows</h3>
          {loaded && !error && list.length > 0 && <span className="muted small wf-set-totals">{totalsText(list)}</span>}
        </div>
        {!loaded ? (
          <Spinner />
        ) : error ? (
          <div className="muted small connector-empty wf-set-error">
            <Icon name="error" size={16} /> Workflows could not load: {error}
            <button className="btn btn-small" onClick={() => useWorkflows.getState().load().catch(() => undefined)}>
              <Icon name="refresh" size={16} /> Try again
            </button>
          </div>
        ) : !list.length ? (
          <div className="muted small connector-empty wf-set-empty">
            No workflows yet.
            <button className="btn btn-small" onClick={goToWorkflows}>
              <Icon name="add" size={16} /> Create a workflow
            </button>
          </div>
        ) : (
          <div className="wf-set-list">
            {list.map((wf) => {
              const run = live[wf.id] ?? wf.last_run;
              const count = wf.schedule_count ?? 0;
              const tip = names[wf.id]?.length ? `In the Monitor: ${names[wf.id].join(", ")}` : count ? undefined : "No WHEN node of this workflow starts runs on its own";
              return (
                <div key={wf.id} className={`wf-set-row${wf.enabled ? "" : " is-off"}`} data-workflow={wf.id}>
                  <Icon name="conversion_path" size={20} className="wf-set-icon" />
                  <div className="wf-set-text">
                    <strong className="wf-set-name" title={wf.name}>{wf.name}</strong>
                    <span className={`muted small wf-set-run${run?.status === "running" ? " is-running" : run?.status === "error" ? " is-error" : ""}`}>
                      {wf.nodes.length} node{wf.nodes.length === 1 ? "" : "s"} · {lastRunText(run, now)}
                    </span>
                  </div>
                  <span className={`wf-set-count${count ? "" : " is-zero"}`} data-testid="schedule-count" data-count={count} title={tip}>
                    <Icon name="event_repeat" size={15} /> {scheduleCountText(count)}
                  </span>
                  <span className={`kind-badge${wf.enabled ? " wf-on" : ""}`} data-testid="workflow-state">{wf.enabled ? "Active" : "Off"}</span>
                  <div className="wf-set-actions">
                    <button className="btn btn-small" data-action="workflow" title="Go to workflow" aria-label={`Go to workflow ${wf.name}`}
                      onClick={() => goToWorkflow(wf.id)}>
                      <Icon name="open_in_new" size={15} /> Open
                    </button>
                    <button className="btn btn-small" data-action="monitor" title="Go to the Monitor" aria-label={`Go to the Monitor (${wf.name})`}
                      onClick={goToMonitor}>
                      <Icon name="monitor_heart" size={15} /> Monitor
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
