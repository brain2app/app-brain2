// Menu bar (macOS) / system tray (Windows, Linux) icon for background mode
// (Settings → Workflow → "Run workflows in the background").
//
// Shown only while the setting is ON, removed when it is turned OFF. Icons live in build/tray (generated from
// res/ by scripts/make-tray-icons.cjs):
//   - macOS: brain2-trayTemplate.png + @2x, a monochrome template image macOS paints for light and dark menu bars;
//   - Windows: brain2-tray.ico (16-48 px) in the notification area;
//   - Linux: brain2-tray.png + @2x (StatusNotifierItem / AppIndicator, or the XEmbed tray of X11 desktops).
// Menu: Open BRAIN2, Monitor, a live status line, Pause background workflows, Quit BRAIN2. On Windows and Linux a
// left click on the icon opens the window (AppIndicator desktops only have the menu).
//
// Linux desktops without a tray (stock GNOME without the AppIndicator extension) get no icon: closing the window
// then minimises it instead of hiding it (see background.cjs closeAction), so it can always be found again.
"use strict";

const path = require("node:path");

/** Platforms with a tray icon. */
const TRAY_PLATFORMS = new Set(["darwin", "win32", "linux"]);

// ---------------------------------------------------------------- pure parts (unit tested)

/** Whether the icon should exist. ``supported`` is false on a Linux desktop without a tray. */
function trayWanted({ platform, background, supported = true }) {
  return !!background && !!supported && TRAY_PLATFORMS.has(platform);
}

/**
 * The icon file of a platform in a resources folder. Electron picks the @2x file on HiDPI screens by itself;
 * the .ico carries every size Windows asks for.
 */
function trayIconPath(resourcesDir, platform = "darwin") {
  const name = platform === "win32" ? "brain2-tray.ico" : platform === "linux" ? "brain2-tray.png" : "brain2-trayTemplate.png";
  return path.join(resourcesDir, "tray", name);
}

/** Desktops whose X11 tray (XEmbed) shows Electron's fallback icon when no StatusNotifier watcher runs. */
const XEMBED_DESKTOPS = ["xfce", "mate", "lxde", "lxqt", "cinnamon", "x-cinnamon", "budgie", "kde", "unity", "pantheon", "deepin", "i3", "openbox", "fluxbox", "icewm"];

/**
 * Whether a Linux desktop shows tray icons. ``watcher``: true / false when the session bus was asked whether
 * org.kde.StatusNotifierWatcher (KDE, GNOME + AppIndicator extension, Ubuntu…) is running, null when it could not
 * be asked. ``env``: XDG_CURRENT_DESKTOP, WAYLAND_DISPLAY, DISPLAY and the BRAIN2_TRAY override (1/on, 0/off).
 * Returns { available, reason }.
 */
function linuxTrayDecision({ watcher, env = {} }) {
  const force = String(env.BRAIN2_TRAY || "").trim().toLowerCase();
  if (["1", "on", "true", "yes"].includes(force)) return { available: true, reason: "BRAIN2_TRAY" };
  if (["0", "off", "false", "no"].includes(force)) return { available: false, reason: "BRAIN2_TRAY" };
  if (watcher === true) return { available: true, reason: "StatusNotifierWatcher" };
  const desktops = String(env.XDG_CURRENT_DESKTOP || "").toLowerCase().split(":").filter(Boolean);
  // Electron's fallback is an XEmbed icon: only an X11 tray shows it (Wayland-only sessions have none).
  const x11 = !!env.DISPLAY;
  if (x11 && desktops.some((d) => XEMBED_DESKTOPS.includes(d))) return { available: true, reason: "XEmbed" };
  if (watcher === false) return { available: false, reason: "no StatusNotifierWatcher" };
  // The bus could not be asked: only stock GNOME is known to hide tray icons (Ubuntu's GNOME has AppIndicator).
  const gnome = desktops.includes("gnome") && !desktops.includes("ubuntu") && !desktops.includes("unity");
  return gnome ? { available: false, reason: "GNOME without AppIndicator" } : { available: true, reason: "assumed" };
}

/** Reads the answer of `gdbus call … NameHasOwner` ("(true,)") or `dbus-send --print-reply` ("boolean true"). */
function parseNameHasOwner(stdout) {
  const text = String(stdout || "");
  if (/\btrue\b/.test(text)) return true;
  if (/\bfalse\b/.test(text)) return false;
  return null;
}

const DBUS_QUERIES = [
  ["gdbus", ["call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus",
    "--method", "org.freedesktop.DBus.NameHasOwner", "org.kde.StatusNotifierWatcher"]],
  ["dbus-send", ["--session", "--dest=org.freedesktop.DBus", "--type=method_call", "--print-reply",
    "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", "string:org.kde.StatusNotifierWatcher"]],
];

/**
 * Detects whether this Linux session shows tray icons (see linuxTrayDecision). ``execFile`` is
 * child_process.execFile (injected by tests); each query gives up after 1.5 s.
 */
async function detectLinuxTray({ env = process.env, execFile = require("node:child_process").execFile } = {}) {
  let watcher = null;
  for (const [cmd, args] of DBUS_QUERIES) {
    if (env.BRAIN2_TRAY) break; // forced: no need to ask
    watcher = await new Promise((resolve) => {
      try {
        execFile(cmd, args, { timeout: 1500, env }, (err, stdout) => resolve(err ? null : parseNameHasOwner(stdout)));
      } catch {
        resolve(null);
      }
    });
    if (watcher !== null) break;
  }
  return linuxTrayDecision({ watcher, env });
}

