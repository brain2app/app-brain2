// "Open a file" workflow notifications (the do.open_file DO node) in the Electron main process.
//
// A BRAIN2 window normally opens them itself (a vault file tab, or shell.openPath / openExternal through the
// bridge) and asks main to bring it to the front. When no window is open (macOS with every window closed, or
// background mode), main opens the file with the OS default app, the link in the browser, or creates a window
// showing the vault file for BRAIN2 targets.
const fs = require("node:fs");
const path = require("node:path");
const { BrowserWindow, app, ipcMain, shell } = require("electron");

const isWebUrl = (u) => typeof u === "string" && /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u.trim());

/** Shows (tray), restores (minimized) and focuses a window, taking focus from other apps. */
function focusWindow(win) {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (process.platform === "darwin") app.focus({ steal: true });
  else win.moveTop();
  return true;
}

/** How main opens an "open" event; returns what it did (for tests and logs), or null. */
function openInMain(ev, { createWindow, openPath = shell.openPath, openExternal = shell.openExternal, exists = fs.existsSync } = {}) {
  if (!ev || ev.type !== "workflow.notify" || ev.kind !== "open") return null;
  if (ev.target === "url") {
    if (!isWebUrl(ev.url)) return null;
    openExternal(ev.url.trim());
    return "external";
  }
  if (ev.open_in === "brain2" && typeof ev.vault_id === "string" && typeof ev.path === "string" && createWindow) {
    const win = createWindow({ vault: ev.vault_id, file: ev.path });
    if (win && typeof win.once === "function") win.once("ready-to-show", () => focusWindow(win));
    focusWindow(win);
    return "window";
  }
  const full = typeof ev.full_path === "string" ? ev.full_path : "";
  if (full && path.isAbsolute(full) && exists(full)) {
    openPath(full);
    return "os";
  }
  return null;
}

/** IPC for the renderer: bring the calling window to the front. */
function registerOpenIpc() {
  ipcMain.handle("brain2:focus-window", (e) => focusWindow(BrowserWindow.fromWebContents(e.sender)));
}

module.exports = { focusWindow, isWebUrl, openInMain, registerOpenIpc };
