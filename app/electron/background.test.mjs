// Unit tests for the main-process background mode (pure parts + the event bridge with a fake WebSocket).
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  closeAction, keepAliveWhenAllClosed, backgroundFromSettings, RunTracker, nativeNotification, eventsUrl,
  createEventBridge, setupBackground,
} = require("./background.cjs");

describe("closing windows", () => {
  it("OFF: every window really closes; macOS stays in the Dock, Windows/Linux quit", () => {
    for (const platform of ["darwin", "win32", "linux"]) {
      expect(closeAction({ platform, background: false, quitting: false, others: 0 })).toBe("close");
    }
    expect(keepAliveWhenAllClosed({ platform: "darwin", background: false })).toBe(true);
    expect(keepAliveWhenAllClosed({ platform: "win32", background: false })).toBe(false);
    expect(keepAliveWhenAllClosed({ platform: "linux", background: false })).toBe(false);
  });

  it("ON: the last window hides (menu bar / tray), or minimises on a Linux desktop without a tray", () => {
    expect(closeAction({ platform: "darwin", background: true, quitting: false, others: 0 })).toBe("hide");
    expect(closeAction({ platform: "darwin", background: true, quitting: false, others: 1 })).toBe("close");
    for (const platform of ["win32", "linux"]) {
      expect(closeAction({ platform, background: true, quitting: false, others: 0, tray: true })).toBe("hide");
      expect(closeAction({ platform, background: true, quitting: false, others: 1, tray: true })).toBe("close");
      expect(closeAction({ platform, background: true, quitting: false, others: 0, tray: false })).toBe("minimize");
      expect(closeAction({ platform, background: false, quitting: false, others: 0, tray: true })).toBe("close");
      expect(closeAction({ platform, background: true, quitting: true, others: 0, tray: true })).toBe("close");
    }
    expect(keepAliveWhenAllClosed({ platform: "win32", background: true })).toBe(true);
    expect(keepAliveWhenAllClosed({ platform: "linux", background: true })).toBe(true);
  });

  it("a real quit always closes", () => {
    expect(closeAction({ platform: "darwin", background: true, quitting: true, others: 0 })).toBe("close");
  });
});

describe("setting", () => {
  it("is ON only for a literal true", () => {
    expect(backgroundFromSettings({ backgroundWorkflows: true })).toBe(true);
    expect(backgroundFromSettings({ backgroundWorkflows: "true" })).toBe(false);
    expect(backgroundFromSettings({})).toBe(false);
    expect(backgroundFromSettings(null)).toBe(false);
  });
});

describe("RunTracker", () => {
  const run = (id, workflow_id, status, finished_at = null) => ({
    type: "workflow.run", workflow_id, run: { id, workflow_id, status, started_at: "2026-12-08T10:00:00Z", finished_at },
  });

  it("counts running workflows and remembers the last finished run", () => {
    const t = new RunTracker();
    expect(t.label()).toBe("No runs yet");
    expect(t.update({ type: "vault.changed" })).toBe(false);
    t.update(run("r1", "w1", "running"));
    t.update(run("r2", "w1", "running"));
    t.update(run("r3", "w2", "running"));
    expect(t.running()).toBe(2);
    expect(t.label()).toBe("2 workflows running");
    t.update(run("r1", "w1", "done", "2026-12-08T10:01:00Z"));
    t.update(run("r2", "w1", "done", "2026-12-08T10:01:00Z"));
    expect(t.label()).toBe("1 workflow running");
    t.update(run("r3", "w2", "error", "2026-12-08T10:05:00Z"));
    expect(t.running()).toBe(0);
    expect(t.label(() => "10:05")).toBe("Last run: failed at 10:05");
  });
});

describe("nativeNotification", () => {
  it("beeps (1-5) and shows the message", () => {
    expect(nativeNotification({ type: "workflow.notify", kind: "beep", repeat: 9, message: " Done " })).toEqual({
      title: "BRAIN2", body: "Done", beep: 5,
    });
    expect(nativeNotification({ type: "workflow.notify", kind: "beep" })).toEqual({ title: "BRAIN2", body: "", beep: 1 });
    expect(nativeNotification({ type: "workflow.notify", kind: "open", message: "Hi", workflow_name: "Daily" }).title).toBe("BRAIN2 · Daily");
  });

  it("ignores other events and empty notifications", () => {
    expect(nativeNotification({ type: "workflow.run" })).toBeNull();
    expect(nativeNotification({ type: "workflow.notify", kind: "open" })).toBeNull();
  });
});

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.closed = false;
    FakeSocket.all.push(this);
  }
  close() {
    this.closed = true;
    this.onclose?.();
  }
}

