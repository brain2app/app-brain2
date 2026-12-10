// Pause background workflows: the Settings → Workflow row and the banner on the Workflow home while paused.
import { useEffect, useId } from "react";
import { Icon } from "../components/Icon";
import { config, isElectron, isMac } from "../lib/bridge";
import { reportError, useApp } from "../store";
import { pauseHint, sinceText, usePause } from "./pause";

function useLoadedPause() {
  const state = usePause();
  useEffect(() => {
    if (!usePause.getState().loaded) usePause.getState().load().catch(() => undefined);
  }, []);
  return state;
}

/** Settings → Workflow: "Pause background workflows" (also in the menu bar / tray). */
export function PauseSettingRow() {
  const { paused, since, busy } = useLoadedPause();
  const background = useApp((s) => s.settings.backgroundWorkflows === true);
  const hint = pauseHint({ paused, since, menuBar: isElectron && isMac && background,
    tray: isElectron && !isMac && background && config.tray !== false,
  });
  const titleId = useId();
  const descId = useId();
  return (
    <div className="setting-row" data-setting="pauseBackgroundWorkflows">
      <div className="setting-info">
        <div className="setting-title" id={titleId}>Pause background workflows</div>
        <div className="setting-description" id={descId}>
          Scheduled, always-on and change-triggered workflows don't start while paused. Anything that falls due
          meanwhile is skipped, not run later. Runs already going finish, and you can still run a workflow by hand.
          {hint && (
            <div className="setting-hint" data-testid={paused ? "pause-state" : "pause-hint"}>
              {hint}
            </div>
          )}
        </div>
      </div>
      <div className="setting-control">
        <button
          className={`toggle${paused ? " on" : ""}`}
          role="switch"
          aria-checked={paused}
          aria-labelledby={titleId}
          aria-describedby={descId}
          disabled={busy}
          onClick={() => usePause.getState().set(!paused).catch(reportError)}
        >
          <span />
        </button>
      </div>
    </div>
  );
}

/** "Since 14:05. " (capitalised, for the banner), or nothing when unknown. */
function sinceSentence(since: string | null): string {
  const s = sinceText(since);
  return s ? `${s[0].toUpperCase()}${s.slice(1)}. ` : "";
}

/** Workflow home: says that nothing starts by itself while paused, with a Resume button. */
export function PausedBanner() {
  const { paused, since, busy } = useLoadedPause();
  if (!paused) return null;
  return (
    <div className="wf-always-status tone-warn wf-paused-banner" role="status" data-testid="paused-banner">
      <Icon name="pause_circle" size={16} />
      <span>
        <strong>Background workflows are paused</strong>
        <span className="muted tiny">
          {sinceSentence(since)}Scheduled and triggered runs won't start until you resume. Manual runs still work.
        </span>
      </span>
      <button
        className="btn btn-small"
        disabled={busy}
        aria-label="Resume background workflows"
        onClick={() => usePause.getState().set(false).catch(reportError)}
      >
        <Icon name="play_arrow" size={16} /> Resume
      </button>
    </div>
  );
}
