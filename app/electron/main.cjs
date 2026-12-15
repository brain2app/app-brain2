// BRAIN2 Electron main process.
// Starts the Python backend (local mode), creates windows and the native menu.
const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, session, shell } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { createNotifyHandler, registerNotifyIpc } = require("./notify.cjs");
const { setupBackground } = require("./background.cjs");
const { createIdleSync } = require("./idleSync.cjs");
const { detectLinuxTray, setupTray } = require("./tray.cjs");
const { stopProcess } = require("./backendProcess.cjs");
const { optionsSubmenu } = require("./optionsMenu.cjs");

// Chromium keeps its own "BRAIN2 Safe Storage" entry in the system keychain; macOS asks for it again after
// every update of an app without a paid signing identity. BRAIN2 stores nothing in Chromium's encrypted
// storage (secrets live in the backend's keychain item), so it doesn't need that entry at all.
if (process.platform === "darwin") app.commandLine.appendSwitch("use-mock-keychain");
if (process.platform === "linux") app.commandLine.appendSwitch("password-store", "basic");

const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const REPO_ROOT = path.resolve(__dirname, "..", "..");
// Installed builds carry the frozen backend and the icon in the app's resources folder.
const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(__dirname, "..", "build");
const ICON_PNG = path.join(RESOURCES, "icon.png");

let backend = null;
let backendConfig = null; // { baseUrl, token }
// Whether this desktop shows tray icons (Linux: detected at startup; false = closing minimises in background mode).
let trayAvailable = true;

// ---------------------------------------------------------------- backend
/** The self-contained backend shipped inside installed builds (PyInstaller, see backend/packaging). */
function bundledBackend() {
  const exe = path.join(RESOURCES, "backend", isWin ? "brain2-server.exe" : "brain2-server");
  return app.isPackaged && fs.existsSync(exe) ? exe : null;
}

function findPython() {
  if (process.env.BRAIN2_PYTHON) return process.env.BRAIN2_PYTHON;
  const venv = path.join(REPO_ROOT, "backend", ".venv", isWin ? "Scripts/python.exe" : "bin/python");
  if (fs.existsSync(venv)) return venv;
  return isWin ? "python" : "python3";
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = app.isPackaged ? 60000 : 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    if (backend && backend.exitCode !== null) throw new Error("Backend exited during startup");
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw lastErr || new Error("Backend did not start in time");
}

/** Installed builds write the backend's output to <logs>/backend.log (one run per file) so a failure leaves
 * a trace; dev runs keep it in the terminal. macOS: ~/Library/Logs/BRAIN2/backend.log. */
let backendLogFd = null;
function backendLog() {
  if (!app.isPackaged) return "inherit";
  if (backendLogFd === null) {
    try {
      const dir = app.getPath("logs");
      fs.mkdirSync(dir, { recursive: true });
      backendLogFd = fs.openSync(path.join(dir, "backend.log"), "w");
    } catch {
      backendLogFd = "ignore";
    }
  }
  return backendLogFd;
}

async function startBackend() {
  if (process.env.BRAIN2_API_URL) {
    // Connect to an already running backend (e.g. server mode).
    backendConfig = { baseUrl: process.env.BRAIN2_API_URL.replace(/\/$/, ""), token: process.env.BRAIN2_TOKEN || "" };
    return;
  }
  const port = await freePort();
  const token = crypto.randomBytes(24).toString("base64url");
  const args = ["serve", "--port", String(port), "--token", token, "--exit-with-parent"];
  const bundled = bundledBackend();
  const [cmd, argv, cwd] = bundled
    ? [bundled, args, path.dirname(bundled)]
    : [findPython(), ["-m", "brain2", ...args], path.join(REPO_ROOT, "backend")];
  backend = spawn(cmd, argv, {
    cwd,
    windowsHide: true,
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
    stdio: ["ignore", backendLog(), backendLog()],
  });
  backend.on("exit", (code) => {
    if (code && !app.isQuitting) console.error(`[brain2] backend exited with code ${code}`);
  });
  backendConfig = { baseUrl: `http://127.0.0.1:${port}`, token };
  await waitForHealth(backendConfig.baseUrl);
}

