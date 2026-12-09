// Workflow monitor, Google Calendar style: a day (today by default: the run list plus a time grid), a week
// (seven hour columns) or a month (a grid of days with chips). Past runs come from the run history; planned
// runs come from the active workflows' schedule and calendar triggers. Vault / repo triggers can't be
// predicted, so they're listed as "listening"; Always on loops are listed apart.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { workflowApi } from "../lib/api";
import type { WfMonitorDay, WfPlanned, WfRunSummary } from "../lib/workflowTypes";
import { useApp } from "../store";
import { alwaysStatusText } from "./always";
import { watchStatusText } from "./filewatch";
import {
  type MonItem,
  type MonitorView,
  MONITOR_VIEWS,
  bucketByDay,
  dayKey,
  firstHour,
  layoutDayColumn,
  loadMonitorView,
  monitorCounts,
  monitorItems,
  monthEntries,
  parseDay,
  saveMonitorView,
  shiftDay,
  stepCursor,
  viewRange,
  viewTitle,
} from "./monitorLayout";
import { repoStatusText } from "./repowatch";
import { RunLog } from "./RunLog";
import { useWorkflows } from "./store";

const clock = (iso: string | number) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** Compact time for blocks and chips ("9:00 AM" / "09:00"). */
const short = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" });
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
const VIEW_LABEL: Record<MonitorView, string> = { day: "Day", week: "Week", month: "Month" };

/** What both the day answer and the range answer give the views. */
interface MonitorData {
  key: string;
  today: string;
  runs: WfRunSummary[];
  planned: WfPlanned[];
  listening: WfMonitorDay["listening"];
  ongoing: NonNullable<WfMonitorDay["ongoing"]>;
}

type Row = { kind: "run"; at: string; run: WfRunSummary } | { kind: "planned"; at: string; plan: WfPlanned } | { kind: "now"; at: string };

const plannedIcon = (p: WfPlanned) => (p.kind === "calendar" ? "event" : p.repeat ? "update" : "schedule");
const itemIcon = (it: MonItem) => (it.kind === "run" ? STATUS[it.status!].icon : plannedIcon(it.plan!));
const itemClass = (it: MonItem) => (it.kind === "run" ? `run-${it.status}` : `planned${it.band ? " band" : ""}`);
function itemWhen(it: MonItem): string {
  if (it.stack) return `${short(it.start)} – ${short(it.end)} · ${it.band!.count} runs`;
  if (it.group) return `${short(it.start)} – ${short(it.end)} · ${it.group.count} runs`;
  if (it.band) return `${short(it.start)} – ${short(it.end)} · every ${it.band.every} min · ${it.band.count} runs`;
  if (it.kind === "planned") return short(it.start);
  if (it.status === "running") return `${short(it.start)} – now`;
  return it.end - it.start >= 60_000 ? `${short(it.start)} – ${short(it.end)}` : short(it.start);
}
function itemTitle(it: MonItem): string {
  if (it.stack) return `${it.stack.map((b) => `${b.workflow}\nPlanned · ${itemWhen(b)}`).join("\n")}\nClick to see the day`;
  if (it.kind === "planned") {
    const p = it.plan!;
    const how = [p.node, p.label, p.clock && p.clock !== "OS clock" ? p.clock : ""].filter(Boolean).join(" · ");
    return `${it.workflow}\nPlanned · ${itemWhen(it)}\n${how}${p.warning ? `\n${p.warning}` : ""}\nClick to open the workflow`;
  }
  if (it.group) {
    const g = it.group;
    return `${it.workflow}\n${g.count} runs${g.failed ? `, ${g.failed} failed` : ""} · ${itemWhen(it)}${it.detail ? `\n${it.detail}` : ""}`;
  }
  const r = it.run!;
  const took = r.finished_at ? ` in ${duration(r.started_at, r.finished_at)}` : "";
  return `${it.workflow}\n${STATUS[r.status].label}${took} · ${itemWhen(it)}${it.detail ? `\n${it.detail}` : ""}${r.error ? `\n${r.error}` : ""}\nClick to see this run`;
}

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

