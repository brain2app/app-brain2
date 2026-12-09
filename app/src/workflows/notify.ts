// Plays `workflow.notify` events (Beep a sound) in this window: built-in sounds with WebAudio, a vault audio file
// with <audio>, the OS sound through the desktop bridge, and the message as a notification when the window is hidden.
import { rawUrl } from "../lib/api";
import type { BrainEvent } from "../lib/types";
import { type NotifyDeps, type NotifyEvent, handleNotify, playFile, playTones } from "./beep";

function browserNotify(title: string, body: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  new Notification(title, { body, silent: true });
}

export function notifyDeps(): NotifyDeps {
  const b = window.brain2;
  return {
    claim: (id) => b?.claimNotify?.(id) ?? Promise.resolve(true),
    tones: playTones,
    file: (vaultId, path, repeat) => playFile(rawUrl(vaultId, path), repeat),
    system: b?.systemBeep ? (repeat) => b.systemBeep!(repeat) : undefined,
    notify: b?.showNotification ? (title, body) => b.showNotification!(title, body) : browserNotify,
    hidden: () => document.visibilityState === "hidden" || !document.hasFocus(),
  };
}

/** Plays a backend event if it is a workflow notification; errors are swallowed (a beep must never break the app). */
export function playWorkflowNotify(ev: BrainEvent | NotifyEvent): void {
  if (ev.type !== "workflow.notify") return;
  handleNotify(ev as NotifyEvent, notifyDeps()).catch(() => undefined);
}
