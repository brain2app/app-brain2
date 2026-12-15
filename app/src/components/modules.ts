/** The app's modules as the sidebar lists them. Their icons are the single source for every place
 *  that names a module (sidebar, dashboard, Settings), so the same module always shows the same icon. */
export const MODULES = [
  { id: "vaults", label: "Vaults", icon: "inventory_2", unit: "vaults" },
  { id: "repos", label: "Repos", icon: "account_tree", unit: "repos" },
  { id: "messages", label: "Message queues", icon: "forum", unit: "queues" },
  { id: "calendars", label: "Calendars", icon: "calendar_month", unit: "calendars" },
  { id: "boards", label: "Boards", icon: "view_kanban", unit: "boards" },
  { id: "echoes", label: "Echoes", icon: "graphic_eq", unit: "echoes" },
  { id: "workflows", label: "Workflow", icon: "conversion_path", unit: "workflows" },
] as const;

export type ModuleId = (typeof MODULES)[number]["id"];

/** The icon of a module, by id. */
export function moduleIcon(id: ModuleId): string {
  return MODULES.find((m) => m.id === id)!.icon;
}

/** The Settings section of each module (Settings › System settings). */
export const MODULE_SETTINGS: Record<ModuleId, string> = {
  vaults: "vaults",
  repos: "repos",
  messages: "queues",
  calendars: "calendars",
  boards: "boards",
  echoes: "echoes",
  workflows: "workflow",
};

export type ModuleRoute =
  | { module: "vaults" | "repos" | "calendars" | "boards" | "echoes" | "workflows" }
  | { module: "coming"; name: string };

/** Where clicking a module goes (a module without its page yet shows "coming soon"). */
export function moduleRoute(id: ModuleId): ModuleRoute {
  return id === "messages" ? { module: "coming", name: id } : { module: id };
}

/** A module id from a window's ``?module=`` query, or null. */
export function moduleFromQuery(value: string | null | undefined): ModuleId | null {
  return MODULES.some((m) => m.id === value) ? (value as ModuleId) : null;
}
