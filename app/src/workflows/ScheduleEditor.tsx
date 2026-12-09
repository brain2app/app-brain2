// On Schedule inspector: clock picker, a recurrence widget like Google Calendar's "custom recurrence", and a
// "Type CRON" toggle. The widget builds a CRON expression (cron.ts); the backend checks it and lists the next runs
// (POST /api/workflows/cron/preview). Only an expression the backend accepts is written to the node, so an invalid
// CRON is never saved (the schedule keeps its last valid one).
import { useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { workflowApi } from "../lib/api";
import { isKnownTimezone } from "../lib/clocks";
import type { CronPreview } from "../lib/workflowTypes";
import { confirmDialog, useApp } from "../store";
import {
  type CronResult,
  FREQS,
  MAX_INTERVAL,
  MONTH_STEPS,
  NTH_LABEL,
  type Recurrence,
  WEEKDAY_LONG,
  cronToRecurrence,
  defaultRecurrence,
  describeRecurrence,
  formatRun,
  legacyIntervalMinutes,
  nodeCron,
  nodeRecurrence,
  recurrenceNote,
  recurrenceToCron,
  unit,
} from "./cron";
import { useClocks } from "./store";

type Data = Record<string, unknown>;

const CHIP_LETTER = ["S", "M", "T", "W", "T", "F", "S"];

/** ``variant="calendar"``: the custom time of a Calendar event node, evaluated during each matching event's day
 * (no start date, no list of next runs). */
export function ScheduleEditor({ nodeId, workflowId, data, onChange, variant = "schedule" }: {
  nodeId: string;
  /** The saved workflow: an older "every N minutes" schedule counts its next runs from the node's last run. */
  workflowId?: string;
  data: Data;
  onChange: (patch: Data) => void;
  variant?: "schedule" | "calendar";
}) {
  const forCalendar = variant === "calendar";
  const clocks = useClocks((s) => s.clocks);
  const clocksLoaded = useClocks((s) => s.loaded);
  useEffect(() => {
    useClocks.getState().load().catch(() => undefined);
  }, []);

  const clockId = String(data.clock_id || data.clock || "os");
  const start = typeof data.start === "string" ? data.start : "";
  const savedCron = typeof data.cron === "string" ? data.cron : "";
  // An older "every N minutes" that CRON can't express keeps running as an interval until the user changes it.
  const legacyMinutes = legacyIntervalMinutes(data) ?? 0;
  const legacyInterval = legacyMinutes > 0;

  const [manual, setManual] = useState(() => !!data.cron_manual || (!!nodeCron(data) && !nodeRecurrence(data)));
  const [rec, setRec] = useState<Recurrence>(() => nodeRecurrence(data) ?? defaultRecurrence());
  const [text, setText] = useState(() => nodeCron(data));
  const [preview, setPreview] = useState<CronPreview | null>(null);
  const [checking, setChecking] = useState(false);
  /** Set by the first edit: opening a node never rewrites it (older data stays as it is until changed). */
  const touched = useRef(false);
  const latest = useRef({ data, onChange });
  latest.current = { data, onChange };

  const built: CronResult = manual ? (text.trim() ? { cron: text.trim() } : { error: "Type a CRON expression" }) : recurrenceToCron(rec, start);
  const candidate = built.cron ?? "";
  const recKey = JSON.stringify(rec);
  // Until the first edit, an older interval is shown as it runs (every N minutes from its last run): its next
  // runs come from the scheduler's own count, not from the widget's nearest CRON (which would be other times).
  const legacyMode = legacyInterval && !touched.current;

  useEffect(() => {
    if (!legacyMode) return;
    let live = true;
    setChecking(true);
    workflowApi
      .intervalPreview(legacyMinutes, clockId, start || null, { workflowId, nodeId })
      .then((p) => live && setPreview(p))
      .catch((e) => live && setPreview({ valid: false, error: e instanceof Error ? e.message : String(e), next: [] }))
      .finally(() => live && setChecking(false));
    return () => {
      live = false;
    };
  }, [legacyMode, legacyMinutes, clockId, start, workflowId, nodeId]);

  useEffect(() => {
    if (legacyMode) return;
    if (!candidate) {
      setPreview(null);
      setChecking(false);
      return;
    }
    let live = true;
    setChecking(true);
    const t = window.setTimeout(() => {
      workflowApi
        .cronPreview(candidate, clockId, start || null)
        .then((p) => {
          if (!live) return;
          setPreview(p);
          if (!p.valid || !p.cron || !touched.current) return;
          const { data: d, onChange: write } = latest.current;
          const widget = manual ? undefined : rec;
          const same = p.cron === d.cron && !!d.cron_manual === manual && JSON.stringify(d.widget) === JSON.stringify(widget)
            && d.every === undefined && d.time === undefined && d.minutes === undefined;
          if (!same) {
            write({ cron: p.cron, cron_manual: manual, widget, clock_id: clockId, clock: undefined, every: undefined, time: undefined, minutes: undefined });
          }
        })
        .catch((e) => live && setPreview({ valid: false, error: e instanceof Error ? e.message : String(e), next: [] }))
        .finally(() => live && setChecking(false));
    }, manual ? 350 : 120);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidate, clockId, start, manual, recKey, legacyMode]);

  const edit = (patch: Partial<Recurrence>) => {
    touched.current = true;
    setRec((r) => ({ ...r, ...patch }));
  };
  const setFreq = (freq: Recurrence["freq"]) => {
    let interval = Math.min(rec.interval, MAX_INTERVAL[freq]);
    if (freq === "week") interval = 1;
    if (freq === "month" && !MONTH_STEPS.includes(interval)) interval = 1;
    edit({ freq, interval });
  };
  const setClock = (id: string) => {
    touched.current = true;
    onChange({ clock_id: id, clock: undefined });
  };
  const setStart = (v: string) => {
    touched.current = true;
    onChange({ start: v || undefined });
  };
  const toggleManual = async () => {
    if (!manual) {
      touched.current = true;
      setText(candidate || savedCron || text);
      setManual(true);
      return;
    }
    const back = cronToRecurrence(text);
    if (!back && text.trim()) {
      const ok = await confirmDialog("Use the schedule widget?", "This CRON expression can't be shown in the widget. The widget's schedule will replace it.", { okLabel: "Use the widget" });
      if (!ok) return;
    }
    touched.current = true;
    if (back) setRec(back);
    setManual(false);
  };

  const clock = clocks.find((c) => c.id === clockId);
  const missingClock = clocksLoaded && !clock;
  const tz = clock && !clock.builtin && isKnownTimezone(clock.tz) ? clock.tz : undefined;
  const clockLabel = clock ? (clock.builtin ? "the OS clock" : clock.name) : "the OS clock";
  const error = legacyMode ? (preview && !preview.valid ? preview.error : undefined)
    : built.error ?? (preview && !preview.valid ? preview.error : undefined);
  const note = !manual && !legacyMode ? recurrenceNote(rec) : null;

  return (
    <div className="wf-sched" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-clock`}>Clock</span>
        <select className="select" value={clockId} onChange={(e) => setClock(e.target.value)} aria-labelledby={`${nodeId}-clock`}>
          {clocks.map((c) => (
            <option key={c.id} value={c.id}>
              {c.builtin ? `OS clock · ${c.tz}` : `${c.name} · ${c.tz} (${c.offset})`}
            </option>
          ))}
          {!clocks.length && <option value="os">OS clock</option>}
          {missingClock && <option value={clockId}>Missing clock (runs on the OS clock)</option>}
        </select>
        <span className="muted tiny">
          Times are counted on this clock.{" "}
          <button className="link-button" onClick={() => useApp.getState().openSettings("clocks")}>Manage clocks</button>
        </span>
      </div>

      <div className="wf-sched-mode">
        <span className="field-label">Schedule</span>
        <span className="spacer" />
        <button className="switch-row" role="switch" aria-checked={manual} title="Type the CRON expression yourself" onClick={toggleManual}>
          <span className={`toggle small${manual ? " on" : ""}`}><span /></span>
          Type CRON
        </button>
      </div>

      {manual ? (
        <label className="wf-field">
          <input className={`input mono${error ? " invalid" : ""}`} value={text} spellCheck={false} placeholder="30 8 * * 1-5" aria-label="CRON expression"
            aria-invalid={!!error} onChange={(e) => ((touched.current = true), setText(e.target.value))} />
          <span className="muted tiny">minute · hour · day of month · month · day of week (0 = Sun). Also 1#2 = 2nd Monday, 5L = last Friday.</span>
        </label>
      ) : (
        <RecurrenceWidget rec={rec} edit={edit} setFreq={setFreq} />
      )}

      {!forCalendar && <div className="wf-field">
        <span className="field-label" id={`${nodeId}-start`}>Starts</span>
        <div className="wf-sched-row">
          <input className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} aria-labelledby={`${nodeId}-start`} />
          {start && (
            <button className="icon-button" title="Clear the start date (start now)" aria-label="Clear the start date" onClick={() => setStart("")}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        <span className="muted tiny">{start ? `No run before this day on ${clockLabel}.` : "Empty = starts now."}</span>
      </div>}

      <div className={`wf-sched-summary${error ? " has-error" : ""}`} aria-live="polite">
        {error ? (
          <div className="wf-sched-error" role="alert">
            <Icon name="error" size={16} />
            <span>
              {error}
              {savedCron && <span className="wf-sched-kept muted">Not saved: the schedule keeps <code>{savedCron}</code>.</span>}
            </span>
          </div>
        ) : legacyMode ? (
          <strong>Every {legacyMinutes} {legacyMinutes === 1 ? "minute" : "minutes"}</strong>
        ) : (
          <>
            <strong>{manual ? (cronToRecurrence(candidate) ? describeRecurrence(cronToRecurrence(candidate)!) : "Custom CRON") : describeRecurrence(rec)}</strong>
            <span className="muted tiny">
              CRON <code>{preview?.valid && preview.cron ? preview.cron : candidate}</code>
            </span>
          </>
        )}
        {note && !error && <span className="muted tiny">{note}</span>}
        {legacyMode && (
          <span className="muted tiny">Saved by an older BRAIN2: runs every {String(data.minutes)} minutes from its last run until you change it.</span>
        )}
        {preview?.warning && <span className="wf-sched-warn tiny"><Icon name="warning" size={14} /> {preview.warning}</span>}
      </div>

      {!error && !forCalendar && (
        <div className="wf-field">
          <span className="field-label">Next runs · {clock ? (clock.builtin ? "OS clock" : clock.name) : "OS clock"}</span>
          {checking && !preview ? (
            <span className="muted tiny">Checking…</span>
          ) : preview?.valid && preview.next.length ? (
            <ol className="wf-sched-next">
              {preview.next.map((iso) => <li key={iso}>{formatRun(iso, tz)}</li>)}
            </ol>
          ) : (
            <span className="muted tiny">No run in the coming years.</span>
          )}
        </div>
      )}
      <p className="muted tiny">
        {forCalendar
          ? `Runs at these times on ${clockLabel}, only on the days of the events that match (each day of an all-day event).`
          : "Schedules run while BRAIN2 is open and the workflow is Active."}
      </p>
    </div>
  );
}

function RecurrenceWidget({ rec, edit, setFreq }: {
  rec: Recurrence;
  edit: (patch: Partial<Recurrence>) => void;
  setFreq: (f: Recurrence["freq"]) => void;
}) {
  const n = rec.interval;
  const setTime = (i: number, v: string) => edit({ times: rec.times.map((t, j) => (j === i ? v : t)) });
  const toggleDay = (d: number) =>
    edit({ weekdays: rec.weekdays.includes(d) ? rec.weekdays.filter((x) => x !== d) : [...rec.weekdays, d].sort((a, b) => a - b) });
  return (
    <div className="wf-sched-widget">
      <div className="wf-sched-row">
        <span className="small">Repeat every</span>
        {rec.freq === "month" ? (
          <select className="select wf-sched-num" value={n} onChange={(e) => edit({ interval: Number(e.target.value) })} aria-label="Every how many months">
            {MONTH_STEPS.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        ) : rec.freq !== "week" ? (
          <input className="input wf-sched-num" type="number" min={1} max={MAX_INTERVAL[rec.freq]} value={n} aria-label="Repeat every"
            onChange={(e) => edit({ interval: Math.max(1, Math.min(MAX_INTERVAL[rec.freq], Math.floor(Number(e.target.value) || 1))) })} />
        ) : null}
        <select className="select" value={rec.freq} onChange={(e) => setFreq(e.target.value as Recurrence["freq"])} aria-label="Unit">
          {FREQS.map((f) => <option key={f} value={f}>{unit(f, rec.freq === "week" ? 1 : n)}</option>)}
        </select>
      </div>

      {rec.freq === "hour" && (
        <div className="wf-sched-row">
          <span className="small">At minute</span>
          <input className="input wf-sched-num" type="number" min={0} max={59} value={rec.minute} aria-label="Minute past the hour"
            onChange={(e) => edit({ minute: Math.max(0, Math.min(59, Math.floor(Number(e.target.value) || 0))) })} />
          <span className="muted tiny">past the hour</span>
        </div>
      )}

      {rec.freq === "week" && (
        <div className="wf-field">
          <span className="small">Repeat on</span>
          <div className="wf-sched-days" role="group" aria-label="Days of the week">
            {CHIP_LETTER.map((l, d) => (
              <button key={d} className={`wf-sched-day${rec.weekdays.includes(d) ? " active" : ""}`} aria-pressed={rec.weekdays.includes(d)}
                title={WEEKDAY_LONG[d]} aria-label={WEEKDAY_LONG[d]} onClick={() => toggleDay(d)}>
                {l}
              </button>
            ))}
          </div>
        </div>
      )}

      {rec.freq === "month" && (
        <div className="wf-sched-row wf-sched-wrap">
          <select className="select" value={rec.monthly} onChange={(e) => edit({ monthly: e.target.value as Recurrence["monthly"] })} aria-label="Monthly on">
            <option value="day">On day</option>
            <option value="weekday">On the</option>
          </select>
          {rec.monthly === "day" ? (
            <input className="input wf-sched-num" type="number" min={1} max={31} value={rec.monthDay} aria-label="Day of the month"
              onChange={(e) => edit({ monthDay: Math.max(1, Math.min(31, Math.floor(Number(e.target.value) || 1))) })} />
          ) : (
            <>
              <select className="select" value={rec.nth} onChange={(e) => edit({ nth: Number(e.target.value) })} aria-label="Which one">
                {[1, 2, 3, 4, 5, -1].map((k) => <option key={k} value={k}>{NTH_LABEL[k]}</option>)}
              </select>
              <select className="select" value={rec.nthWeekday} onChange={(e) => edit({ nthWeekday: Number(e.target.value) })} aria-label="Day of the week">
                {[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{WEEKDAY_LONG[d]}</option>)}
              </select>
            </>
          )}
          {rec.monthly === "day" && rec.monthDay > 28 && <span className="muted tiny">Months without day {rec.monthDay} are skipped.</span>}
        </div>
      )}

      {(rec.freq === "day" || rec.freq === "week" || rec.freq === "month") && (
        <div className="wf-field">
          <span className="small">At</span>
          {rec.times.map((t, i) => (
            <div key={i} className="wf-sched-row">
              <input className="input" type="time" value={t} onChange={(e) => setTime(i, e.target.value)} aria-label={`Time ${i + 1}`} />
              {rec.times.length > 1 && (
                <button className="icon-button" title="Remove this time" aria-label={`Remove ${t || "this time"}`} onClick={() => edit({ times: rec.times.filter((_, j) => j !== i) })}>
                  <Icon name="close" size={16} />
                </button>
              )}
            </div>
          ))}
          <button className="btn btn-small wf-sched-add" onClick={() => edit({ times: [...rec.times, nextTime(rec.times)] })}>
            <Icon name="add" size={16} /> Add a time
          </button>
        </div>
      )}
    </div>
  );
}

/** A new time for "Add a time": one hour after the last one, same minutes (so it fits one CRON expression). */
function nextTime(times: string[]): string {
  const last = times[times.length - 1] ?? "09:00";
  const [h, m] = last.split(":").map(Number);
  const nh = Number.isFinite(h) ? (h + 1) % 24 : 10;
  return `${String(nh).padStart(2, "0")}:${String(Number.isFinite(m) ? m : 0).padStart(2, "0")}`;
}
