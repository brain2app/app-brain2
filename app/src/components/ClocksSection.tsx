// Settings → Clocks: the OS clock and the user's clocks in other timezones (used by On Schedule triggers / the monitor).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clockApi } from "../lib/api";
import { cityName, clockDate, clockTime, filterTimezones, relativeOffset } from "../lib/clocks";
import type { Clock, TimezoneInfo } from "../lib/workflowTypes";
import { confirmDialog, promptDialog, reportError, useApp } from "../store";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { Spinner } from "./Spinner";

/** The current time, re-rendering every second. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

function ClockRow({ clock, now, osMinutes, onRename, onDelete }: {
  clock: Clock;
  now: Date;
  osMinutes: number;
  onRename?: () => void;
  onDelete?: () => void;
}) {
  return (
    <div className={`clock-card${clock.builtin ? " is-os" : ""}`} data-clock={clock.id}>
      <Icon name={clock.builtin ? "computer" : "public"} size={20} className="clock-card-icon" />
      <div className="clock-card-text">
        <strong className="clock-card-name">{clock.name}</strong>
        <span className="muted small">
          {clock.tz.replace(/_/g, " ")} · {clock.offset}
          {!clock.builtin && <> · {relativeOffset(clock.offset_minutes, osMinutes)}</>}
        </span>
      </div>
      <div className="clock-card-time">
        <span className="clock-time" data-testid="clock-time">{clockTime(clock, now)}</span>
        <span className="muted tiny">{clockDate(clock, now)}</span>
      </div>
      {onRename && (
        <button className="icon-button" title="Rename" aria-label={`Rename ${clock.name}`} onClick={onRename}>
          <Icon name="edit" size={17} />
        </button>
      )}
      {onDelete && (
        <button className="icon-button danger" title="Delete" aria-label={`Delete ${clock.name}`} onClick={onDelete}>
          <Icon name="delete" size={17} />
        </button>
      )}
    </div>
  );
}

function AddClockDialog({ osTz, existing, onClose, onAdded }: {
  osTz: string;
  existing: Clock[];
  onClose: () => void;
  onAdded: (c: Clock) => void;
}) {
  const [zones, setZones] = useState<TimezoneInfo[] | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<TimezoneInfo | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    clockApi.timezones().then(setZones).catch((e) => setError(e instanceof Error ? e.message : String(e)));
    search.current?.focus();
  }, []);
  const shown = useMemo(() => (zones ? filterTimezones(zones, query).slice(0, 300) : []), [zones, query]);
  const now = new Date();
  const pick = (t: TimezoneInfo) => {
    setPicked(t);
    if (!name || name === (picked ? cityName(picked.tz) : "")) setName(cityName(t.tz));
  };
  // Keep the picked timezone in view while moving through the list with the arrow keys.
  useEffect(() => {
    if (!picked) return;
    list.current?.querySelector(`[data-tz="${CSS.escape(picked.tz)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [picked]);
  const move = (step: number) => {
    if (!shown.length) return;
    const at = picked ? shown.findIndex((t) => t.tz === picked.tz) : -1;
    const next = at < 0 ? (step > 0 ? 0 : shown.length - 1) : Math.min(shown.length - 1, Math.max(0, at + step));
    pick(shown[next]);
  };
  const submit = async () => {
    if (!picked || !name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      onAdded(await clockApi.create(name.trim(), picked.tz));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const twin = picked ? existing.find((c) => c.tz === picked.tz) : undefined;
  return (
    <Modal
      title={<><Icon name="more_time" size={20} /> Add clock</>}
      onClose={onClose}
      className="add-clock-dialog"
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !picked || !name.trim()} onClick={submit}>
            {busy ? "Adding…" : "Add clock"}
          </button>
        </>
      }
    >
      <div className="add-clock">
        <div className="add-clock-search">
          <Icon name="search" size={18} className="muted" />
          <input
            ref={search}
            className="input"
            placeholder="Search by city, region or offset (e.g. Tokyo, Europe, +09)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                move(e.key === "ArrowDown" ? 1 : -1);
              } else if (e.key === "Enter") {
                e.preventDefault();
                // Enter takes the highlighted timezone; a second Enter adds the clock.
                if (picked && shown.some((t) => t.tz === picked.tz)) submit();
                else if (shown.length) pick(shown[0]);
              }
            }}
            role="combobox"
            aria-expanded="true"
            aria-controls="add-clock-tz-list"
            aria-activedescendant={picked ? `tz-${picked.tz}` : undefined}
            aria-label="Search timezones"
          />
        </div>
        <div className="tz-list" id="add-clock-tz-list" role="listbox" aria-label="Timezones" ref={list}>
          {!zones && !error && <div className="tz-empty"><Spinner /></div>}
          {zones && !shown.length && <div className="muted small tz-empty">No timezone matches “{query}”.</div>}
          {shown.map((t) => (
            <button
              key={t.tz}
              id={`tz-${t.tz}`}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={picked?.tz === t.tz}
              data-tz={t.tz}
              className={`tz-option${picked?.tz === t.tz ? " active" : ""}`}
              onClick={() => pick(t)}
              onDoubleClick={() => { pick(t); window.setTimeout(() => search.current?.focus()); }}
            >
              <span className="tz-option-name">
                {t.tz.replace(/_/g, " ")}
                {t.tz === osTz && <span className="tz-option-tag tiny">This computer</span>}
              </span>
              <span className="muted tiny tz-option-offset">{t.offset}</span>
              <span className="tz-option-time muted small">{clockTime({ tz: t.tz, builtin: false }, now, false)}</span>
            </button>
          ))}
        </div>
        <label className="add-clock-name">
          <span className="small">Clock name</span>
          <input
            className="input"
            value={name}
            maxLength={60}
            placeholder={picked ? cityName(picked.tz) : "Pick a timezone first"}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </label>
        {picked && (
          <div className="muted small add-clock-preview">
            <Icon name="schedule" size={15} /> {picked.tz.replace(/_/g, " ")} · {picked.offset} · now {clockTime({ tz: picked.tz, builtin: false }, now, false)}, {clockDate({ tz: picked.tz, builtin: false }, now)}
            {twin && <> · you already have “{twin.name}” in this timezone</>}
          </div>
        )}
        {error && <div className="danger-text small" role="alert">{error}</div>}
      </div>
    </Modal>
  );
}

export function ClocksSection() {
  const [clocks, setClocks] = useState<Clock[] | null>(null);
  const [adding, setAdding] = useState(false);
  const now = useNow();
  const load = useCallback(() => clockApi.list().then(setClocks).catch(reportError), []);
  useEffect(() => {
    load();
    // Offsets change with daylight saving time: refresh them now and then.
    const t = window.setInterval(load, 10 * 60_000);
    return () => window.clearInterval(t);
  }, [load]);

  const osClock = clocks?.find((c) => c.builtin);
  const userClocks = clocks?.filter((c) => !c.builtin) ?? [];

  const rename = async (c: Clock) => {
    const name = await promptDialog("Rename clock", { label: "Name", value: c.name, okLabel: "Save" });
    if (name && name.trim() && name.trim() !== c.name) await clockApi.update(c.id, { name: name.trim() }).then(load).catch(reportError);
  };
  const remove = async (c: Clock) => {
    const ok = await confirmDialog("Delete clock", `Delete the clock “${c.name}” (${c.tz})?`, { okLabel: "Delete", danger: true });
    if (!ok) return;
    try {
      await clockApi.remove(c.id);
      load();
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <>
      <h2>Clocks</h2>
      <p className="muted small">
        Schedules run on the OS clock unless you pick another clock. Add clocks in other timezones to run a schedule
        at, say, 09:00 in Tokyo.
      </p>
      {!clocks ? (
        <Spinner />
      ) : (
        <>
          <div className="connector-group">
            <h3>OS clock</h3>
            <p className="muted small">Your computer's clock and timezone. It can't be changed here.</p>
            {osClock && <ClockRow clock={osClock} now={now} osMinutes={osClock.offset_minutes} />}
          </div>
          <div className="connector-group">
            <div className="connector-group-head">
              <h3>Your clocks</h3>
              <button className="btn btn-small" onClick={() => setAdding(true)} data-testid="add-clock">
                <Icon name="add" size={16} /> Add clock
              </button>
            </div>
            <div className="clock-list">
              {userClocks.length ? (
                userClocks.map((c) => (
                  <ClockRow key={c.id} clock={c} now={now} osMinutes={osClock?.offset_minutes ?? 0}
                    onRename={() => rename(c)} onDelete={() => remove(c)} />
                ))
              ) : (
                <div className="muted small connector-empty">No clocks yet. Add one to schedule workflows in another timezone.</div>
              )}
            </div>
          </div>
        </>
      )}
      {adding && (
        <AddClockDialog
          osTz={osClock?.tz ?? ""}
          existing={userClocks}
          onClose={() => setAdding(false)}
          onAdded={(c) => {
            setAdding(false);
            useApp.getState().toast(`Added clock “${c.name}”`);
            load();
          }}
        />
      )}
    </>
  );
}
