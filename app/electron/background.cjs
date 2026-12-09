// Background mode (Settings → Workflow → "Run workflows in the background") for the Electron main process.
//
// ON: closing the last window keeps BRAIN2 alive (the window is hidden on macOS, destroyed elsewhere) so the
// backend scheduler keeps running workflows; a second launch, the Dock icon or the tray shows the window again.
// OFF: closing behaves as each OS normally does (macOS keeps the app in the Dock; Windows/Linux quit).
//
// The main process also listens to the backend's live events (the same WebSocket the UI uses) so it knows which
// workflows are running (tray status) and can notify the user when no window is open.
"use strict";

// ---------------------------------------------------------------- pure decisions (unit tested)

/**
 * What a window 'close' should do. `others` counts the other app windows (visible or hidden).
 * Background mode ON keeps the last window around instead of closing it:
 *   - macOS: "hide" (menu bar icon, Dock);
 *   - Windows / Linux with a tray icon (`tray`): "hide" to the tray, a click on the icon shows it again;
 *   - Linux without a tray (stock GNOME): "minimize", so the window can still be found in the dock / taskbar.
 * Every other close really closes (Windows/Linux keep the app alive through `keepAliveWhenAllClosed`).
 */
function closeAction({ platform, background, quitting, others, tray = false }) {
  if (quitting || !background || others > 0) return "close";
  if (platform === "darwin") return "hide";
  return tray ? "hide" : "minimize";
}

/** Whether the app stays alive once every window is gone. */
function keepAliveWhenAllClosed({ platform, background }) {
  return platform === "darwin" || !!background;
}

/** The setting as stored by the UI (GET /api/settings). Anything but a literal true is OFF. */
function backgroundFromSettings(settings) {
  return !!settings && typeof settings === "object" && settings.backgroundWorkflows === true;
}

/** Keeps the latest state of every workflow run seen on the event stream (tray status line). */
class RunTracker {
  constructor() {
    this.runs = new Map(); // run id -> run
    this.last = null; // the most recent finished run
  }

  /** Feeds one backend event; returns true when the status changed. */
  update(ev) {
    if (!ev || ev.type !== "workflow.run" || !ev.run || typeof ev.run !== "object") return false;
    const run = ev.run;
    const id = run.id || `${ev.workflow_id || run.workflow_id}:${run.started_at}`;
    if (run.status === "running") {
      this.runs.set(id, run);
    } else {
      this.runs.delete(id);
      this.last = run;
    }
    return true;
  }

  /**
   * Starts from the runs going now (GET /api/workflows/pause -> running: [{run_id, workflow_id}]), e.g. when the
   * event stream (re)connects in the middle of a run. Runs no longer listed are dropped; returns true on a change.
   */
  seed(running) {
    if (!Array.isArray(running)) return false;
    const next = new Map();
    for (const r of running) {
      if (!r || typeof r !== "object" || !r.run_id) continue;
      next.set(r.run_id, this.runs.get(r.run_id) || { id: r.run_id, workflow_id: r.workflow_id, status: "running" });
    }
    const same = next.size === this.runs.size && [...next.keys()].every((k) => this.runs.has(k));
    this.runs = next;
    return !same;
  }

  /** Workflows with at least one run in progress. */
  running() {
    return new Set([...this.runs.values()].map((r) => r.workflow_id)).size;
  }

  status() {
    return { running: this.running(), last: this.last };
  }

  /** One line for the tray menu: "2 workflows running", "Last run: done at 14:05", or "No runs yet". */
  label(formatTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) {
    const n = this.running();
    if (n) return `${n} workflow${n === 1 ? "" : "s"} running`;
    if (!this.last) return "No runs yet";
    const at = this.last.finished_at || this.last.started_at;
    const word = this.last.status === "error" ? "failed" : this.last.status === "stopped" ? "stopped" : "done";
    return at ? `Last run: ${word} at ${formatTime(at)}` : `Last run: ${word}`;
  }
}

/**
 * A native notification for a ``workflow.notify`` event when no window can handle it, or null.
 * ``beep`` is how many system beeps to play (kind "beep", repeat 1-5).
 */
function nativeNotification(ev) {
  if (!ev || ev.type !== "workflow.notify") return null;
  const message = typeof ev.message === "string" ? ev.message.trim() : "";
  const beep = ev.kind === "beep" ? Math.max(1, Math.min(5, Number(ev.repeat) || 1)) : 0;
  if (!message && !beep) return null;
  const name = typeof ev.workflow_name === "string" && ev.workflow_name.trim() ? ev.workflow_name.trim() : "";
  return { title: name ? `BRAIN2 · ${name}` : "BRAIN2", body: message, beep };
}

