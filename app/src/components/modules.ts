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
