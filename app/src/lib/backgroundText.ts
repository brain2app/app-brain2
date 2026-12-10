// Wording of the "Run workflows in the background" setting (pure, unit tested).

const mac = (platform: string) => /darwin|mac/i.test(platform);

/**
 * What the setting does, in the words of each OS. ``tray`` is false on a Linux desktop without a system tray: BRAIN2
 * then stays open as a minimized window and is quit from its File menu.
 */
export function backgroundDescription(platform: string, desktop: boolean, tray = true): string {
  if (!desktop) return "Available in the desktop app. Here, workflows already run in the BRAIN2 server whether this page is open or not.";
  if (mac(platform)) {
    return "Keep BRAIN2 running in the menu bar after you close the window, so scheduled and always-on workflows keep running. Quit BRAIN2 (⌘Q) to stop them.";
  }
  return tray
    ? "Keep BRAIN2 running in the system tray after you close the window, so scheduled and always-on workflows keep running. Quit BRAIN2 from the tray icon to stop them."
    : "Keep BRAIN2 running after you close the window, so scheduled and always-on workflows keep running. Quit BRAIN2 from the File menu to stop them.";
}

/**
 * What closing the window does right now, given the setting (shown under the description). ``tray`` is false on a
 * Linux desktop without a system tray (e.g. GNOME without the AppIndicator extension): the window is minimised.
 */
export function closeBehaviour(platform: string, on: boolean, tray = true): string {
  if (on) {
    if (mac(platform)) return "On: closing the window hides BRAIN2 to the menu bar.";
    return tray
      ? "On: closing the window hides BRAIN2 to the system tray; click the tray icon to show it again."
      : "On: this desktop has no system tray, so closing the window minimizes BRAIN2 instead. An AppIndicator extension adds the tray icon.";
  }
  return mac(platform)
    ? "Off: closing the window leaves BRAIN2 in the Dock, as usual on macOS."
    : "Off: closing the last window quits BRAIN2 and stops its workflows.";
}

export const NEVER_AT_LOGIN = "BRAIN2 never starts at login.";
