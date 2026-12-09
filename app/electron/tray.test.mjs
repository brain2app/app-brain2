// Unit tests for the macOS menu bar icon (W4-27): visibility follows the setting, the menu and its live status
// line, pause/resume through the backend, and the background controller's pause state.
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  trayWanted, trayIconPath, statusLine, trayTooltip, trayMenuItems, trayMenuTemplate, setupTray, linuxTrayDecision,
  parseNameHasOwner, detectLinuxTray,
} = require("./tray.cjs");
const { buildIco, readIco } = require("../../scripts/ico.cjs");
const { RunTracker, setupBackground } = require("./background.cjs");

describe("menu bar icon: pure parts", () => {
  it("exists on macOS, Windows and Linux while background mode is ON (not on a Linux desktop without a tray)", () => {
    for (const platform of ["darwin", "win32", "linux"]) {
      expect(trayWanted({ platform, background: true })).toBe(true);
      expect(trayWanted({ platform, background: false })).toBe(false);
    }
    expect(trayWanted({ platform: "linux", background: true, supported: false })).toBe(false);
    expect(trayWanted({ platform: "freebsd", background: true })).toBe(false);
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

  it("Windows / Linux: same menu, without the macOS ⌘Q shortcut", () => {
    for (const platform of ["win32", "linux"]) {
      const items = trayMenuItems({ label: "No runs yet" }, platform);
      expect(items.filter((i) => i.id).map((i) => i.id)).toEqual(["open", "monitor", "status", "pause", "quit"]);
      expect(items.find((i) => i.id === "quit").accelerator).toBeUndefined();
    }
    expect(trayMenuItems({ label: "x" }, "darwin").find((i) => i.id === "quit").accelerator).toBe("CmdOrCtrl+Q");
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

describe("tray icons per platform", () => {
  const build = resolve(import.meta.dirname, "..", "build");

  it("Windows uses a multi-size .ico (16-48 px at every display scaling)", () => {
    const file = trayIconPath(build, "win32");
    expect(file.endsWith("brain2-tray.ico")).toBe(true);
    const sizes = readIco(readFileSync(file)).map((e) => e.size);
    for (const s of [16, 20, 24, 32, 40, 48]) expect(sizes).toContain(s);
  });

  it("Linux uses a color PNG with a @2x companion", () => {
    const file = trayIconPath(build, "linux");
    expect(file.endsWith("brain2-tray.png")).toBe(true);
    const png = readFileSync(file);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(32); // width
    expect(existsSync(file.replace(".png", "@2x.png"))).toBe(true);
  });

  it("buildIco / readIco round-trip", () => {
    const a = Buffer.from("aaaa");
    const b = Buffer.from("bbbbbbbb");
    const ico = buildIco([{ size: 16, png: a }, { size: 256, png: b }]);
    const dir = readIco(ico);
    expect(dir).toEqual([
      { size: 16, bytes: 4, offset: 6 + 32 },
      { size: 256, bytes: 8, offset: 6 + 32 + 4 },
    ]);
    expect(ico.subarray(dir[1].offset).toString()).toBe("bbbbbbbb");
    expect(() => buildIco([{ size: 300, png: a }])).toThrow();
  });
});

describe("Linux tray detection", () => {
  it("parses gdbus and dbus-send answers", () => {
    expect(parseNameHasOwner("(true,)\n")).toBe(true);
    expect(parseNameHasOwner("(false,)")).toBe(false);
    expect(parseNameHasOwner("method return time=1 sender=org.freedesktop.DBus\n   boolean true\n")).toBe(true);
    expect(parseNameHasOwner("   boolean false")).toBe(false);
    expect(parseNameHasOwner("")).toBe(null);
  });

  it("a StatusNotifierWatcher (KDE, GNOME + AppIndicator) means a tray", () => {
    expect(linuxTrayDecision({ watcher: true, env: { XDG_CURRENT_DESKTOP: "GNOME" } }).available).toBe(true);
    expect(linuxTrayDecision({ watcher: true, env: { XDG_CURRENT_DESKTOP: "KDE", WAYLAND_DISPLAY: "wayland-0" } }).available).toBe(true);
  });

  it("stock GNOME without the watcher has none: fall back to minimising", () => {
    expect(linuxTrayDecision({ watcher: false, env: { XDG_CURRENT_DESKTOP: "GNOME", DISPLAY: ":0" } })).toEqual({ available: false, reason: "no StatusNotifierWatcher" });
    expect(linuxTrayDecision({ watcher: null, env: { XDG_CURRENT_DESKTOP: "GNOME" } }).available).toBe(false);
    expect(linuxTrayDecision({ watcher: null, env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" } }).available).toBe(true);
  });

  it("X11 desktops with an XEmbed tray show the fallback icon", () => {
    expect(linuxTrayDecision({ watcher: false, env: { XDG_CURRENT_DESKTOP: "XFCE", DISPLAY: ":0" } }).available).toBe(true);
    expect(linuxTrayDecision({ watcher: false, env: { XDG_CURRENT_DESKTOP: "X-Cinnamon", DISPLAY: ":0" } }).available).toBe(true);
    expect(linuxTrayDecision({ watcher: false, env: { XDG_CURRENT_DESKTOP: "XFCE" } }).available).toBe(false); // no X11
  });

  it("BRAIN2_TRAY forces it either way", () => {
    expect(linuxTrayDecision({ watcher: false, env: { BRAIN2_TRAY: "1" } }).available).toBe(true);
    expect(linuxTrayDecision({ watcher: true, env: { BRAIN2_TRAY: "off" } }).available).toBe(false);
  });

  it("asks the session bus with gdbus, then dbus-send", async () => {
    const calls = [];
    const execFile = (cmd, args, opts, cb) => {
      calls.push(cmd);
      if (cmd === "gdbus") cb(new Error("ENOENT"));
      else cb(null, "   boolean true\n");
    };
    expect(await detectLinuxTray({ env: { XDG_CURRENT_DESKTOP: "GNOME" }, execFile })).toEqual({ available: true, reason: "StatusNotifierWatcher" });
    expect(calls).toEqual(["gdbus", "dbus-send"]);
  });

  it("no bus tools: decides from the desktop; a forced value skips the bus", async () => {
    const failing = (_c, _a, _o, cb) => cb(new Error("ENOENT"));
    expect((await detectLinuxTray({ env: { XDG_CURRENT_DESKTOP: "GNOME" }, execFile: failing })).available).toBe(false);
    expect((await detectLinuxTray({ env: { XDG_CURRENT_DESKTOP: "KDE" }, execFile: failing })).available).toBe(true);
    const never = vi.fn();
    expect((await detectLinuxTray({ env: { BRAIN2_TRAY: "0" }, execFile: never })).available).toBe(false);
    expect(never).not.toHaveBeenCalled();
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
  on(event, cb) { (this.handlers ||= {})[event] = cb; }
  emit(event) { this.handlers?.[event]?.(); }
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

  async function wire(platform = "darwin", supported = true) {
    const ipc = new EventEmitter();
    const app = { isQuitting: false };
    const bg = setupBackground({ app, ipcMain: ipc, shell: { beep: vi.fn() }, Notification: null, createWindow: () => null, platform });
    await bg.start({ baseUrl: "http://127.0.0.1:8831", token: "tok" });
    const actions = { open: vi.fn(), monitor: vi.fn(), quit: vi.fn() };
    const tray = setupTray({ Tray: FakeTray, Menu, nativeImage, background: bg, resourcesDir: "/res", platform, supported, actions });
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

  it("Windows: a color .ico in the notification area; left click opens the window", async () => {
    backend.background = true;
    const { tray, actions } = await wire("win32");
    const t = tray.tray();
    expect(t).not.toBeNull();
    expect(t.image.path).toBe(trayIconPath("/res", "win32"));
    expect(t.image.template).toBe(false);
    t.emit("click");
    expect(actions.open).toHaveBeenCalledOnce();
    expect(t.menu.map((i) => i.label).filter(Boolean)).toContain("Quit BRAIN2");
  });

  it("macOS: a click only opens the menu (no click handler)", async () => {
    backend.background = true;
    const { tray } = await wire("darwin");
    expect(tray.tray().handlers?.click).toBeUndefined();
  });

  it("Linux: a PNG icon; none on a desktop without a tray", async () => {
    backend.background = true;
    const { tray } = await wire("linux");
    expect(tray.tray().image.path).toBe(trayIconPath("/res", "linux"));
    expect(tray.supported).toBe(true);
    tray.destroy();
    const fallback = (await wire("linux", false)).tray;
    expect(fallback.tray()).toBeNull();
    expect(fallback.supported).toBe(false);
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