describe("event bridge", () => {
  it("connects with the token, delivers events and reconnects with backoff", () => {
    FakeSocket.all = [];
    const timers = [];
    const events = [];
    const bridge = createEventBridge({
      baseUrl: "http://127.0.0.1:8830/", token: "tok", onEvent: (e) => events.push(e), WebSocketImpl: FakeSocket,
      setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimer: () => {},
    }).start();
    expect(eventsUrl("http://127.0.0.1:8830", "tok")).toBe("ws://127.0.0.1:8830/api/events?token=tok");
    const [ws] = FakeSocket.all;
    expect(ws.url).toBe("ws://127.0.0.1:8830/api/events?token=tok");
    ws.onopen();
    expect(bridge.connected).toBe(true);
    ws.onmessage({ data: JSON.stringify({ type: "workflow.run", run: {} }) });
    ws.onmessage({ data: "not json" });
    expect(events).toEqual([{ type: "workflow.run", run: {} }]);
    // The backend went away: retry later, doubling.
    ws.onclose();
    expect(bridge.connected).toBe(false);
    expect(timers.at(-1).ms).toBe(500);
    timers.at(-1).fn();
    FakeSocket.all[1].onclose();
    expect(timers.at(-1).ms).toBe(1000);
    timers.at(-1).fn();
    bridge.stop();
    expect(FakeSocket.all[2].closed).toBe(true);
    const before = timers.length;
    FakeSocket.all[2].onclose?.();
    expect(timers.length).toBe(before); // stopped: no reconnect
  });
});

/** Minimal Electron stand-ins for the wiring. */
class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.visible = true;
    this.destroyed = false;
    this.throttling = true;
    this.sent = [];
    this.webContents = { setBackgroundThrottling: (v) => (this.throttling = v), send: (ch) => this.sent.push(ch) };
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isMinimized() { return !!this.minimized; }
  minimize() { this.minimized = true; }
  isFullScreen() { return false; }
  hide() { this.visible = false; }
  show() { this.visible = true; this.emit("show"); }
  restore() { this.minimized = false; }
  focus() {}
  /** What Electron does on a close request. */
  requestClose() {
    let prevented = false;
    this.emit("close", { preventDefault: () => (prevented = true) });
    if (!prevented) {
      this.destroyed = true;
      this.emit("closed");
    }
    return !prevented;
  }
}

function wire(platform) {
  const ipc = new EventEmitter();
  const app = { isQuitting: false };
  const created = [];
  let bg;
  const createWindow = () => {
    const w = new FakeWindow();
    created.push(w);
    return bg.track(w);
  };
  bg = setupBackground({ app, ipcMain: ipc, shell: { beep: vi.fn() }, Notification: null, createWindow, platform });
  return { bg, ipc, app, created, createWindow };
}

