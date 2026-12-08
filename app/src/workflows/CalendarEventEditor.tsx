// Calendar event inspector: the calendar, what triggers (a picked event, anything at a date + hour, or every event) and
// the time to execute (the event's time with a before / after offset, or a custom time from the schedule widget,
// evaluated during the event's day). Rules in calevent.ts (mirrors backend/brain2/workflows/calevent.py).
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useCalendars } from "../calendars/store";
import { Icon } from "../components/Icon";
import { calendarApi } from "../lib/api";
import type { CalEvent } from "../lib/calTypes";
import {
  type CalMatch,
  type CalRunAt,
  DEFAULT_CUSTOM_CRON,
  MAX_OFFSET_MINUTES,
  type OffsetDir,
  calendarIssue,
  eventWhen,
  joinOffset,
  matchOf,
  offsetOf,
  runAtOf,
  searchEvents,
  splitOffset,
} from "./calevent";
import { cronToRecurrence } from "./cron";
import { ScheduleEditor } from "./ScheduleEditor";

type Data = Record<string, unknown>;

const PICKER_DAYS = 90; // how far ahead the event picker looks

export function CalendarEventEditor({ nodeId, data, onChange }: { nodeId: string; data: Data; onChange: (patch: Data) => void }) {
  const calendars = useCalendars((s) => s.calendars);
  useEffect(() => {
    useCalendars.getState().load().catch(() => undefined);
  }, []);
  const calendarId = typeof data.calendar_id === "string" ? data.calendar_id : "";
  const match = matchOf(data);
  const runAt = runAtOf(data);
  const offset = offsetOf(data);
  const legacy = !("offset_minutes" in data) && "minutes_before" in data;
  const missingCalendar = !!calendarId && calendars.length > 0 && !calendars.some((c) => c.id === calendarId);
  const issue = calendarIssue(data);

  const setMatch = (m: CalMatch) => {
    const patch: Data = { match: m };
    if (m !== "event") Object.assign(patch, { event_id: undefined, event_title: undefined, event_start: undefined, event_all_day: undefined });
    if (m !== "slot") Object.assign(patch, { date: undefined, hour: undefined });
    if (m === "slot" && !data.hour) patch.hour = "09:00";
    onChange(withOffset(patch));
  };
  const setRunAt = (r: CalRunAt) => {
    const patch: Data = { run_at: r };
    if (r === "custom" && !(typeof data.cron === "string" && data.cron.trim())) {
      Object.assign(patch, { cron: DEFAULT_CUSTOM_CRON, cron_manual: false, widget: cronToRecurrence(DEFAULT_CUSTOM_CRON) ?? undefined, clock_id: data.clock_id ?? "os" });
    }
    onChange(withOffset(patch));
  };
  /** Any edit makes the node explicit: a legacy minutes_before becomes the signed offset it reads as. */
  const withOffset = (patch: Data): Data => ("offset_minutes" in data || "offset_minutes" in patch ? patch : { ...patch, offset_minutes: offset, minutes_before: undefined, match: patch.match ?? match, run_at: patch.run_at ?? runAt });

  return (
    <div className="wf-calevent" data-node={nodeId}>
      <label className="wf-field">
        <span className="field-label">Calendar</span>
        <select className="select" value={calendarId} aria-label="Calendar"
          onChange={(e) => onChange(withOffset({ calendar_id: e.target.value, ...(match === "event" ? { event_id: undefined, event_title: undefined, event_start: undefined, event_all_day: undefined } : {}) }))}>
          <option value="">Any calendar</option>
          {calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          {missingCalendar && <option value={calendarId}>Missing calendar</option>}
        </select>
        {missingCalendar && <span className="wf-sched-warn tiny"><Icon name="warning" size={14} /> This calendar doesn't exist any more: nothing triggers.</span>}
      </label>

      <label className="wf-field">
        <span className="field-label">What triggers it</span>
        <select className="select" value={match} onChange={(e) => setMatch(e.target.value as CalMatch)}>
          <option value="event">A specific event</option>
          <option value="slot">Anything at a date + hour</option>
          <option value="any">Every event of the calendar</option>
        </select>
      </label>

      {match === "event" && <EventPicker calendarId={calendarId} data={data} onPick={(ev) => onChange(withOffset({
        event_id: ev.id, event_title: ev.title, event_start: ev.start, event_all_day: ev.all_day || undefined,
        calendar_id: calendarId || ev.calendar_id,
      }))} onClear={() => onChange({ event_id: undefined, event_title: undefined, event_start: undefined, event_all_day: undefined })} />}

      {match === "slot" && (
        <div className="wf-field">
          <span className="field-label" id={`${nodeId}-slot`}>Date and hour</span>
          <div className="wf-sched-row wf-calevent-slot" role="group" aria-labelledby={`${nodeId}-slot`}>
            <input className="input" type="date" value={typeof data.date === "string" ? data.date : ""} aria-label="Date"
              onChange={(e) => onChange(withOffset({ date: e.target.value || undefined }))} />
            <input className="input" type="time" value={typeof data.hour === "string" ? data.hour : ""} aria-label="Hour"
              onChange={(e) => onChange(withOffset({ hour: e.target.value || undefined }))} />
            {typeof data.date === "string" && data.date && (
              <button className="icon-button" title="Clear the date (every day)" aria-label="Clear the date" onClick={() => onChange({ date: undefined })}>
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
          <span className="muted tiny">Any event happening in the hour from this time starts the workflow. No date = every day.</span>
        </div>
      )}

      <label className="wf-field">
        <span className="field-label">Time to execute</span>
        <select className="select" value={runAt} aria-label="Time to execute" onChange={(e) => setRunAt(e.target.value as CalRunAt)}>
          <option value="event">Event time</option>
          <option value="custom">Custom time</option>
        </select>
      </label>

      {runAt === "event" ? (
        <OffsetField key={nodeId} offset={offset} legacy={legacy} onChange={(o) => onChange({ offset_minutes: o, minutes_before: undefined, match, run_at: runAt })} />
      ) : (
        <ScheduleEditor nodeId={`${nodeId}-custom`} data={data} variant="calendar" onChange={(p) => onChange(withOffset(p))} />
      )}
      {runAt === "event" && (match !== "event" || !!data.event_all_day) && (
        <span className="muted tiny">All-day events have no time: they only start the workflow with a custom time.</span>
      )}

      {issue && <span className="wf-sched-warn tiny" role="status"><Icon name="info" size={14} /> {issue}</span>}
      <p className="muted tiny">
        Each event starts the workflow once. Use {"{{trigger.title}}"}, {"{{trigger.start}}"}, {"{{trigger.end}}"}, {"{{trigger.location}}"} and {"{{trigger.description}}"} in later nodes.
      </p>
    </div>
  );
}

/** The offset from the event's start: minutes and before / after (stored signed). */
function OffsetField({ offset, legacy, onChange }: { offset: number; legacy: boolean; onChange: (offset: number) => void }) {
  const init = splitOffset(offset);
  const [text, setText] = useState(String(init.minutes));
  const [dir, setDir] = useState<OffsetDir>(init.dir);
  // Follow outside changes (undo, another node's data) without remounting, so focus stays on the field being edited.
  useEffect(() => {
    const next = splitOffset(offset);
    setText(String(next.minutes));
    setDir(next.dir);
  }, [offset]);
  const commit = (value: string, d: OffsetDir = dir) => {
    const o = joinOffset(Number(value), d);
    setText(String(Math.abs(o)));
    if (o !== offset || legacy) onChange(o);
  };
  return (
    <div className="wf-field">
      <span className="field-label">Offset</span>
      <div className="wf-sched-row">
        <input className="input wf-sched-num" type="number" min={0} max={MAX_OFFSET_MINUTES} value={text} aria-label="Offset in minutes"
          onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && commit((e.target as HTMLInputElement).value)} />
        <span className="small">minutes</span>
        <select className="select" value={dir} aria-label="Before or after the event" onChange={(e) => {
          const d = e.target.value as OffsetDir;
          setDir(d);
          commit(text, d);
        }}>
          <option value="before">before</option>
          <option value="after">after</option>
        </select>
        <span className="small">the event</span>
      </div>
      <span className="muted tiny">0 = at the event's start.{legacy ? " Saved by an older BRAIN2 as minutes before the event." : ""}</span>
    </div>
  );
}

/** Search the coming events of the calendar (or every calendar) and pick one. */
function EventPicker({ calendarId, data, onPick, onClear }: {
  calendarId: string;
  data: Data;
  onPick: (ev: CalEvent) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const eventId = typeof data.event_id === "string" ? data.event_id : "";
  const title = typeof data.event_title === "string" ? data.event_title : "";
  const start = typeof data.event_start === "string" ? data.event_start : "";

  useEffect(() => {
    let live = true;
    setLoading(true);
    const now = new Date();
    const from = new Date(now.getTime() - 24 * 3600 * 1000);
    const to = new Date(now.getTime() + PICKER_DAYS * 24 * 3600 * 1000);
    calendarApi
      .events(from.toISOString(), to.toISOString(), calendarId ? [calendarId] : undefined)
      .then((evs) => live && (setEvents(evs), setError(null)))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [calendarId]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setQ("");
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const results = searchEvents(events, q);
  useEffect(() => setIndex(0), [q, open]);
  useEffect(() => {
    listRef.current?.querySelector(".wf-fp-item.active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const pick = (ev: CalEvent | undefined) => {
    if (!ev) return;
    onPick(ev);
    setOpen(false);
    setQ("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setIndex((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (open) pick(results[index]);
      else setOpen(true);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setQ("");
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const picked = eventId ? events.find((e) => e.id === eventId) : undefined;
  const shownTitle = picked?.title ?? title;
  const shownWhen = picked ? eventWhen(picked) : start ? eventWhen({ start, all_day: start.length <= 10 }) : "";
  const display = eventId ? `${shownTitle || "Event"}${shownWhen ? ` · ${shownWhen}` : ""}` : "";
  const gone = !!eventId && !loading && !error && !picked;

  return (
    <div className="wf-field">
      <span className="field-label">Pick the event</span>
      <div className={`wf-fp${open ? " open" : ""}`} ref={rootRef}>
        <div className="wf-fp-field">
          <Icon name={open ? "search" : "event"} size={16} className="wf-fp-lead" />
          <input className="input wf-fp-input" role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={open && results[index] ? `${listId}-${index}` : undefined} aria-label="Event"
            placeholder={open && display ? display : "Search upcoming events…"} value={open ? q : display} title={display || undefined}
            onChange={(e) => (setQ(e.target.value), open || setOpen(true))} onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onKeyDown={onKeyDown} />
          {eventId && !open && (
            <button className="icon-button wf-fp-clear" title="Clear the event" aria-label="Clear the event" onClick={onClear}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        {open && (
          <div className="wf-fp-menu" role="listbox" id={listId} ref={listRef} aria-label="Upcoming events">
            {results.map((ev, i) => (
              <div key={`${ev.id}:${ev.start}`} id={`${listId}-${i}`} role="option" aria-selected={i === index}
                className={`wf-fp-item${i === index ? " active" : ""}${ev.id === eventId ? " chosen" : ""}`}
                onMouseEnter={() => setIndex(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(ev)}>
                <span className="wf-calevent-dot" style={{ background: ev.color && ev.color !== "accent" ? ev.color : "var(--accent)" }} aria-hidden="true" />
                <span className="wf-fp-text">
                  <span className="wf-fp-name">{ev.title || "(no title)"}</span>
                  <span className="wf-fp-folder">{eventWhen(ev)}{ev.location ? ` · ${ev.location}` : ""}</span>
                </span>
                {ev.id === eventId && <Icon name="check" size={16} className="wf-fp-check" title="Picked" />}
              </div>
            ))}
            {!results.length && (
              <div className="wf-fp-empty muted small">
                {loading ? "Loading events…" : error ? error : q.trim() ? `No upcoming event matches “${q.trim()}”.` : `No events in the next ${PICKER_DAYS} days.`}
              </div>
            )}
          </div>
        )}
        {gone && (
          <span className="wf-sched-warn tiny">
            <Icon name="warning" size={14} /> This event isn't in the calendar's coming {PICKER_DAYS} days: it may be over, moved or deleted.
          </span>
        )}
      </div>
    </div>
  );
}
