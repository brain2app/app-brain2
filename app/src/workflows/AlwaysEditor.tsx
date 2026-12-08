// Always on inspector: pause between runs, an optional active window (from/to on a clock, weekdays) and the
// loop's live status (next run, back-off after errors) from GET /api/workflows/{id}/always.
import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import { isKnownTimezone } from "../lib/clocks";
import type { AlwaysStatus } from "../lib/workflowTypes";
import { useApp } from "../store";
import {
  DEFAULT_WINDOW,
  MIN_PAUSE,
  PAUSE_UNITS,
  type PauseUnit,
  alwaysStatusText,
  describePause,
  describeWindow,
  isOvernight,
  pauseOf,
  splitPause,
  toSeconds,
  windowOf,
} from "./always";
import { WEEKDAY_LONG } from "./cron";
import { useClocks, useWorkflows } from "./store";

type Data = Record<string, unknown>;

const CHIP_LETTER = ["S", "M", "T", "W", "T", "F", "S"];

export function AlwaysEditor({ nodeId, workflowId, enabled, data, onChange }: {
  nodeId: string;
  workflowId?: string;
  enabled?: boolean;
  data: Data;
  onChange: (patch: Data) => void;
}) {
  const clocks = useClocks((s) => s.clocks);
  const clocksLoaded = useClocks((s) => s.loaded);
  useEffect(() => {
    useClocks.getState().load().catch(() => undefined);
  }, []);

  const pause = pauseOf(data);
  const [unit, setUnit] = useState<PauseUnit>(() => splitPause(pause).unit);
  const per = PAUSE_UNITS.find((u) => u.id === unit)!.seconds;
  const [text, setText] = useState(() => String(pause / per));
  const win = windowOf(data);
  const clockId = String(data.clock_id || "os");

  const commitPause = (value: string, u: PauseUnit = unit) => {
    const s = toSeconds(Number(value), u);
    const per = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    setText(String(Math.round((s / per) * 100) / 100));
    if (s !== pause || data.pause_seconds === undefined) onChange({ pause_seconds: s });
  };
  const changeUnit = (u: PauseUnit) => {
    const sec = PAUSE_UNITS.find((x) => x.id === u)!.seconds;
    const s = toSeconds(Number(text), u);
    setUnit(u);
    setText(String(Math.round((s / sec) * 100) / 100));
    onChange({ pause_seconds: s });
  };

  const setWindow = (patch: Partial<typeof DEFAULT_WINDOW> | null) =>
    onChange({ window: patch === null ? undefined : { ...(win ?? DEFAULT_WINDOW), ...patch } });
  const toggleDay = (d: number) => {
    if (!win) return;
    const days = win.weekdays.includes(d) ? win.weekdays.filter((x) => x !== d) : [...win.weekdays, d].sort((a, b) => a - b);
    if (days.length) setWindow({ weekdays: days });
  };

  const clock = clocks.find((c) => c.id === clockId);
  const missingClock = clocksLoaded && !clock;
  const tz = clock && !clock.builtin && isKnownTimezone(clock.tz) ? clock.tz : undefined;
  const clockLabel = clock ? (clock.builtin ? "the OS clock" : clock.name) : "the OS clock";

  return (
    <div className="wf-sched wf-always" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-pause`}>Pause between runs</span>
        <div className="wf-sched-row">
          <input className="input wf-sched-num" type="number" min={unit === "s" ? MIN_PAUSE : 1} value={text} aria-labelledby={`${nodeId}-pause`}
            onChange={(e) => setText(e.target.value)} onBlur={(e) => commitPause(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && commitPause((e.target as HTMLInputElement).value)} />
          <select className="select" value={unit} onChange={(e) => changeUnit(e.target.value as PauseUnit)} aria-label="Unit">
            {PAUSE_UNITS.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
          </select>
        </div>
        <span className="muted tiny">
          When a run finishes, the next one starts {describePause(pause)} later. Runs never overlap. At least {MIN_PAUSE} seconds.
        </span>
      </div>

      <div className="wf-sched-mode">
        <span className="field-label">Active window</span>
        <span className="spacer" />
        <button className="switch-row" role="switch" aria-checked={!!win} title="Only run during some hours and days" onClick={() => setWindow(win ? null : {})}>
          <span className={`toggle small${win ? " on" : ""}`}><span /></span>
          Only at some times
        </button>
      </div>

      {win ? (
        <div className="wf-sched-widget">
          <div className="wf-field">
            <span className="small" id={`${nodeId}-clock`}>Clock</span>
            <select className="select" value={clockId} onChange={(e) => onChange({ clock_id: e.target.value })} aria-labelledby={`${nodeId}-clock`}>
              {clocks.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.builtin ? `OS clock · ${c.tz}` : `${c.name} · ${c.tz} (${c.offset})`}
                </option>
              ))}
              {!clocks.length && <option value="os">OS clock</option>}
              {missingClock && <option value={clockId}>Missing clock (runs on the OS clock)</option>}
            </select>
            <span className="muted tiny">
              The times below are on this clock.{" "}
              <button className="link-button" onClick={() => useApp.getState().openSettings("clocks")}>Manage clocks</button>
            </span>
          </div>
          <div className="wf-sched-row">
            <span className="small">From</span>
            <input className="input" type="time" value={win.from} aria-label="Window starts at" onChange={(e) => e.target.value && setWindow({ from: e.target.value })} />
            <span className="small">to</span>
            <input className="input" type="time" value={win.to} aria-label="Window ends at" onChange={(e) => e.target.value && setWindow({ to: e.target.value })} />
          </div>
          {isOvernight(win) && <span className="muted tiny">Runs overnight, until {win.to} the next morning.</span>}
          {win.from === win.to && <span className="muted tiny">Same start and end: the whole day.</span>}
          <div className="wf-field">
            <span className="small">On</span>
            <div className="wf-sched-days" role="group" aria-label="Days of the week">
              {CHIP_LETTER.map((l, d) => (
                <button key={d} className={`wf-sched-day${win.weekdays.includes(d) ? " active" : ""}`} aria-pressed={win.weekdays.includes(d)}
                  title={WEEKDAY_LONG[d]} aria-label={WEEKDAY_LONG[d]} onClick={() => toggleDay(d)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <span className="muted tiny">Runs at any time of day, every day.</span>
      )}

      <div className="wf-sched-summary">
        <strong>Every {describePause(pause)} after the last run</strong>
        {win && <span className="muted tiny">{describeWindow(win)} on {clockLabel}</span>}
      </div>

      <AlwaysStatusBox nodeId={nodeId} workflowId={workflowId} enabled={enabled} tz={tz} />
      <p className="muted tiny">Always on runs while BRAIN2 is open and the workflow is Active.</p>
    </div>
  );
}

/** The loop's live state, refreshed every few seconds and when a run starts or ends. */
function AlwaysStatusBox({ nodeId, workflowId, enabled, tz }: { nodeId: string; workflowId?: string; enabled?: boolean; tz?: string }) {
  const live = useWorkflows((s) => (workflowId ? s.live[workflowId] : undefined));
  const [status, setStatus] = useState<AlwaysStatus | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!workflowId) return;
    let alive = true;
    const load = () =>
      workflowApi
        .always(workflowId)
        .then((list) => alive && setStatus(list.find((s) => s.node_id === nodeId) ?? null))
        .catch(() => undefined);
    const first = window.setTimeout(load, 300);
    const every = window.setInterval(load, 3000);
    return () => {
      alive = false;
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [workflowId, nodeId, enabled, live?.id, live?.status]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!workflowId || !status) return null;
  const st = enabled === false ? { ...status, state: "off" as const } : status;
  const { icon, text, tone } = alwaysStatusText(st, now, tz);
  return (
    <div className={`wf-always-status tone-${tone}`} role="status" aria-live="polite">
      <Icon name={icon} size={16} className={st.state === "running" ? "spin" : undefined} />
      <span>
        {text}
        {st.runs > 0 && st.state !== "off" && (
          <span className="muted tiny wf-always-runs">
            {st.runs} run{st.runs === 1 ? "" : "s"} since BRAIN2 started{st.last_status ? ` · last ${st.last_status === "done" ? "finished" : st.last_status === "error" ? "failed" : st.last_status}` : ""}
          </span>
        )}
        {st.warning && <span className="wf-sched-warn tiny"><Icon name="warning" size={14} /> {st.warning}</span>}
      </span>
    </div>
  );
}
