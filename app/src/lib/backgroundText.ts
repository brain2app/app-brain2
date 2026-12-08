// Wording of the "Run workflows in the background" setting (pure, unit tested).

const mac = (platform: string) => /darwin|mac/i.test(platform);

/** What the setting does, in the words of each OS. */
export function backgroundDescription(platform: string, desktop: boolean): string {
  if (!desktop) return "Available in the desktop app. Here, workflows already run in the BRAIN2 server whether this page is open or not.";
  return mac(platform)
    ? "Keep BRAIN2 running in the menu bar after you close the window, so scheduled and always-on workflows keep running. Quit BRAIN2 (⌘Q) to stop them."
    : "Keep BRAIN2 running in the system tray after you close the window, so scheduled and always-on workflows keep running. Quit BRAIN2 from the tray to stop them.";
}

/** What closing the window does right now, given the setting (shown under the description). */
export function closeBehaviour(platform: string, on: boolean): string {
  if (on) return mac(platform) ? "On: closing the window hides BRAIN2 to the menu bar." : "On: closing the window hides BRAIN2 to the system tray.";
  return mac(platform)
    ? "Off: closing the window leaves BRAIN2 in the Dock, as usual on macOS."
    : "Off: closing the last window quits BRAIN2 and stops its workflows.";
}

export const NEVER_AT_LOGIN = "BRAIN2 never starts at login.";
