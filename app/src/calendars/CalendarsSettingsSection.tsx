// Settings → Calendars: every BRAIN2 calendar with its colour, source badges (Google, Microsoft, Apple, Local),
// account emails and last sync; Open, Sync (per calendar) and Delete (confirmed; remote calendars untouched).
import { type CSSProperties, useEffect, useMemo, useState } from "react";
import { Icon, UserIcon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { accountsApi } from "../lib/api";
import type { Account, Calendar } from "../lib/calTypes";
import { reportError } from "../store";
import { deleteFromSettings, goToCalendar, goToCalendars, syncFromSettings } from "./settingsActions";
import {
  KIND_ICON, KIND_LABEL, calendarAccounts, calendarKinds, calendarsTotalsText, lastSyncText, sortCalendars, sourceError,
  syncBlocker, syncSummary,
} from "./settingsList";
import { calColor, useCalendars } from "./store";
import "../styles/calendarsSettings.css";

type SyncView = { busy: true } | { busy: false; ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[] };

export function CalendarsSettingsSection() {
  const { calendars, loaded } = useCalendars();
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sync, setSync] = useState<Record<string, SyncView>>({});
  const [deleting, setDeleting] = useState<string | null>(null);
  const [, tick] = useState(0);

  const load = () => {
    setError(null);
    useCalendars.getState().load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    // Emails only; the list still works when accounts cannot load.
    accountsApi.connectors().then((c) => setAccounts(c.accounts)).catch(() => setAccounts([]));
  };
  useEffect(load, []);
  // Keep "synced N min ago" fresh while the section is open.
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(t);
  }, []);

  const list = useMemo(() => sortCalendars(calendars), [calendars]);

  const runSync = async (cal: Calendar) => {
    setSync((s) => ({ ...s, [cal.id]: { busy: true } }));
    try {
      const res = syncSummary(await syncFromSettings(cal));
      setSync((s) => ({ ...s, [cal.id]: { busy: false, ...res } }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSync((s) => ({ ...s, [cal.id]: { busy: false, ok: false, level: "error", title: "Sync failed", details: [msg] } }));
    }
  };

  const runDelete = async (cal: Calendar) => {
    setDeleting(cal.id);
    try {
      if (await deleteFromSettings(cal)) setSync(({ [cal.id]: _, ...rest }) => rest);
    } catch (e) {
      reportError(e);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <>
      <h2>Calendars</h2>
      <p className="muted small">
        Every calendar in BRAIN2. A calendar keeps its own local events and can also show calendars from your Google,
        Microsoft or Apple accounts. Sync pulls the latest events from those accounts. Deleting a calendar removes it and
        its events from BRAIN2 only; the calendars in your accounts are not touched.
      </p>
      <div className="connector-group" data-testid="calendars-settings-list">
        <div className="connector-group-head">
          <h3>Calendars</h3>
          {loaded && !error && list.length > 0 && <span className="muted small cal-set-totals">{calendarsTotalsText(list)}</span>}
          <button className="btn btn-small" onClick={load} title="Reload the list" aria-label="Reload calendars">
            <Icon name="refresh" size={16} />
          </button>
        </div>
        {error ? (
          <div className="muted small connector-empty cal-set-msg">
            <Icon name="error" size={16} /> Calendars could not load: {error}
            <button className="btn btn-small" onClick={load}><Icon name="refresh" size={16} /> Try again</button>
          </div>
        ) : !loaded ? (
          <Spinner />
        ) : !list.length ? (
          <div className="muted small connector-empty cal-set-msg" data-testid="calendars-empty">
            No calendars yet.
            <button className="btn btn-small" onClick={goToCalendars}><Icon name="add" size={16} /> Add a calendar</button>
          </div>
        ) : (
          <div className="cal-set-list">
            {list.map((cal) => {
              const s = sync[cal.id];
              const blocker = syncBlocker(cal);
              const kinds = calendarKinds(cal);
              const emails = calendarAccounts(cal, accounts);
              const when = lastSyncText(cal);
              const err = sourceError(cal);
              return (
                <div key={cal.id} className="cal-set-item" data-calendar={cal.id}
                  style={{ "--cal-color": calColor(cal.color) } as CSSProperties}>
                  <div className="cal-set-row">
                    <span className="cal-set-swatch" title="Calendar colour" aria-hidden="true">
                      <UserIcon value={cal.icon} fallback="calendar_month" size={16} />
                    </span>
                    <div className="cal-set-text">
                      <span className="cal-set-title">
                        <strong className="cal-set-name" title={cal.name}>{cal.name}</strong>
                        {kinds.map((k) => (
                          <span key={k} className={`cal-set-badge is-${k}`} data-testid="calendar-badge" data-kind={k}>
                            <Icon name={KIND_ICON[k]} size={13} /> {KIND_LABEL[k]}
                          </span>
                        ))}
                        {!cal.visible && <span className="cal-set-hidden" title="Hidden in the combined view">Hidden</span>}
                      </span>
                      <span className="cal-set-meta">
                        {emails.length > 0 && (
                          <span className="cal-set-accounts" data-testid="calendar-accounts" title={emails.join("\n")}>
                            <Icon name="account_circle" size={14} /> {emails.join(", ")}
                          </span>
                        )}
                        {cal.sources.length > 0 && (
                          <span title={cal.sources.map((x) => x.remote_name).join("\n")}>
                            {cal.sources.length} connected
                          </span>
                        )}
                        {!cal.sources.length && <span>Events stored in BRAIN2 only</span>}
                        {when && (
                          <span data-testid="calendar-last-sync" title={cal.last_sync ? new Date(cal.last_sync).toLocaleString() : undefined}>
                            <Icon name="schedule" size={14} /> {when}
                          </span>
                        )}
                      </span>
                      {err && <span className="cal-set-err small" title={err}><Icon name="warning" size={14} /> {err}</span>}
                    </div>
                    <div className="cal-set-actions">
                      <button className="btn btn-small" data-action="open" title="Open this calendar" aria-label={`Open ${cal.name}`}
                        onClick={() => goToCalendar(cal.id)}>
                        <Icon name="open_in_new" size={15} /> Open
                      </button>
                      <button className="btn btn-small" data-action="sync" title={blocker ?? "Pull the latest events from the connected accounts"}
                        aria-label={`Sync ${cal.name}`} disabled={!!blocker || s?.busy} onClick={() => runSync(cal)}>
                        <Icon name={s?.busy ? "progress_activity" : "sync"} size={15} className={s?.busy ? "spin" : undefined} />
                        {s?.busy ? "Syncing…" : "Sync"}
                      </button>
                      <button className="btn btn-small" data-action="delete" title="Delete calendar" aria-label={`Delete ${cal.name}`}
                        disabled={deleting === cal.id} onClick={() => runDelete(cal)}>
                        <Icon name="delete" size={15} /> Delete
                      </button>
                    </div>
                  </div>
                  {s && !s.busy && (
                    <div className={`cal-set-result is-${s.level}`} data-testid="calendar-sync-result" role="status">
                      <Icon name={s.level === "ok" ? "check_circle" : s.level === "warn" ? "warning" : "error"} size={16} />
                      <div>
                        <div>{s.title}</div>
                        {s.details.length > 0 && <ul>{s.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
                      </div>
                      <button className="icon-button" aria-label="Dismiss sync result" title="Dismiss"
                        onClick={() => setSync(({ [cal.id]: _, ...rest }) => rest)}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
