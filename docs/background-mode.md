# Background mode

Settings → Workflow → **Run workflows in the background** keeps BRAIN2 (and its workflow scheduler) running after the
window is closed. It is off by default and BRAIN2 never starts at login.

| | Setting ON: close the window | Show it again | Setting OFF: close the window |
|---|---|---|---|
| macOS | hides to the menu bar icon | menu bar → Open BRAIN2, Dock icon, launch again | stays in the Dock (as usual) |
| Windows | hides to the notification-area (tray) icon | left-click the tray icon, tray menu → Open BRAIN2, launch again | quits |
| Linux, desktop with a tray | hides to the tray icon | tray menu → Open BRAIN2 (left click too where the tray supports it), launch again | quits |
| Linux, desktop without a tray | minimises the window (no icon) | the taskbar / dock, launch again | quits |

Minimising the window (any OS) leaves it in the taskbar / Dock; workflows keep running.

The icon's menu: **Open BRAIN2**, **Monitor**, a live status line (runs in progress or the last run),
**Pause background workflows**, **Quit BRAIN2**. Quit stops the backend too: on Windows the whole backend process
tree is ended (`taskkill /T /F`), so no `brain2-server` / `python` process is left behind; if BRAIN2 itself
crashes, the backend notices its parent is gone and exits (`--exit-with-parent`).

## Linux tray support

BRAIN2 shows a StatusNotifierItem (AppIndicator) icon. It appears on KDE Plasma, Ubuntu's GNOME (AppIndicator
extension built in), and GNOME with the
[AppIndicator and KStatusNotifierItem Support](https://extensions.gnome.org/extension/615/appindicator-support/)
extension. On X11 desktops with a classic tray (XFCE, MATE, Cinnamon, LXDE/LXQt, Budgie, i3bar…) Electron falls back
to an XEmbed icon.

**Limitation:** stock GNOME (Fedora, Debian…) without that extension has no tray. BRAIN2 detects this at startup
(it asks the session bus whether `org.kde.StatusNotifierWatcher` is running) and then, with background mode ON,
closing the window **minimises it instead of hiding it**, so it can always be found again. Settings → Workflow says
so under the switch. Install the extension and restart BRAIN2 to get the tray icon. On AppIndicator trays a left
click opens the menu (AppIndicator has no separate click action); use **Open BRAIN2**.

If detection guesses wrong, force it with the `BRAIN2_TRAY` environment variable: `BRAIN2_TRAY=1` (there is a
tray) or `BRAIN2_TRAY=0` (no tray: minimise on close).

## Icons

`app/build/tray/` holds the tray icons, generated from `res/` with `cd app && npx electron ../scripts/make-tray-icons.cjs`:
`brain2-trayTemplate.png` (+ @2x, macOS template), `brain2-tray.ico` (Windows, 16-64 px) and `brain2-tray.png`
(+ @2x, Linux).