let backendStopped = false;
function stopBackend() {
  // Quit (tray, menu, signal) ends the backend and, on Windows, its whole process tree: no orphan python left.
  if (!backend || backendStopped) return;
  backendStopped = true;
  stopProcess(backend);
}

// ---------------------------------------------------------------- windows
function createWindow(query = {}) {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: "BRAIN2",
    // See-through window: the app paints itself opaque, except the terminal (its opacity setting).
    // Windows only supports transparency on frameless windows, so it gets a blurred acrylic backdrop.
    backgroundColor: "#00000000",
    ...(isWin ? { backgroundMaterial: "acrylic" } : { transparent: true }),
    ...(!isMac && fs.existsSync(ICON_PNG) ? { icon: ICON_PNG } : {}),
    titleBarStyle: isMac ? "hiddenInset" : "default",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true, // built-in PDF viewer
      spellcheck: true,
    },
  });

  const search = new URLSearchParams(query).toString();
  if (DEV_URL) {
    win.loadURL(`${DEV_URL}${search ? `?${search}` : ""}`);
  } else {
    win.loadFile(path.join(__dirname, "..", "dist", "index.html"), { search });
  }

  // External links open in the user's browser; never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const current = win.webContents.getURL();
    if (url.split("?")[0] !== current.split("?")[0]) {
      event.preventDefault();
      if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
    }
  });
  return background.track(win);
}

// Settings → Workflow → "Run workflows in the background": close-to-background and the main-process event bridge.
// Its event bridge also plays workflow notifications (Beep a sound, Open a file) when no window can: right away
// with no window, after a short grace when only hidden windows (menu bar / tray) exist and none claimed the event.
const background = setupBackground({
  app,
  BrowserWindow,
  Notification,
  shell,
  ipcMain,
  createWindow,
  onNotify: createNotifyHandler({ createWindow }),
});

/** Shows the window and sends it a menu action once its page is ready (a fresh window loads first). */
function showAndSend(action, payload) {
  const win = background.showWindow();
  if (!win || win.isDestroyed()) return;
  const send = () => !win.isDestroyed() && win.webContents.send("brain2:menu", action, payload);
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => setTimeout(send, 300));
  else send();
}

// Background mode's menu bar (macOS) / system tray (Windows, Linux) icon, created and removed with the setting.
let tray = null;
async function startTray() {
  if (process.platform === "linux") {
    const found = await detectLinuxTray();
    trayAvailable = found.available;
    if (!found.available) console.log(`[brain2] no system tray (${found.reason}): background mode minimises the window instead`);
  }
  tray = setupTray({
    Tray,
    Menu,
    nativeImage,
    background,
    resourcesDir: RESOURCES,
    supported: trayAvailable,
    actions: {
      open: () => background.showWindow(),
      monitor: () => showAndSend("workflows-monitor"),
      quit: () => app.quit(),
    },
  });
  // e2e hook: drive the menu bar icon without clicking the real menu bar.
  if (process.env.BRAIN2_E2E) {
    global.__brain2E2E = {
      tray: () => ({ exists: !!tray.tray(), supported: tray.supported, items: tray.items(), status: background.status() }),
      backendPid: () => (backend ? backend.pid : null),
      clickTray: (id) => tray.click(id),
      background,
    };
  }
}

function sendMenu(action, payload) {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (win) win.webContents.send("brain2:menu", action, payload);
}

