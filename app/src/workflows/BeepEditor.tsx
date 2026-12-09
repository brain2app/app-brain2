// Beep a sound inspector: the sound (built-in or a vault audio file), how many times, an optional message shown as
// a notification when the window is hidden, and a preview button.
import { useState } from "react";
import { Icon } from "../components/Icon";
import { rawUrl } from "../lib/api";
import { isElectron } from "../lib/bridge";
import { MAX_MESSAGE, MAX_REPEAT, MIN_REPEAT, SOUNDS, type BeepSound, isAudioPath, playFile, playTones, repeatOf, soundOf } from "./beep";
import { VaultFilePicker } from "./VaultFilePicker";

type Data = Record<string, unknown>;

const REPEATS = Array.from({ length: MAX_REPEAT - MIN_REPEAT + 1 }, (_, i) => MIN_REPEAT + i);

export function BeepEditor({ nodeId, data, onChange }: { nodeId: string; data: Data; onChange: (patch: Data) => void }) {
  const sound = soundOf(data);
  const repeat = repeatOf(data);
  const vaultId = typeof data.vault_id === "string" ? data.vault_id : "";
  const path = typeof data.path === "string" ? data.path : "";
  const message = typeof data.message === "string" ? data.message : "";
  const [previewError, setPreviewError] = useState("");
  const [perm, setPerm] = useState(() => (typeof Notification === "undefined" ? "denied" : Notification.permission));
  const missingFile = sound === "custom" && (!vaultId || !path);

  const preview = async () => {
    setPreviewError("");
    if (sound === "custom") {
      if (missingFile) return;
      if (!(await playFile(rawUrl(vaultId, path), repeat))) setPreviewError("This file can't be played. Check that it is still in the vault.");
    } else if (sound === "system" && window.brain2?.systemBeep) {
      await window.brain2.systemBeep(repeat);
    } else if (!playTones(sound, repeat)) {
      setPreviewError("Sound isn't available here.");
    }
  };

  const pickSound = (s: BeepSound) => {
    setPreviewError("");
    onChange({ sound: s });
  };

  // Arrow keys move between options, as in any radio group.
  const onArrows = <T,>(list: T[], current: T, choose: (v: T) => void) => (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = (list.indexOf(current) + step + list.length) % list.length;
    choose(list[i]);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("button");
    buttons[i]?.focus();
  };

  return (
    <div className="wf-sched wf-beep" data-node={nodeId}>
      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-sound`}>Sound</span>
        <div className="segmented small wf-beep-sounds" role="radiogroup" aria-labelledby={`${nodeId}-sound`}
          onKeyDown={onArrows(SOUNDS.map((s) => s.id), sound, pickSound)}>
          {SOUNDS.map((s) => (
            <button key={s.id} type="button" role="radio" aria-checked={sound === s.id} tabIndex={sound === s.id ? 0 : -1}
              className={sound === s.id ? "active" : ""} title={s.hint} onClick={() => pickSound(s.id)}>
              <Icon name={s.icon} size={15} /> {s.label}
            </button>
          ))}
        </div>
        <span className="muted tiny">{SOUNDS.find((s) => s.id === sound)!.hint}{sound === "system" && !isElectron ? " (in the browser, a short beep)" : ""}.</span>
      </div>

      {sound === "custom" && (
        <div className="wf-field">
          <span className="field-label" id={`${nodeId}-file`}>Sound file</span>
          <VaultFilePicker
            id={`${nodeId}-file-input`}
            label="Sound file"
            placeholder="Search the audio files of your vaults…"
            filter={(f) => isAudioPath(f.path)}
            value={vaultId && path ? { vault_id: vaultId, path } : null}
            onChange={(v) => onChange({ vault_id: v?.vault_id ?? "", path: v?.path ?? "" })}
          />
          {missingFile ? (
            <span className="wf-field-error tiny" role="alert"><Icon name="error" size={14} /> Pick an audio file (.mp3, .wav, .ogg or .m4a) from one of your vaults.</span>
          ) : (
            <span className="muted tiny">Add an audio file to a vault to use it here. If it can't be played, the chime plays instead.</span>
          )}
        </div>
      )}

      <div className="wf-field">
        <span className="field-label" id={`${nodeId}-repeat`}>Repeat</span>
        <div className="wf-sched-row">
          <div className="segmented small wf-beep-repeat" role="radiogroup" aria-labelledby={`${nodeId}-repeat`}
            onKeyDown={onArrows(REPEATS, repeat, (n) => onChange({ repeat: n }))}>
            {REPEATS.map((n) => (
              <button key={n} type="button" role="radio" aria-checked={repeat === n} tabIndex={repeat === n ? 0 : -1}
                aria-label={n === 1 ? "Once" : `${n} times`} className={repeat === n ? "active" : ""} onClick={() => onChange({ repeat: n })}>
                {n}×
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-small wf-beep-play" onClick={preview} disabled={missingFile} title="Play the sound now">
            <Icon name="play_arrow" size={16} /> Preview
          </button>
        </div>
        {previewError && <span className="wf-field-error tiny" role="alert"><Icon name="error" size={14} /> {previewError}</span>}
      </div>

      <div className="wf-field">
        <label className="field-label" htmlFor={`${nodeId}-message`}>Message <span className="muted">(optional)</span></label>
        <input id={`${nodeId}-message`} className="input" value={message} maxLength={MAX_MESSAGE}
          placeholder="e.g. {{workflow}} finished: {{input}}" onChange={(e) => onChange({ message: e.target.value })} />
        <span className="muted tiny">
          Shown as a notification when BRAIN2's window is hidden or in the background, and passed to the next step.
          Use {"{{input}}"}, {"{{workflow}}"}, {"{{time}}"} or a node's output.
        </span>
        {!isElectron && message.trim() && perm === "default" && (
          <button type="button" className="link-button tiny wf-beep-perm"
            onClick={() => Notification.requestPermission().then(setPerm).catch(() => undefined)}>
            <Icon name="notifications_active" size={14} /> Allow notifications in this browser
          </button>
        )}
      </div>

      <p className="muted tiny">The step finishes at once: the next steps don't wait for the sound to end.</p>
    </div>
  );
}
