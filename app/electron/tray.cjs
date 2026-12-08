// Menu bar icon (macOS) for background mode (Settings → Workflow → "Run workflows in the background").
//
// Shown only while the setting is ON, removed when it is turned OFF. The icon is a monochrome template image
// (build/tray/brain2-trayTemplate.png + @2x, generated from res/brain2-tray-template.svg by
// scripts/make-tray-icons.cjs), so macOS paints it right in light and dark menu bars.
// Menu: Open BRAIN2, Monitor, a live status line, Pause background workflows, Quit BRAIN2.
"use strict";

const path = require("node:path");

/** Platforms with a tray in this module (Windows / Linux get theirs in W4-28). */
const TRAY_PLATFORMS = new Set(["darwin"]);

// ---------------------------------------------------------------- pure parts (unit tested)

/** Whether the menu bar icon should exist. */
function trayWanted({ platform, background }) {
  return !!background && TRAY_PLATFORMS.has(platform);
}

/** The template image of a resources folder (Electron picks the @2x file on Retina screens by itself). */
function trayIconPath(resourcesDir) {
  return path.join(resourcesDir, "tray", "brain2-trayTemplate.png");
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
function trayMenuItems(status) {
  const paused = !!(status && status.paused);
  return [
    { id: "open", label: "Open BRAIN2" },
    { id: "monitor", label: "Monitor" },
    { type: "separator" },
    { id: "status", label: statusLine(status), enabled: false },
    { id: "pause", label: "Pause background workflows", type: "checkbox", checked: paused },
    { type: "separator" },
    { id: "quit", label: "Quit BRAIN2", accelerator: "CmdOrCtrl+Q" },
  ];
}

/** Electron menu template: the items with their click handlers (``actions[id]``). */
function trayMenuTemplate(status, actions) {
  return trayMenuItems(status).map((item) => {
    const { id, ...rest } = item;
    if (!id || !actions[id]) return rest;
    // The menu shows the shortcut; the app menu (role quit) owns it.
    return { ...rest, ...(rest.accelerator ? { registerAccelerator: false } : {}), click: () => actions[id]() };
  });
}

// ---------------------------------------------------------------- Electron wiring

/**
 * Wires the menu bar icon to the background controller. ``deps``: { Tray, Menu, nativeImage, background,
 * resourcesDir, platform, actions: { open, monitor, quit } }. Returns { tray(), items(), click(id), sync(), destroy() }.
 */
function setupTray(deps) {
  const { Tray, Menu, nativeImage, background, actions } = deps;
  const platform = deps.platform || process.platform;
  const iconFile = trayIconPath(deps.resourcesDir);
  let tray = null;
  let image = null;

  function icon() {
    if (image) return image;
    image = nativeImage.createFromPath(iconFile);
    if (image.isEmpty()) {
      console.error(`[brain2] menu bar icon missing: ${iconFile}`);
      image = nativeImage.createEmpty();
    }
    // The "Template" suffix already marks it; be explicit (black + alpha, macOS tints it for the menu bar).
    if (typeof image.setTemplateImage === "function") image.setTemplateImage(true);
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
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(status, handlers)));
    tray.setToolTip(trayTooltip(status));
  }

  /** Creates or removes the icon to match the setting, then refreshes the menu. */
  function sync() {
    const want = trayWanted({ platform, background: background.isOn() });
    if (want && (!tray || tray.isDestroyed())) {
      tray = new Tray(icon());
      // An empty image (icons not generated) would leave an invisible item: show the name instead.
      if (image && image.isEmpty() && typeof tray.setTitle === "function") tray.setTitle("BRAIN2");
    } else if (!want && tray) {
      if (!tray.isDestroyed()) tray.destroy();
      tray = null;
      return;
    }
    refresh();
  }

  const unsubscribe = background.onStatus(() => sync());
  sync();

  return {
    tray: () => (tray && !tray.isDestroyed() ? tray : null),
    items: () => trayMenuItems(background.status()),
    /** Runs a menu item as if clicked (e2e hook). */
    click(id) {
      if (!handlers[id]) throw new Error(`No tray item ${id}`);
      handlers[id]();
    },
    sync,
    destroy() {
      unsubscribe();
      if (tray && !tray.isDestroyed()) tray.destroy();
      tray = null;
    },
  };
}

module.exports = { TRAY_PLATFORMS, trayWanted, trayIconPath, statusLine, trayTooltip, trayMenuItems, trayMenuTemplate, setupTray };