describe("setupBackground", () => {
  it("OFF: closing the last window closes it", () => {
    const { bg, createWindow } = wire("darwin");
    const w = createWindow();
    expect(w.requestClose()).toBe(true);
    expect(bg.windows()).toHaveLength(0);
    expect(bg.keepAlive()).toBe(true);
  });

  it("ON (macOS): the last window hides, a second launch shows it again and asks for a refresh", () => {
    const { bg, ipc, createWindow, created } = wire("darwin");
    ipc.emit("brain2:background", {}, true);
    expect(bg.isOn()).toBe(true);
    const w = createWindow();
    expect(w.throttling).toBe(false);
    expect(w.requestClose()).toBe(false);
    expect(w.visible).toBe(false);
    bg.showWindow();
    expect(created).toHaveLength(1);
    expect(w.visible).toBe(true);
    expect(w.sent).toContain("brain2:window-shown");
  });

  it("ON (Windows): extra windows close; with none left the app stays alive and a second launch creates one", () => {
    const { bg, ipc, createWindow, created } = wire("win32");
    bg.setTrayProbe(() => true);
    ipc.emit("brain2:background", {}, true);
    const w1 = createWindow();
    const w2 = createWindow();
    expect(w1.requestClose()).toBe(true); // not the last one
    w2.destroyed = true; // e.g. destroyed by the OS
    w2.emit("closed");
    expect(bg.windows()).toHaveLength(0);
    expect(bg.keepAlive()).toBe(true);
    bg.showWindow();
    expect(created).toHaveLength(3);
    expect(bg.windows()).toHaveLength(1);
  });

  it("ON (Windows) with the tray icon: closing hides to the tray, the tray shows it again", () => {
    const { bg, ipc, createWindow, created } = wire("win32");
    bg.setTrayProbe(() => true);
    ipc.emit("brain2:background", {}, true);
    const w = createWindow();
    expect(w.requestClose()).toBe(false);
    expect(w.visible).toBe(false);
    expect(bg.windows()).toHaveLength(1);
    bg.showWindow();
    expect(created).toHaveLength(1);
    expect(w.visible).toBe(true);
    expect(w.sent).toContain("brain2:window-shown");
  });

  it("ON (Linux) without a tray: closing minimises the window, which stays in the taskbar", () => {
    const { bg, ipc, createWindow } = wire("linux");
    bg.setTrayProbe(() => false);
    ipc.emit("brain2:background", {}, true);
    const w = createWindow();
    expect(w.requestClose()).toBe(false);
    expect(w.minimized).toBe(true);
    expect(w.visible).toBe(true);
    bg.showWindow();
    expect(w.minimized).toBe(false);
  });

  it("turning OFF on Windows/Linux brings a window hidden in the tray back", () => {
    const { bg, ipc, createWindow } = wire("linux");
    bg.setTrayProbe(() => true);
    ipc.emit("brain2:background", {}, true);
    const w = createWindow();
    w.requestClose();
    expect(w.visible).toBe(false);
    ipc.emit("brain2:background", {}, false);
    expect(w.visible).toBe(true);
    // OFF: closing really closes and the app quits on Windows/Linux.
    expect(w.requestClose()).toBe(true);
    expect(bg.keepAlive()).toBe(false);
  });

  it("a real quit closes hidden windows too", () => {
    const { app, ipc, createWindow } = wire("darwin");
    ipc.emit("brain2:background", {}, true);
    const w = createWindow();
    app.isQuitting = true;
    expect(w.requestClose()).toBe(true);
  });

  it("reports status changes for the tray", () => {
    const { bg, ipc } = wire("linux");
    const seen = [];
    bg.onStatus((s) => seen.push(s));
    ipc.emit("brain2:background", {}, true);
    expect(seen.at(-1)).toMatchObject({ background: true, running: 0, label: "No runs yet" });
    ipc.emit("brain2:background", {}, "yes"); // only a literal true turns it on
    expect(bg.isOn()).toBe(false);
  });
});

describe("setupBackground onNotify", () => {
  it("hands workflow.notify events to onNotify with the window counts (one event bridge for tray and notify)", async () => {
    const sockets = [];
    class FakeSocket {
      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
      close() {}
    }
    const prevWs = globalThis.WebSocket;
    const prevFetch = globalThis.fetch;
    globalThis.WebSocket = FakeSocket;
    globalThis.fetch = vi.fn(async () => ({ ok: false }));
    try {
      const onNotify = vi.fn();
      const ipc = new EventEmitter();
      let bg;
      const createWindow = () => bg.track(new FakeWindow());
      bg = setupBackground({ app: { isQuitting: false }, ipcMain: ipc, shell: { beep: vi.fn() }, Notification: null, createWindow, platform: "darwin", onNotify });
      await bg.start({ baseUrl: "http://127.0.0.1:8890", token: "t" });
      const ev = { type: "workflow.notify", kind: "beep", id: "n1" };
      sockets[0].onmessage({ data: JSON.stringify(ev) });
      expect(onNotify).toHaveBeenLastCalledWith(ev, { windows: 0, visible: 0 });
      ipc.emit("brain2:background", {}, true);
      const w = createWindow();
      sockets[0].onmessage({ data: JSON.stringify(ev) });
      expect(onNotify).toHaveBeenLastCalledWith(ev, { windows: 1, visible: 1 });
      w.requestClose(); // hidden to the menu bar
      sockets[0].onmessage({ data: JSON.stringify(ev) });
      expect(onNotify).toHaveBeenLastCalledWith(ev, { windows: 1, visible: 0 });
      bg.stop();
    } finally {
      globalThis.WebSocket = prevWs;
      globalThis.fetch = prevFetch;
    }
  });
});
