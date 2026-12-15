// What the app's modules do when clicked or right-clicked (sidebar module list, Dashboard cards).
import { bridge } from "../lib/bridge";
import { useApp } from "../store";
import { MODULE_SETTINGS, type ModuleId, moduleRoute } from "./modules";

/** Show a module in this window (Vaults also switches the sidebar to the vault list). */
export function openModule(id: ModuleId) {
  const app = useApp.getState();
  if (id === "vaults") app.setSidebar("vaults");
  app.navigate(moduleRoute(id));
}

/** Right-click menu of a module. */
export function moduleMenu(id: ModuleId) {
  return [
    { label: "Open in new window", icon: "open_in_new", action: () => bridge.openWindow({ module: id }) },
    { label: "Go to settings", icon: "settings", action: () => useApp.getState().openSettings(MODULE_SETTINGS[id]) },
  ];
}
