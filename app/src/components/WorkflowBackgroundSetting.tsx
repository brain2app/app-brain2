// Settings → Workflow: "Run workflows in the background" (see lib/background.ts and electron/background.cjs).
import { useId } from "react";
import { NEVER_AT_LOGIN, backgroundDescription, closeBehaviour } from "../lib/backgroundText";
import { config, isElectron } from "../lib/bridge";
import { useApp } from "../store";
import { PauseSettingRow } from "../workflows/PauseControls";

export function WorkflowBackgroundSetting() {
  const on = useApp((s) => s.settings.backgroundWorkflows === true);
  const update = useApp((s) => s.updateSettings);
  const titleId = useId();
  const descId = useId();
  const tray = config.tray !== false; // false: a Linux desktop without a system tray
  return (
    <>
      <h3>Background</h3>
      <div className="setting-row" data-setting="backgroundWorkflows">
        <div className="setting-info">
          <div className="setting-title" id={titleId}>Run workflows in the background</div>
          <div className="setting-description" id={descId}>
            {backgroundDescription(config.platform, isElectron, tray)}
            {isElectron && (
              <div className="setting-hint" data-testid="background-state">
                {closeBehaviour(config.platform, on, tray)} {NEVER_AT_LOGIN}
              </div>
            )}
          </div>
        </div>
        <div className="setting-control">
          <button
            className={`toggle${on ? " on" : ""}`}
            role="switch"
            aria-checked={on}
            aria-labelledby={titleId}
            aria-describedby={descId}
            disabled={!isElectron}
            title={isElectron ? undefined : "Available in the desktop app"}
            onClick={() => update({ backgroundWorkflows: !on })}
          >
            <span />
          </button>
        </div>
      </div>
      <PauseSettingRow />
    </>
  );
}
