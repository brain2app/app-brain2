// Workflow notifications (the "Beep a sound" DO node) in the Electron main process.
//
// The backend publishes `workflow.notify` events. A BRAIN2 window plays them itself (WebAudio / <audio>) and
// asks main to show the message as a native notification when it is hidden. Several windows (and main) all get
// the event: the first one to claim its id plays it, so a beep never sounds twice.
// When no window is open (e.g. macOS with every window closed, or background mode), main listens to the
// backend's event stream itself and plays the OS beep + shows the message.
const { BrowserWindow, Notification, ipcMain, shell } = require("electron");
const { openInMain, registerOpenIpc } = require("./openfile.cjs");

const MAX_REPEAT = 5;
const BEEP_GAP_MS = 450;
const claimed = new Set();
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

const openWindows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());

/** Listens to the backend's events while the app runs; acts only when no window is open. */
function startNotifyBridge(getConfig, opts = {}) {
  let ws = null;
  let retry = 1000;
  let stopped = false;
  const connect = () => {
    const cfg = getConfig();
    if (stopped || !cfg || !cfg.baseUrl || typeof WebSocket !== "function") return;
    const url = new URL(cfg.baseUrl.replace(/^http/, "ws") + "/api/events");
    if (cfg.token) url.searchParams.set("token", cfg.token);
    try {
      ws = new WebSocket(url.toString());
    } catch {
      setTimeout(connect, retry);
      return;
    }
    ws.onopen = () => (retry = 1000);
    ws.onmessage = (m) => {
      let ev;
      try {
        ev = JSON.parse(typeof m.data === "string" ? m.data : String(m.data));
      } catch {
        return;
      }
      if (ev && ev.type === "workflow.notify" && openWindows().length === 0) playInMain(ev, opts);
    };
    ws.onclose = () => {
      if (!stopped) setTimeout(connect, (retry = Math.min(retry * 2, 15000)));
    };
    ws.onerror = () => undefined;
  };
  connect();
  return () => {
    stopped = true;
    try {
      ws && ws.close();
    } catch {
      /* already closed */
    }
  };
}

/** IPC for the renderer: claim an event, the OS beep, a native notification. */
function registerNotifyIpc() {
  ipcMain.handle("brain2:notify-claim", (_e, id) => claim(id));
  ipcMain.handle("brain2:system-beep", (_e, repeat) => systemBeep(repeat));
  ipcMain.handle("brain2:show-notification", (_e, title, body) => showNotification(title, body));
  registerOpenIpc();
}

module.exports = { claim, playInMain, registerNotifyIpc, showNotification, startNotifyBridge, systemBeep };
