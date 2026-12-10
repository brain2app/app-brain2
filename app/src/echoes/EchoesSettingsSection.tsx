// Settings → Echoes: every echo with its icon, name and type (API model, or Terminal CLI with Claude Code / Codex /
// OpenCode), its model and where it runs, and two actions: Go to echo (its page) and Chat (its page, task box focused).
import { useEffect, useMemo } from "react";
import { Icon, UserIcon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { chatTitle, echoBadges, echoDetail, echoesTotalsText, sortEchoes, TYPE_ICON } from "./settingsList";
import { chatWithEcho, goToEcho, goToEchoes } from "./settingsActions";
import { useEchoes } from "./store";
import "../styles/echoesSettings.css";

export function EchoesSettingsSection() {
  const { echoes, loaded, error } = useEchoes();
  const load = () => {
    useEchoes.getState().load().catch(() => undefined);
  };
  useEffect(load, []);
  const list = useMemo(() => sortEchoes(echoes), [echoes]);

  return (
    <>
      <h2>Echoes</h2>
      <p className="muted small">
        Every echo (agent) in BRAIN2. API model echoes call an OpenAI-compatible endpoint; Terminal CLI echoes run Claude Code,
        Codex or OpenCode in a visible terminal tab. Go to echo opens its settings and prompts; Chat opens it ready to give it a task.
      </p>
      <div className="connector-group" data-testid="echoes-settings-list">
        <div className="connector-group-head">
          <h3>Echoes</h3>
          {loaded && !error && list.length > 0 && <span className="muted small echo-set-totals">{echoesTotalsText(list)}</span>}
          <button className="btn btn-small" onClick={load} title="Reload the list" aria-label="Reload echoes">
            <Icon name="refresh" size={16} />
          </button>
        </div>
        {error ? (
          <div className="muted small connector-empty echo-set-msg">
            <Icon name="error" size={16} /> Echoes could not load: {error}
            <button className="btn btn-small" onClick={load}><Icon name="refresh" size={16} /> Try again</button>
          </div>
        ) : !loaded ? (
          <Spinner />
        ) : !list.length ? (
          <div className="muted small connector-empty echo-set-msg" data-testid="echoes-empty">
            No echoes yet.
            <button className="btn btn-small" onClick={goToEchoes}><Icon name="add" size={16} /> New echo</button>
          </div>
        ) : (
          <div className="echo-set-list">
            {list.map((e) => {
              const detail = echoDetail(e);
              return (
                <div key={e.id} className={`echo-set-item is-${e.kind}`} data-echo={e.id} data-kind={e.kind}>
                  <span className="echo-set-icon" aria-hidden="true">
                    <UserIcon value={e.icon ?? ""} fallback={TYPE_ICON[e.kind]} size={16} />
                  </span>
                  <div className="echo-set-text">
                    <span className="echo-set-title">
                      <strong className="echo-set-name" title={e.name}>{e.name}</strong>
                      {echoBadges(e).map((b) => (
                        <span key={b.kind} className={`echo-set-badge is-${b.kind}`} title={b.title} data-testid="echo-badge" data-kind={b.kind}>
                          <Icon name={b.icon} size={13} /> {b.label}
                        </span>
                      ))}
                    </span>
                    <span className="echo-set-detail" title={detail}>{detail}</span>
                  </div>
                  <div className="echo-set-actions">
                    <button className="btn btn-small" data-action="open" title="Open this echo's page" aria-label={`Go to ${e.name}`}
                      onClick={() => goToEcho(e.id)}>
                      <Icon name="open_in_new" size={15} /> Go to echo
                    </button>
                    <button className="btn btn-small" data-action="chat" title={chatTitle(e)} aria-label={`Chat with ${e.name}`}
                      onClick={() => chatWithEcho(e.id)}>
                      <Icon name="chat" size={15} /> Chat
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