export function WorkflowMonitor() {
  const navigate = useApp((s) => s.navigate);
  const [view, setViewState] = useState<MonitorView>(loadMonitorView);
  const [cursor, setCursor] = useState(() => dayKey(new Date()));
  const [data, setData] = useState<MonitorData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useWorkflows((s) => s.live);
  const now = useNow(30_000);
  const setView = (v: MonitorView) => (setViewState(v), saveMonitorView(v));
  const range = useMemo(() => viewRange(view, cursor), [view, cursor]);
  const reqKey = view === "day" ? `day:${cursor}` : `range:${range.start}:${range.end}`;
  const lastKey = useRef<string | null>(null);

  // Reload on range change, when a run starts / finishes / moves a step, and every minute (planned runs move to "ran").
  useEffect(() => {
    let alive = true;
    const load = () =>
      (view === "day"
        ? workflowApi.monitor(cursor).then((d): MonitorData => ({
            key: reqKey, today: d.today, runs: d.runs, planned: d.planned, listening: d.listening, ongoing: d.ongoing ?? d.always ?? [],
          }))
        : workflowApi.monitorRange(range.start, range.end).then((d): MonitorData => ({
            key: reqKey, today: d.today, runs: d.runs, planned: d.planned, listening: d.listening, ongoing: d.always ?? [],
          })))
        .then((d) => alive && (setData(d), setError(null)))
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    const t = window.setTimeout(load, lastKey.current === reqKey ? 400 : 0);
    lastKey.current = reqKey;
    const every = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearTimeout(t);
      window.clearInterval(every);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqKey, live]);

  const today = data?.today ?? dayKey(new Date());
  const shown = data?.key === reqKey ? data : null;
  const items = useMemo(() => (shown ? monitorItems(shown.runs, shown.planned, now) : []), [shown, now]);
  const counts = shown && monitorCounts(shown.runs, shown.planned);
  const future = range.end >= today;

  const openWorkflow = (workflowId: string) => navigate({ module: "workflow", workflowId });
  const openRun = (run: WfRunSummary) => navigate({ module: "workflow", workflowId: run.workflow_id, runId: run.id, runSummary: run });
  const openItem = (it: MonItem) => (it.run ? openRun(it.run) : openWorkflow(it.workflowId));
  const pickDay = (k: string) => (setCursor(k), setView("day"));

  const rel = view !== "day" ? "" : cursor === today ? "Today" : cursor === shiftDay(today, -1) ? "Yesterday" : cursor === shiftDay(today, 1) ? "Tomorrow" : "";

  return (
    <div className={`wf-monitor view-${view}`}>
      <div className="wf-mon-nav">
        <button className="btn btn-small" disabled={range.days.includes(today)} onClick={() => setCursor(today)}
          title={view === "day" ? "Go to today" : `Go to this ${view}`}>
          Today
        </button>
        <button className="icon-button" title={`Previous ${view}`} onClick={() => setCursor(stepCursor(view, cursor, -1))}>
          <Icon name="chevron_left" size={20} />
        </button>
        <button className="icon-button" title={`Next ${view}`} onClick={() => setCursor(stepCursor(view, cursor, 1))}>
          <Icon name="chevron_right" size={20} />
        </button>
        <strong className="wf-mon-title">
          {rel && <span className="wf-mon-rel">{rel} · </span>}
          {viewTitle(view, cursor)}
        </strong>
        <input type="date" className="input wf-mon-date" value={cursor} aria-label="Go to day" onChange={(e) => e.target.value && setCursor(e.target.value)} />
        <span className="spacer" />
        {counts && (
          <span className="wf-mon-counts muted small">
            {counts.running > 0 && <span className="st-running">{counts.running} running · </span>}
            {counts.ran} ran{counts.failed > 0 && <span className="st-error"> · {counts.failed} failed</span>}
            {future && ` · ${counts.planned} planned`}
          </span>
        )}
        <div className="segmented small wf-mon-views" role="tablist" aria-label="Monitor view">
          {MONITOR_VIEWS.map((v) => (
            <button key={v} role="tab" aria-selected={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)}>
              {VIEW_LABEL[v]}
            </button>
          ))}
        </div>
      </div>

      {shown && future && shown.ongoing.length > 0 && (
        <div className="wf-mon-listening wf-mon-ongoing">
          <span className="field-label">Always on <span className="muted tiny">these run again and again, with a pause between runs</span></span>
          {shown.ongoing.map((o) => {
            const st = alwaysStatusText(o);
            return (
              <button key={`${o.workflow_id}:${o.node_id}`} className={`wf-mon-listen tone-${st.tone}`} onClick={() => openWorkflow(o.workflow_id)} title={st.text}>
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
        <div className={`center wf-mon-loading${view === "day" ? "" : " tall"}`}><Spinner /></div>
      ) : view === "day" ? (
        <div className="wf-mon-day">
          <DayList data={shown} day={cursor} today={today} onRun={openRun} onPlanned={openWorkflow} />
          <div className="wf-mon-cal wf-mon-cal-day">
            <TimeGrid key={reqKey} days={range.days} items={items} today={today} now={now} onOpen={openItem} onPickDay={pickDay} />
          </div>
        </div>
      ) : view === "week" ? (
        <div className="wf-mon-cal wf-mon-cal-week">
          <TimeGrid key={reqKey} days={range.days} items={items} today={today} now={now} onOpen={openItem} onPickDay={pickDay} />
        </div>
      ) : (
        <div className="wf-mon-cal wf-mon-cal-month">
          <MonthGrid days={range.days} cursor={cursor} items={items} today={today} onOpen={openItem} onPickDay={pickDay} />
        </div>
      )}
      {shown && view !== "day" && <Legend />}

      <RunLog range={range} view={view} />

      {shown && shown.listening.length > 0 && (
        <div className="wf-mon-listening">
          <span className="field-label">Waiting for changes <span className="muted tiny">these start when something changes, so they can't be planned</span></span>
          {shown.listening.map((l) => {
            const st = !l.state ? null
              : l.kind === "file" ? watchStatusText({ state: l.state, warning: l.warning, watch_seconds: l.watch_seconds ?? 60 })
              : l.kind === "repo" ? repoStatusText({ state: l.state, warning: l.warning })
              : null;
            return (
              <button key={`${l.workflow_id}:${l.node_id}`} className={`wf-mon-listen${st ? ` tone-${st.tone}` : ""}`} onClick={() => openWorkflow(l.workflow_id)}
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

// ---------------------------------------------------------------------------- day list
function DayList({ data, day, today, onRun, onPlanned }: {
  data: MonitorData;
  day: string;
  today: string;
  onRun: (r: WfRunSummary) => void;
  onPlanned: (workflowId: string) => void;
}) {
  const rows = useMemo<Row[]>(() => {
    const list: Row[] = [
      ...data.runs.map((run) => ({ kind: "run" as const, at: run.started_at, run })),
      ...data.planned.map((plan) => ({ kind: "planned" as const, at: plan.at, plan })),
    ];
    if (day === today) list.push({ kind: "now", at: new Date().toISOString() });
    return list.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
  }, [data, day, today]);
  const activate = (e: React.KeyboardEvent, f: () => void) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      f();
    }
  };

  if (rows.filter((r) => r.kind !== "now").length === 0)
    return (
      <div className="wf-mon-empty muted small">
        <Icon name={day < today ? "history" : "event_available"} size={28} />
        {day < today ? "Nothing ran this day." : day === today ? "Nothing ran yet today and nothing is planned." : "Nothing planned for this day."}
      </div>
    );
  return (
    <ol className="wf-mon-list">
      {rows.map((r, i) =>
        r.kind === "now" ? (
          <li key="now" className="wf-mon-now"><span>Now · {clock(r.at)}</span></li>
        ) : r.kind === "run" ? (
          <li key={r.run.id} className={`wf-mon-row st-${r.run.status}`} role="button" tabIndex={0} onClick={() => onRun(r.run)}
            onKeyDown={(e) => activate(e, () => onRun(r.run))} title="See this run's steps in its workflow">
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
          <li key={`p${i}`} className="wf-mon-row planned" role="button" tabIndex={0} onClick={() => onPlanned(r.plan.workflow_id)}
            onKeyDown={(e) => activate(e, () => onPlanned(r.plan.workflow_id))} title="Open the workflow">
            <span className="wf-mon-time">{clock(r.at)}</span>
            <Icon name={plannedIcon(r.plan)} size={18} className="wf-mon-icon" />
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
  );
}

// ---------------------------------------------------------------------------- time grid (day / week)
const HOUR = 48; // matches the hour lines drawn by .cal-tg-col

function TimeGrid({ days, items, today, now, onOpen, onPickDay }: {
  days: string[];
  items: MonItem[];
  today: string;
  now: number;
  onOpen: (it: MonItem) => void;
  onPickDay: (k: string) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  // Scroll once, when the range first shows: near now on a range with today, else near the first item.
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = Math.max(0, firstHour(items, days, today, new Date(now)) * HOUR - 8);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const cols = `52px repeat(${days.length}, minmax(0, 1fr))`;
  const nowDate = new Date(now);
  const nowTop = ((nowDate.getHours() * 60 + nowDate.getMinutes()) / 60) * HOUR;
  return (
    <div className={`cal-timegrid wf-mon-tg${days.length === 1 ? " one-day" : ""}`}>
      {days.length > 1 && (
        <div className="cal-tg-head" style={{ gridTemplateColumns: cols }}>
          <div />
          {days.map((k) => {
            const d = parseDay(k);
            return (
              <button key={k} className={`cal-tg-day${k === today ? " today" : ""}`} onClick={() => onPickDay(k)} title="Open this day">
                <span className="wd">{d.toLocaleDateString([], { weekday: "short" })}</span>
                <span className="dn">{d.getDate()}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="cal-tg-scroll" ref={scroller}>
        <div className="cal-tg-body" style={{ gridTemplateColumns: cols, height: 24 * HOUR }}>
          <div className="cal-tg-hours">
            {Array.from({ length: 24 }, (_, h) => (
              <div key={h} className="cal-tg-hour" style={{ top: h * HOUR }}>{h ? hourLabel(h) : ""}</div>
            ))}
          </div>
          {days.map((k) => (
            <div key={k} className={`cal-tg-col${k < today ? " past" : ""}${k === today ? " today" : ""}`} data-day={k}>
              {layoutDayColumn(items, k, { stack: days.length > 1 }).map(({ item: it, top, height, left, width, inset, covered, free, labelTop }) => {
                const h = Math.max(18, height * HOUR - 2);
                // A folded group of runs or a stack of bands: the week opens its day (which shows each of them); the
                // day view opens the latest run.
                const pickDay = (it.group || it.stack) && days.length > 1;
                return (
                  <button
                    key={it.key}
                    className={`cal-tg-event wf-cal-ev ${itemClass(it)}${it.group ? " group" : ""}${h < 36 ? " short" : ""}${inset ? " over-band" : ""}${covered ? " covered" : ""}`}
                    style={{ top: top * HOUR, height: h, left: `calc(${left * 100}% + 2px)`, width: `calc(${width * 100}% - 4px)`,
                      ...(covered && free ? { "--band-free": `${free * 100}%` } : {}),
                      ...(labelTop ? { "--label-top": `${labelTop * HOUR}px` } : {}) } as React.CSSProperties}
                    title={`${itemTitle(it)}${it.group ? (pickDay ? "\nClick to see the day" : "\nClick to see the latest run") : ""}`}
                    onClick={() => (pickDay ? onPickDay(k) : onOpen(it))}
                  >
                    {it.stack ? (
                      it.stack.map((b) => (
                        <span key={b.key} className="cal-tg-title">
                          <Icon name={itemIcon(b)} size={13} /> <span className="wf-cal-name">{b.workflow}</span>
                        </span>
                      ))
                    ) : (
                      <span className="cal-tg-title">
                        <Icon name={itemIcon(it)} size={13} /> <span className="wf-cal-name">{it.workflow}</span>
                        {it.group && <span className="wf-cal-count">×{it.group.count}</span>}
                      </span>
                    )}
                    <span className="cal-tg-time">{itemWhen(it)}</span>
                    {h >= 54 && it.detail && <span className="cal-tg-loc">{it.detail}</span>}
                  </button>
                );
              })}
              {k === today && (
                <div className="cal-now wf-mon-nowline" style={{ top: nowTop }}><span /></div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------- month
const CHIP_H = 19;

function MonthGrid({ days, cursor, items, today, onOpen, onPickDay }: {
  days: string[];
  cursor: string;
  items: MonItem[];
  today: string;
  onOpen: (it: MonItem) => void;
  onPickDay: (k: string) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(3);
  // As many chips as fit in a cell (the day number takes ~26px).
  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setMax(Math.max(1, Math.floor((el.clientHeight / 6 - 28) / CHIP_H))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const byDay = useMemo(() => bucketByDay(items, days), [items, days]);
  const month = parseDay(cursor).getMonth();
  return (
    <div className="cal-month wf-mon-month">
      <div className="cal-month-head">
        {days.slice(0, 7).map((k) => <div key={k}>{parseDay(k).toLocaleDateString([], { weekday: "short" })}</div>)}
      </div>
      <div className="cal-month-grid" ref={grid}>
        {days.map((k) => {
          const d = parseDay(k);
          const list = monthEntries(byDay.get(k) ?? []);
          const extra = list.length - max;
          return (
            <div key={k} className={`cal-month-cell${d.getMonth() !== month ? " other" : ""}${k === today ? " today" : ""}`} data-day={k}>
              <button className="cal-daynum" onClick={() => onPickDay(k)} title="Open this day">
                {d.getDate() === 1 ? d.toLocaleDateString([], { day: "numeric", month: "short" }) : d.getDate()}
              </button>
              <div className="cal-month-items">
                {list.slice(0, extra > 0 ? max - 1 : max).map((e) =>
                  e.kind === "item" ? (
                    <button key={e.key} className={`cal-chip wf-cal-chip ${itemClass(e.item)}`} title={itemTitle(e.item)} onClick={() => onOpen(e.item)}>
                      <span className="cal-chip-dot" />
                      <span className="cal-chip-time">{short(e.start)}</span>
                      <span className="cal-chip-title">{e.item.workflow}{e.item.band ? ` ×${e.item.band.count}` : ""}</span>
                    </button>
                  ) : (
                    <button key={e.key} className={`cal-chip wf-cal-chip group ${e.of === "run" ? `run-${e.status}` : "planned"}`} onClick={() => onPickDay(k)}
                      title={`${e.workflow}\n${e.count} ${e.of === "run" ? `runs${e.failed ? `, ${e.failed} failed` : ""}` : "planned runs"} from ${short(e.start)}\nClick to see the day`}>
                      <span className="cal-chip-dot" />
                      <span className="cal-chip-title">{e.workflow}</span>
                      <span className="wf-cal-count">×{e.count}</span>
                    </button>
                  ),
                )}
                {extra > 0 && <button className="cal-more" onClick={() => onPickDay(k)}>+{extra + 1} more</button>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Legend() {
  return (
    <div className="wf-mon-legend muted tiny">
      <span className="wf-cal-key run-done"><i /> Finished</span>
      <span className="wf-cal-key run-error"><i /> Failed</span>
      <span className="wf-cal-key run-running"><i /> Running</span>
      <span className="wf-cal-key run-stopped"><i /> Stopped</span>
      <span className="wf-cal-key planned"><i /> Planned</span>
    </div>
  );
}
