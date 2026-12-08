// Background mode (Settings → Workflow): keeps the Electron main process in step with the setting and tells the
// UI when its window comes back from the background.
import { useEffect } from "react";
import { useApp } from "../store";
import { bridge } from "./bridge";
import { DEFAULT_SETTINGS } from "./types";

/** Window event fired when the window is shown again after living in the background (accounts refresh, W4-44). */
export const WINDOW_SHOWN = "brain2:window-shown";

/** Mirrors the setting to the main process and relays "window shown again" to the rest of the UI. */
export function useBackgroundMode() {
  const on = useApp((s) => s.settings.backgroundWorkflows === true);
  // Until the stored settings arrive the defaults would turn it off for a moment: wait for them.
  const loaded = useApp((s) => s.settings !== DEFAULT_SETTINGS);
  useEffect(() => {
    if (loaded) bridge.setBackground(on);
  }, [on, loaded]);
  useEffect(() => bridge.onWindowShown(() => window.dispatchEvent(new Event(WINDOW_SHOWN))), []);
}