function buildMenu() {
  const options = {
    label: "Options",
    submenu: optionsSubmenu((id) => sendMenu("settings", id)),
  };
  const template = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: "about" },
            { type: "separator" },
            { label: "Settings…", accelerator: "Cmd+,", click: () => sendMenu("settings", "general") },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        }]
      : []),
    {
      label: "File",
      submenu: [
        { label: "New note", accelerator: "CmdOrCtrl+N", click: () => sendMenu("new-note") },
        { label: "New vault…", click: () => sendMenu("new-vault") },
        { label: "New window", accelerator: "CmdOrCtrl+Shift+N", click: () => createWindow() },
        { type: "separator" },
        { label: "Quick switcher", accelerator: "CmdOrCtrl+O", click: () => sendMenu("quick-switcher") },
        { label: "Command palette", accelerator: "CmdOrCtrl+P", click: () => sendMenu("command-palette") },
        { type: "separator" },
        { label: "Close tab", accelerator: "CmdOrCtrl+W", click: () => sendMenu("close-tab") },
        isMac ? { role: "close", accelerator: "CmdOrCtrl+Shift+W" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Toggle reading view", accelerator: "CmdOrCtrl+E", click: () => sendMenu("toggle-reading") },
        { label: "Search in vault", accelerator: "CmdOrCtrl+Shift+F", click: () => sendMenu("search") },
        { label: "Graph view", accelerator: "CmdOrCtrl+G", click: () => sendMenu("graph") },
        { type: "separator" },
        { label: "Toggle left sidebar", accelerator: "CmdOrCtrl+\\", click: () => sendMenu("toggle-left") },
        { label: "Toggle right sidebar", accelerator: "CmdOrCtrl+Shift+\\", click: () => sendMenu("toggle-right") },
        { type: "separator" },
        // The renderer handles these keys itself (they must work while the terminal has focus).
        { label: "Toggle terminal", accelerator: "Ctrl+`", registerAccelerator: false, click: () => sendMenu("toggle-terminal") },
        { label: "New terminal here", accelerator: "Ctrl+Shift+`", registerAccelerator: false, click: () => sendMenu("new-terminal") },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    options,
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------- IPC
// Vault auto-sync when idle while no window exists (the windows run it themselves and report activity).
const idleSync = createIdleSync({ getConfig: () => backendConfig, hasWindows: () => background.windows().length > 0 });
ipcMain.on("brain2:activity", () => idleSync.activity());
ipcMain.on("brain2:config", (event) => {
  event.returnValue = { ...backendConfig, platform: process.platform, tray: trayAvailable };
});
// Export to PDF: print a self-contained HTML page (the rendered note) in a hidden window.
const PDF_KEYS = ["pageSize", "landscape", "scale", "margins", "printBackground", "preferCSSPageSize",
  "displayHeaderFooter", "headerTemplate", "footerTemplate", "generateDocumentOutline"];
ipcMain.handle("brain2:pdf-render", async (_e, html, options) => {
  if (typeof html !== "string" || html.length > 50_000_000) throw new Error("Nothing to export");
  const opts = Object.fromEntries(PDF_KEYS.filter((k) => options && k in options).map((k) => [k, options[k]]));
  const file = path.join(app.getPath("temp"), `brain2-export-${process.pid}-${Date.now()}.html`);
  fs.writeFileSync(file, html, "utf8");
  const win = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, javascript: true },
  });
  // Links in the exported page never navigate the hidden window.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (ev) => ev.preventDefault());
  try {
    await win.loadFile(file);
    // Wait for fonts and images (vault images come from the local API).
    await win.webContents.executeJavaScript(`Promise.race([
      Promise.all([document.fonts.ready, ...Array.from(document.images).map((i) => i.complete ? 0 :
        new Promise((r) => { i.onload = i.onerror = r; }))]),
      new Promise((r) => setTimeout(r, 10000)),
    ]).then(() => true)`);
    return await win.webContents.printToPDF(opts);
  } finally {
    win.destroy();
    fs.rm(file, { force: true }, () => {});
  }
});
ipcMain.handle("brain2:pdf-save", async (event, bytes, defaultName) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const safe = String(defaultName || "Export.pdf").replace(/[\\/:*?"<>|]/g, "-");
  const res = await dialog.showSaveDialog(owner, {
    defaultPath: path.join(app.getPath("documents"), safe),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (res.canceled || !res.filePath) return null;
  fs.writeFileSync(res.filePath, Buffer.from(bytes));
  shell.showItemInFolder(res.filePath);
  return res.filePath;
});

// Save a text file the renderer produced (config export) where the user picks.
ipcMain.handle("brain2:save-text", async (event, text, defaultName, filters) => {
  if (typeof text !== "string") return null;
  const owner = BrowserWindow.fromWebContents(event.sender);
  const safe = String(defaultName || "brain2.json").replace(/[\\/:*?"<>|]/g, "-");
  const res = await dialog.showSaveDialog(owner, {
    defaultPath: path.join(app.getPath("documents"), safe),
    ...(Array.isArray(filters) ? { filters } : {}),
  });
  if (res.canceled || !res.filePath) return null;
  fs.writeFileSync(res.filePath, text, "utf-8");
  return res.filePath;
});

// The renderer repaints the icon in the theme's accent color (Dock on macOS, taskbar elsewhere).
ipcMain.on("brain2:set-icon", (_e, dataUrl) => {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,") || dataUrl.length > 4_000_000) return;
  const img = nativeImage.createFromDataURL(dataUrl);
  if (img.isEmpty()) return;
  if (isMac) app.dock?.setIcon(img);
  else BrowserWindow.getAllWindows().forEach((w) => w.setIcon(img));
});
ipcMain.handle("brain2:pick-folder", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle("brain2:pick-file", async (event, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, {
    properties: ["openFile"],
    ...(opts && opts.defaultPath ? { defaultPath: opts.defaultPath } : {}),
    ...(opts && opts.filters ? { filters: opts.filters } : {}),
  });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle("brain2:open-window", (_e, query) => {
  createWindow(query || {});
});
ipcMain.handle("brain2:reveal", (_e, fullPath) => {
  if (typeof fullPath === "string" && fs.existsSync(fullPath)) shell.showItemInFolder(fullPath);
});
ipcMain.handle("brain2:open-path", (_e, fullPath) => {
  if (typeof fullPath === "string" && fs.existsSync(fullPath)) return shell.openPath(fullPath);
});
ipcMain.handle("brain2:trash", async (_e, fullPath) => {
  if (typeof fullPath === "string" && path.isAbsolute(fullPath) && fs.existsSync(fullPath)) await shell.trashItem(fullPath);
});
ipcMain.handle("brain2:open-external", (_e, url) => {
  if (typeof url === "string" && /^https?:|^mailto:/.test(url)) shell.openExternal(url);
});

// Workflow notifications (Beep a sound, Open a file): claim / OS beep / native notification / focus for the windows;
// a click on a notification shows the window (also one hidden by background mode, or a new one).
registerNotifyIpc({ showWindow: () => background.showWindow() });

// ---------------------------------------------------------------- lifecycle
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // A second launch shows the window (also when BRAIN2 lives in the background without one).
  app.on("second-instance", () => {
    if (app.isReady() && backendConfig) background.showWindow();
  });

  app.whenReady().then(async () => {
    app.setName("BRAIN2");
    // Windows: tray tooltips and notifications are attributed to BRAIN2 (the installer's appId).
    if (isWin) app.setAppUserModelId("app.brain2.desktop");
    // Dev runs show Electron's icon in the Dock otherwise (installed builds use the bundle icon).
    if (isMac && !app.isPackaged && fs.existsSync(ICON_PNG)) app.dock?.setIcon(ICON_PNG);
    try {
      await startBackend();
    } catch (err) {
      dialog.showErrorBox(
        "BRAIN2 could not start",
        `The Python backend failed to start.\n\n${err && err.message}\n\n` +
          (app.isPackaged
            ? "Please reinstall BRAIN2 or report the problem at https://github.com/brain2app/app-brain2/issues."
            : "Run `make setup` (or see README) to install the backend."),
      );
      app.exit(1);
      return;
    }
    buildMenu();
    // Only grant what the UI needs: installed-font listing (settings), clipboard, fullscreen.
    const ALLOWED = new Set(["local-fonts", "clipboard-sanitized-write", "clipboard-read", "fullscreen"]);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(ALLOWED.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => ALLOWED.has(permission));
    await background.start(backendConfig);
    idleSync.start();
    await startTray();
    createWindow();
    app.on("activate", () => {
      // Dock click: re-create the window, or show the one hidden by background mode.
      if (background.windows().length === 0) createWindow();
      else if (!background.windows().some((w) => w.isVisible())) background.showWindow();
    });
  });

  app.on("before-quit", () => {
    app.isQuitting = true;
    background.stop();
    idleSync.stop();
    if (tray) tray.destroy();
    stopBackend();
  });
  app.on("window-all-closed", () => {
    // Background mode keeps the app (and the backend's scheduler) alive without windows; no start at login.
    if (!background.keepAlive()) app.quit();
  });
  process.on("exit", stopBackend);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      stopBackend();
      app.exit(0);
    });
  }
}