/** The live events URL of a backend (``/api/events`` over WebSocket, with the token). */
function eventsUrl(baseUrl, token) {
  const url = new URL(String(baseUrl).replace(/\/$/, "").replace(/^http/, "ws") + "/api/events");
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Subscribes to the backend's live events and reconnects (500 ms doubling up to 8 s) until stopped.
 * ``WebSocketImpl`` defaults to the global WebSocket (Node 22 / Electron main).
 */
function createEventBridge({ baseUrl, token, onEvent, onOpen, WebSocketImpl = globalThis.WebSocket, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let ws = null;
  let stopped = false;
  let retry = 500;
  let timer = null;
  const bridge = { connected: false, start, stop };

  function schedule() {
    if (stopped) return;
    timer = setTimer(connect, retry);
    retry = Math.min(retry * 2, 8000);
  }

  function connect() {
    timer = null;
    if (stopped || !WebSocketImpl) return;
    try {
      ws = new WebSocketImpl(eventsUrl(baseUrl, token));
    } catch {
      schedule();
      return;
    }
    ws.onopen = () => {
      retry = 500;
      bridge.connected = true;
      if (onOpen) {
        try {
          Promise.resolve(onOpen()).catch(() => {});
        } catch {
          /* best effort */
        }
      }
    };
    ws.onmessage = (m) => {
      let ev;
      try {
        ev = JSON.parse(typeof m.data === "string" ? m.data : String(m.data));
      } catch {
        return; // ignore malformed
      }
      try {
        onEvent(ev);
      } catch (err) {
        console.error("[brain2] background event handler failed:", err);
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      bridge.connected = false;
      ws = null;
      schedule();
    };
  }

  function start() {
    stopped = false;
    if (!ws && !timer) connect();
    return bridge;
  }

  function stop() {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    ws = null;
    bridge.connected = false;
  }

  return bridge;
}

// ---------------------------------------------------------------- Electron wiring

/**
 * Wires background mode into the Electron app. ``deps``: { app, BrowserWindow, Notification, shell, ipcMain,
 * createWindow, platform, onNotify }. ``onNotify(ev, { windows, visible })`` handles every ``workflow.notify``
 * event (Beep a sound, Open a file) seen on the event stream; without it, a windowless app beeps and notifies here.
 * Returns the controller the main process (and the tray) use.
 */
function setupBackground(deps) {
  const { app, Notification, shell, ipcMain, createWindow, onNotify } = deps;
  const platform = deps.platform || process.platform;
  const windows = new Set(); // app windows (not the hidden PDF printer)
  const statusListeners = new Set();
  const tracker = new RunTracker();
  let on = false;
  let paused = false; // background workflows paused (tray "Pause background workflows"; kept by the backend)
  let config = null;
  let eventBridge = null;
  let trayShown = () => false; // whether the tray icon exists right now (Windows / Linux close-to-tray)

  const alive = () => [...windows].filter((w) => !w.isDestroyed());
  const visible = () => alive().filter((w) => w.isVisible());

  function applyThrottling() {
    // Minimised windows keep reacting to workflow events (sounds, open file) right away while background mode is ON.
    for (const w of alive()) w.webContents.setBackgroundThrottling(!on);
  }

  const snapshot = () => ({ ...tracker.status(), label: tracker.label(), background: on, paused });

  function emitStatus() {
    const s = snapshot();
    for (const cb of statusListeners) {
      try {
        cb(s);
      } catch (err) {
        console.error("[brain2] background status listener failed:", err);
      }
    }
  }

  function set(value) {
    const next = !!value;
    if (next === on) return;
    on = next;
    applyThrottling();
    emitStatus();
    // Windows / Linux: turning it OFF removes the tray icon, so a window hidden in the tray comes back.
    if (!on && platform !== "darwin" && alive().length && visible().length === 0) showWindow();
  }

  /** Registers an app window: close-to-background, re-show notification, throttling. */
  function track(win) {
    windows.add(win);
    win.webContents.setBackgroundThrottling(!on);
    win.on("close", (event) => {
      const others = alive().filter((w) => w !== win).length;
      const action = closeAction({ platform, background: on, quitting: !!app.isQuitting, others, tray: !!trayShown() });
      if (action === "minimize") {
        event.preventDefault();
        win.minimize();
      } else if (action === "hide") {
        event.preventDefault();
        if (win.isFullScreen()) {
          // A fullscreen window must leave fullscreen first, or macOS leaves a black space behind.
          win.once("leave-full-screen", () => win.hide());
          win.setFullScreen(false);
        } else win.hide();
      }
    });
    // Shown again after living in the background: the UI refreshes what may have gone stale (account sign-ins).
    win.on("show", () => {
      if (!win.isDestroyed()) win.webContents.send("brain2:window-shown");
    });
    win.on("closed", () => windows.delete(win));
    return win;
  }

  /** Shows (or creates) the main window: second launch, Dock click, tray "Open BRAIN2". */
  function showWindow() {
    const [win] = alive();
    if (!win) {
      const created = createWindow();
      return windows.has(created) ? created : track(created);
    }
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return win;
  }

  async function readSetting() {
    if (!config) return;
    try {
      const r = await fetch(`${config.baseUrl}/api/settings`, { headers: authHeaders() });
      if (r.ok) set(backgroundFromSettings(await r.json()));
    } catch (err) {
      console.error("[brain2] could not read the background setting:", err && err.message);
    }
  }

  const authHeaders = () => (config && config.token ? { Authorization: `Bearer ${config.token}` } : {});

  /** Reads the pause state and the runs going now (startup, reconnect). */
  async function readPause() {
    if (!config) return;
    try {
      const r = await fetch(`${config.baseUrl}/api/workflows/pause`, { headers: authHeaders() });
      if (!r.ok) return;
      const body = await r.json();
      const p = !!(body && body.paused === true);
      let seeded = tracker.seed(body && body.running);
      if (!tracker.last && body && body.last && typeof body.last === "object") {
        tracker.last = body.last; // the last run before BRAIN2 (or the event stream) started
        seeded = true;
      }
      if (p !== paused || seeded) {
        paused = p;
        emitStatus();
      }
    } catch (err) {
      console.error("[brain2] could not read the pause state:", err && err.message);
    }
  }

  /** Pauses or resumes background workflows (the backend publishes workflows.paused to every listener). */
  async function setPaused(value) {
    if (!config) return paused;
    const r = await fetch(`${config.baseUrl}/api/workflows/pause`, {
      method: "PUT",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ paused: !!value }),
    });
    if (!r.ok) throw new Error(`Could not ${value ? "pause" : "resume"} background workflows (HTTP ${r.status})`);
    const body = await r.json();
    const p = !!(body && body.paused === true);
    if (p !== paused) {
      paused = p;
      emitStatus();
    }
    return paused;
  }

  function notify(ev) {
    const n = nativeNotification(ev);
    if (!n) return;
    for (let i = 0; i < n.beep; i++) setTimeout(() => shell.beep(), i * 400);
    if (n.body && Notification && Notification.isSupported()) {
      const note = new Notification({ title: n.title, body: n.body, silent: n.beep > 0 });
      note.on("click", () => showWindow());
      note.show();
    }
  }

  function onEvent(ev) {
    if (ev.type === "settings.changed") {
      readSetting();
      return;
    }
    if (ev.type === "workflows.paused") {
      const p = ev.paused === true;
      if (p !== paused) {
        paused = p;
        emitStatus();
      }
      return;
    }
    if (tracker.update(ev)) {
      emitStatus();
      return;
    }
    if (ev.type !== "workflow.notify") return;
    if (onNotify) {
      onNotify(ev, { windows: alive().length, visible: visible().length });
      return;
    }
    // An open window handles notifications itself (sound, open the file); only a windowless app notifies here.
    if (visible().length === 0) notify(ev);
  }

  /** Starts after the backend is up: reads the setting and listens to the live events. */
  async function start(backendConfig) {
    config = backendConfig;
    await Promise.all([readSetting(), readPause()]);
    if (eventBridge) eventBridge.stop();
    // Every (re)connect re-reads the pause state and the runs going now: events missed meanwhile don't linger.
    eventBridge = createEventBridge({ baseUrl: config.baseUrl, token: config.token, onEvent, onOpen: readPause }).start();
  }

  function stop() {
    if (eventBridge) eventBridge.stop();
    eventBridge = null;
  }

  // The renderer mirrors the setting as soon as the user flips it (the event stream also re-reads it).
  ipcMain.on("brain2:background", (_e, value) => set(value === true));

  return {
    isOn: () => on,
    set,
    /** The tray tells whether its icon exists (closing hides to the tray only then). */
    setTrayProbe(fn) {
      trayShown = typeof fn === "function" ? fn : () => false;
    },
    track,
    showWindow,
    start,
    stop,
    windows: alive,
    keepAlive: () => keepAliveWhenAllClosed({ platform, background: on }),
    status: snapshot,
    isPaused: () => paused,
    setPaused,
    /** Tray: called with { running, last, label, background, paused } whenever it changes. Returns an unsubscribe. */
    onStatus(cb) {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
  };
}

module.exports = {
  closeAction,
  keepAliveWhenAllClosed,
  backgroundFromSettings,
  RunTracker,
  nativeNotification,
  eventsUrl,
  createEventBridge,
  setupBackground,
};
