// Workflow notifications (the "Beep a sound" DO node) in the Electron main process.
//
// The backend publishes `workflow.notify` events. A BRAIN2 window plays them itself (WebAudio / <audio>) and
// asks main to show the message as a native notification when it is hidden. Several windows (and main) all get
// the event: the first one to claim its id plays it, so a beep never sounds twice.
// When no window can (none open, e.g. macOS with every window closed or background mode without a window; or only
// hidden ones that did not claim it in time), main plays the OS beep + shows the message. Main hears the events
// through background mode's event bridge (background.cjs, `onNotify`): one subscription for tray status and notify.
const { BrowserWindow, Notification, ipcMain, shell } = require("electron");
const { openInMain, registerOpenIpc } = require("./openfile.cjs");

const MAX_REPEAT = 5;
const BEEP_GAP_MS = 450;
const claimed = new Set();
let showWindow = null; // background.showWindow (shows a hidden window or creates one), set by registerNotifyIpc
const claimOrder = [];

/** True the first time an event id is claimed (by a window or by main); ids are remembered for a while. */
function claim(id) {
  if (typeof id !== "string" || !id) return true;
  if (claimed.has(id)) return false;
  claimed.add(id);
  claimOrder.push(id);
  while (claimOrder.length > 500) claimed.delete(claimOrder.shift());
  return true;
}

const clampRepeat = (n) => Math.max(1, Math.min(MAX_REPEAT, Math.trunc(Number(n)) || 1));

/** The OS alert sound, `repeat` times. */
function systemBeep(repeat = 1) {
  const n = clampRepeat(repeat);
  for (let i = 0; i < n; i++) setTimeout(() => shell.beep(), i * BEEP_GAP_MS);
}

/** A native notification (silent: the sound is played separately). */
function showNotification(title, body) {
  if (!Notification.isSupported()) return false;
  const text = typeof body === "string" ? body.slice(0, 300) : "";
  if (!text.trim()) return false;
  const n = new Notification({ title: (typeof title === "string" && title.trim()) || "BRAIN2", body: text, silent: true });
  n.on("click", () => {
    if (showWindow) {
      showWindow();
      return;
    }
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  n.show();
  return true;
}

/** Plays a notify event from main (no window can): system beep + the message, if any; or opens the file of an
 * "Open a file" event (`opts.createWindow` shows BRAIN2 targets in a new window). */
function playInMain(ev, opts = {}) {
  if (!ev || ev.type !== "workflow.notify" || !claim(ev.id)) return false;
  if (ev.kind === "open") return openInMain(ev, opts) !== null;
  systemBeep(ev.repeat);
  if (ev.message) showNotification(ev.workflow_name || "BRAIN2", ev.message);
  return true;
}

/** How long a hidden window gets to claim an event before main plays it instead (a throttled or stalled page). */
const HIDDEN_GRACE_MS = 1500;

/**
 * Who plays a notify event, from the app windows that exist (`windows`) and those visible (`visible`):
 *   - "main": no window at all (macOS with every window closed, background mode without a window): main right away;
 *   - "fallback": only hidden windows (background mode, closed to the menu bar / tray): the window plays it (it
 *     keeps running unthrottled), main plays it after a short grace if no window claimed it;
 *   - "window": a visible window plays it.
 */
function notifyRoute({ windows, visible }) {
  if (!windows) return "main";
  if (!visible) return "fallback";
  return "window";
}

/**
 * The `onNotify` handler for background mode's event bridge (background.cjs): the main process's one subscription
 * to the backend's live events also drives Beep a sound and Open a file when no window can.
 */
function createNotifyHandler(opts = {}, { setTimer = setTimeout, graceMs = HIDDEN_GRACE_MS } = {}) {
  return (ev, counts) => {
    if (!ev || ev.type !== "workflow.notify") return;
    const route = notifyRoute(counts || {});
    if (route === "main") playInMain(ev, opts);
    else if (route === "fallback") setTimer(() => playInMain(ev, opts), graceMs);
  };
}

/** IPC for the renderer: claim an event, the OS beep, a native notification. */
function registerNotifyIpc({ showWindow: show } = {}) {
  if (typeof show === "function") showWindow = show;
  ipcMain.handle("brain2:notify-claim", (_e, id) => claim(id));
  ipcMain.handle("brain2:system-beep", (_e, repeat) => systemBeep(repeat));
  ipcMain.handle("brain2:show-notification", (_e, title, body) => showNotification(title, body));
  registerOpenIpc();
}

module.exports = { claim, createNotifyHandler, notifyRoute, playInMain, registerNotifyIpc, showNotification, systemBeep };
