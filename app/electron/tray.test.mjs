// Unit tests for the macOS menu bar icon (W4-27): visibility follows the setting, the menu and its live status
// line, pause/resume through the backend, and the background controller's pause state.
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { trayWanted, trayIconPath, statusLine, trayTooltip, trayMenuItems, trayMenuTemplate, setupTray } = require("./tray.cjs");
const { RunTracker, setupBackground } = require("./background.cjs");

describe("menu bar icon: pure parts", () => {
  it("exists only on macOS while background mode is ON", () => {
    expect(trayWanted({ platform: "darwin", background: true })).toBe(true);
    expect(trayWanted({ platform: "darwin", background: false })).toBe(false);
    expect(trayWanted({ platform: "win32", background: true })).toBe(false); // W4-28
    expect(trayWanted({ platform: "linux", background: true })).toBe(false);
  });

  it("uses the generated template image (black + alpha, @1x and @2x)", () => {
    const build = resolve(import.meta.dirname, "..", "build");
    const file = trayIconPath(build);
    expect(file.endsWith("brain2-trayTemplate.png")).toBe(true); // "Template" = macOS tints it for light/dark
    expect(existsSync(file)).toBe(true);
    expect(existsSync(file.replace(".png", "@2x.png"))).toBe(true);
  });

  it("menu: open, monitor, status line, pause, quit", () => {
    const items = trayMenuItems({ label: "2 workflows running", running: 2, paused: false });
    expect(items.filter((i) => i.id).map((i) => i.id)).toEqual(["open", "monitor", "status", "pause", "quit"]);
    expect(items.find((i) => i.id === "open").label).toBe("Open BRAIN2");
    expect(items.find((i) => i.id === "quit").label).toBe("Quit BRAIN2");
    expect(items.find((i) => i.id === "status")).toMatchObject({ label: "2 workflows running", enabled: false });
    expect(items.find((i) => i.id === "pause")).toMatchObject({ type: "checkbox", checked: false });
    expect(trayMenuItems({ label: "No runs yet", paused: true }).find((i) => i.id === "pause").checked).toBe(true);
  });

  it("status line and tooltip say when paused", () => {
    expect(statusLine(null)).toBe("No runs yet");
    expect(statusLine({ label: "Last run: done at 14:05", paused: false })).toBe("Last run: done at 14:05");
    expect(statusLine({ label: "1 workflow running", running: 1, paused: true })).toBe("Paused · 1 workflow running");
    expect(trayTooltip({ label: "No runs yet" })).toBe("BRAIN2 · No runs yet");
  });

  it("template wires clicks and never registers the quit shortcut twice", () => {
    const calls = [];
    const tpl = trayMenuTemplate({ label: "x" }, { open: () => calls.push("open"), quit: () => calls.push("quit") });
    tpl.find((i) => i.label === "Open BRAIN2").click();
    const quit = tpl.find((i) => i.label === "Quit BRAIN2");
    quit.click();
    expect(calls).toEqual(["open", "quit"]);
    expect(quit.registerAccelerator).toBe(false);
    expect(tpl.find((i) => i.label === "x").click).toBeUndefined(); // the status line does nothing
    expect(tpl.every((i) => !("id" in i))).toBe(true);
  });
});

describe("RunTracker.seed", () => {
  it("starts from the runs going now and drops the ones that ended meanwhile", () => {
    const t = new RunTracker();
    expect(t.seed([{ run_id: "r1", workflow_id: "w1" }, { run_id: "r2", workflow_id: "w2" }])).toBe(true);
    expect(t.label()).toBe("2 workflows running");
    expect(t.seed([{ run_id: "r1", workflow_id: "w1" }, { run_id: "r2", workflow_id: "w2" }])).toBe(false);
    expect(t.seed([{ run_id: "r2", workflow_id: "w2" }])).toBe(true);
    expect(t.label()).toBe("1 workflow running");
    expect(t.seed(null)).toBe(false);
  });
});

// ---------------------------------------------------------------- wiring with Electron stand-ins

class FakeTray {
  static all = [];
  constructor(image) {
    this.image = image;
    this.destroyed = false;
    this.menu = null;
    this.tooltip = "";
    FakeTray.all.push(this);
  }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
  setContextMenu(m) { this.menu = m; }
  setToolTip(t) { this.tooltip = t; }
  setTitle(t) { this.title = t; }
}
const Menu = { buildFromTemplate: (t) => t };
const nativeImage = {
  createFromPath: (p) => ({ path: p, template: false, isEmpty: () => false, setTemplateImage(v) { this.template = v; } }),
  createEmpty: () => ({ isEmpty: () => true }),
};

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    FakeSocket.all.push(this);
  }
  close() { this.onclose?.(); }
  emit(ev) { this.onmessage({ data: JSON.stringify(ev) }); }
}

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

