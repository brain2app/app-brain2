// Handles `workflow.notify` events in this window. Beep a sound: built-in sounds with WebAudio, a vault audio file
// with <audio>, the OS sound through the desktop bridge, and the message as a notification when the window is hidden.
// Open a file: a vault file tab (window brought to the front), the OS default app or the browser.
import { bridge } from "../lib/bridge";
import { rawUrl } from "../lib/api";
import type { BrainEvent } from "../lib/types";
import { useApp, useWorkspace } from "../store";
import { type NotifyDeps, type NotifyEvent, handleNotify, playFile, playTones } from "./beep";
import { type OpenDeps, type OpenEvent, handleOpen } from "./openfile";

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

/** Shows a vault file in a tab of this window: switches to its vault (if needed) and opens the file. */
export async function openVaultFile(vaultId: string, path: string): Promise<void> {
  useApp.getState().navigate({ module: "vault", vaultId });
  await useWorkspace.getState().openVault(vaultId);
  if (useWorkspace.getState().vaultId === vaultId) useWorkspace.getState().openFile(path);
}

export function openDeps(): OpenDeps {
  const b = window.brain2;
  return {
    claim: (id) => b?.claimNotify?.(id) ?? Promise.resolve(true),
    focus: () => (b?.focusWindow ? b.focusWindow() : window.focus()),
    openInApp: openVaultFile,
    openPath: b ? (p) => bridge.openPath(p) : undefined,
    openRaw: (vaultId, path) => window.open(rawUrl(vaultId, path), "_blank", "noopener"),
    openExternal: (url) => bridge.openExternal(url),
  };
}

/** Handles a backend event if it is a workflow notification; errors are swallowed (it must never break the app). */
export function playWorkflowNotify(ev: BrainEvent | NotifyEvent | OpenEvent): void {
  if (ev.type !== "workflow.notify") return;
  const kind = (ev as { kind?: string }).kind;
  if (kind === "open") handleOpen(ev as OpenEvent, openDeps()).catch(() => undefined);
  else handleNotify(ev as NotifyEvent, notifyDeps()).catch(() => undefined);
}