/** The status line: "2 workflows running", "Last run: done at 14:05", "No runs yet"; prefixed when paused. */
function statusLine(status) {
  const label = (status && status.label) || "No runs yet";
  return status && status.paused ? `Paused · ${label}` : label;
}

/** Hover text of the icon. */
function trayTooltip(status) {
  return `BRAIN2 · ${statusLine(status)}`;
}

/**
 * The menu as plain items: { id, label, type?, enabled?, checked?, accelerator? }. ``main`` turns the ids into
 * click handlers (``trayMenuTemplate``); tests and the e2e hook read the same list.
 */
function trayMenuItems(status, platform = "darwin") {
  const paused = !!(status && status.paused);
  // Only the macOS menu shows the shortcut (its app menu owns ⌘Q); tray menus elsewhere carry none.
  const quitShortcut = platform === "darwin" ? { accelerator: "CmdOrCtrl+Q" } : {};
  return [
    { id: "open", label: "Open BRAIN2" },
    { id: "monitor", label: "Monitor" },
    { type: "separator" },
    { id: "status", label: statusLine(status), enabled: false },
    { id: "pause", label: "Pause background workflows", type: "checkbox", checked: paused },
    { type: "separator" },
    { id: "quit", label: "Quit BRAIN2", ...quitShortcut },
  ];
}

/** Electron menu template: the items with their click handlers (``actions[id]``). */
function trayMenuTemplate(status, actions, platform = "darwin") {
  return trayMenuItems(status, platform).map((item) => {
    const { id, ...rest } = item;
    if (!id || !actions[id]) return rest;
    // The menu shows the shortcut; the app menu (role quit) owns it.
    return { ...rest, ...(rest.accelerator ? { registerAccelerator: false } : {}), click: () => actions[id]() };
  });
}

// ---------------------------------------------------------------- Electron wiring

/**
 * Wires the tray icon to the background controller. ``deps``: { Tray, Menu, nativeImage, background,
 * resourcesDir, platform, supported (false: a Linux desktop without a tray), actions: { open, monitor, quit } }.
 * Returns { tray(), items(), click(id), sync(), destroy(), supported }.
 */
function setupTray(deps) {
  const { Tray, Menu, nativeImage, background, actions } = deps;
  const platform = deps.platform || process.platform;
  const supported = deps.supported !== false;
  const iconFile = trayIconPath(deps.resourcesDir, platform);
  let tray = null;
  let image = null;

  function icon() {
    if (image) return image;
    image = nativeImage.createFromPath(iconFile);
    if (image.isEmpty()) {
      console.error(`[brain2] tray icon missing: ${iconFile}`);
      image = nativeImage.createEmpty();
    }
    // The "Template" suffix already marks it; be explicit (black + alpha, macOS tints it for the menu bar).
    if (platform === "darwin" && typeof image.setTemplateImage === "function") image.setTemplateImage(true);
    return image;
  }

  const handlers = {
    open: () => actions.open(),
    monitor: () => actions.monitor(),
    pause: () => {
      Promise.resolve(background.setPaused(!background.isPaused())).catch((err) => {
        console.error("[brain2] pause failed:", err && err.message);
        refresh(); // put the checkmark back where the backend says it is
      });
    },
    quit: () => actions.quit(),
  };

  function refresh() {
    if (!tray || tray.isDestroyed()) return;
    const status = background.status();
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(status, handlers, platform)));
    tray.setToolTip(trayTooltip(status));
  }

  /** Creates or removes the icon to match the setting, then refreshes the menu. */
  function sync() {
    const want = trayWanted({ platform, background: background.isOn(), supported });
    if (want && (!tray || tray.isDestroyed())) {
      tray = new Tray(icon());
      // An empty image (icons not generated) would leave an invisible item: show the name instead.
      if (image && image.isEmpty() && typeof tray.setTitle === "function") tray.setTitle("BRAIN2");
      // Windows / Linux: a left click opens the window, the right click shows the menu (macOS: the menu only).
      if (platform !== "darwin" && typeof tray.on === "function") tray.on("click", () => actions.open());
    } else if (!want && tray) {
      if (!tray.isDestroyed()) tray.destroy();
      tray = null;
      return;
    }
    refresh();
  }

  const unsubscribe = background.onStatus(() => sync());
  // Closing the window hides it to the tray only while the icon exists (see background.cjs closeAction).
  if (typeof background.setTrayProbe === "function") background.setTrayProbe(() => !!tray && !tray.isDestroyed());
  sync();

  return {
    tray: () => (tray && !tray.isDestroyed() ? tray : null),
    items: () => trayMenuItems(background.status(), platform),
    /** False on a Linux desktop without a tray: closing the window minimises it instead. */
    supported,
    /** Runs a menu item as if clicked (e2e hook). */
    click(id) {
      if (!handlers[id]) throw new Error(`No tray item ${id}`);
      handlers[id]();
    },
    sync,
    destroy() {
      unsubscribe();
      if (typeof background.setTrayProbe === "function") background.setTrayProbe(null);
      if (tray && !tray.isDestroyed()) tray.destroy();
      tray = null;
    },
  };
}

module.exports = {
  TRAY_PLATFORMS,
  trayWanted,
  trayIconPath,
  linuxTrayDecision,
  parseNameHasOwner,
  detectLinuxTray,
  statusLine,
  trayTooltip,
  trayMenuItems,
  trayMenuTemplate,
  setupTray,
};