describe("setupTray", () => {
  let backend;
  beforeEach(() => {
    FakeTray.all = [];
    FakeSocket.all = [];
    backend = { background: false, paused: false, running: [], puts: [] };
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (url.endsWith("/api/settings")) return jsonResponse({ backgroundWorkflows: backend.background });
      if (url.endsWith("/api/workflows/pause") && init && init.method === "PUT") {
        expect(init.headers.Authorization).toBe("Bearer tok");
        const { paused } = JSON.parse(init.body);
        backend.puts.push(paused);
        backend.paused = paused;
        return jsonResponse({ paused, since: paused ? "2026-12-08T10:00:00+00:00" : null, running: [] });
      }
      if (url.endsWith("/api/workflows/pause")) return jsonResponse({ paused: backend.paused, since: null, running: backend.running, last: backend.last || null });
      return { ok: false, status: 404, json: async () => ({}) };
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  async function wire(platform = "darwin") {
    const ipc = new EventEmitter();
    const app = { isQuitting: false };
    const bg = setupBackground({ app, ipcMain: ipc, shell: { beep: vi.fn() }, Notification: null, createWindow: () => null, platform });
    await bg.start({ baseUrl: "http://127.0.0.1:8831", token: "tok" });
    const actions = { open: vi.fn(), monitor: vi.fn(), quit: vi.fn() };
    const tray = setupTray({ Tray: FakeTray, Menu, nativeImage, background: bg, resourcesDir: "/res", platform, actions });
    return { ipc, bg, tray, actions, ws: FakeSocket.all.at(-1) };
  }

  it("appears when the setting turns ON and is removed when OFF", async () => {
    const { ipc, tray } = await wire();
    expect(tray.tray()).toBeNull();
    ipc.emit("brain2:background", {}, true);
    const t = tray.tray();
    expect(t).not.toBeNull();
    expect(t.image.path).toBe(trayIconPath("/res"));
    expect(t.image.template).toBe(true);
    ipc.emit("brain2:background", {}, false);
    expect(tray.tray()).toBeNull();
    expect(t.destroyed).toBe(true);
    ipc.emit("brain2:background", {}, true);
    expect(FakeTray.all).toHaveLength(2); // a fresh icon, never two at once
    expect(FakeTray.all.filter((x) => !x.destroyed)).toHaveLength(1);
  });

  it("is ON at startup when the stored setting is ON, with the runs going now", async () => {
    backend.background = true;
    backend.running = [{ run_id: "r1", workflow_id: "w1" }];
    const { tray } = await wire();
    expect(tray.tray()).not.toBeNull();
    expect(tray.items().find((i) => i.id === "status").label).toBe("1 workflow running");
  });

  it("shows the last run from before startup", async () => {
    backend.background = true;
    backend.last = { id: "r0", workflow_id: "w1", status: "error", started_at: "2026-12-08T09:00:00Z", finished_at: "2026-12-08T09:01:00Z" };
    const { tray } = await wire();
    expect(tray.items().find((i) => i.id === "status").label).toMatch(/^Last run: failed at /);
  });

  it("never on Windows/Linux (their tray is W4-28)", async () => {
    backend.background = true;
    const { tray } = await wire("win32");
    expect(tray.tray()).toBeNull();
  });

  it("status line updates live from the event stream", async () => {
    backend.background = true;
    const { tray, ws } = await wire();
    const status = () => tray.tray().menu.find((i) => i.enabled === false).label;
    expect(status()).toBe("No runs yet");
    ws.emit({ type: "workflow.run", workflow_id: "w1", run: { id: "r1", workflow_id: "w1", status: "running", started_at: "2026-12-08T10:00:00Z" } });
    expect(status()).toBe("1 workflow running");
    expect(tray.tray().tooltip).toBe("BRAIN2 · 1 workflow running");
    ws.emit({ type: "workflow.run", workflow_id: "w1", run: { id: "r1", workflow_id: "w1", status: "done", started_at: "2026-12-08T10:00:00Z", finished_at: "2026-12-08T10:01:00Z" } });
    expect(status()).toMatch(/^Last run: done at /);
    ws.emit({ type: "workflows.paused", paused: true });
    expect(status()).toMatch(/^Paused · Last run: done/);
    expect(tray.items().find((i) => i.id === "pause").checked).toBe(true);
  });

  it("menu items: open, monitor, pause/resume through the backend, quit", async () => {
    backend.background = true;
    const { tray, actions, bg } = await wire();
    tray.click("open");
    tray.click("monitor");
    tray.click("quit");
    expect(actions.open).toHaveBeenCalledOnce();
    expect(actions.monitor).toHaveBeenCalledOnce();
    expect(actions.quit).toHaveBeenCalledOnce();
    tray.click("pause");
    await vi.waitFor(() => expect(bg.isPaused()).toBe(true));
    expect(backend.puts).toEqual([true]);
    expect(tray.tray().menu.find((i) => i.label === "Pause background workflows").checked).toBe(true);
    tray.click("pause");
    await vi.waitFor(() => expect(bg.isPaused()).toBe(false));
    expect(backend.puts).toEqual([true, false]);
    expect(() => tray.click("nope")).toThrow();
  });

  it("destroy removes the icon and stops following the setting", async () => {
    backend.background = true;
    const { tray, ipc } = await wire();
    const t = tray.tray();
    tray.destroy();
    expect(t.destroyed).toBe(true);
    ipc.emit("brain2:background", {}, false);
    ipc.emit("brain2:background", {}, true);
    expect(FakeTray.all).toHaveLength(1);
  });
});
