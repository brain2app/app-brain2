/** The Settings navigation: groups, sections, labels and icons, in the order the spec asks for. */

import { moduleIcon } from "./modules";

export type SettingsGroupId = "system" | "visuals";

export interface SettingsSection {
  /** Stable id used by deep links (`openSettings(id)`, native menu, command palette). Never rename. */
  id: string;
  label: string;
  /** Material Symbols name. */
  icon: string;
  group: SettingsGroupId;
}

/** Group order is explicit: it never depends on the order of SETTINGS_SECTIONS. */
export const SETTINGS_GROUPS: { id: SettingsGroupId; label: string }[] = [
  { id: "system", label: "System settings" },
  { id: "visuals", label: "Visuals" },
];

export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: "files", label: "Files & Links", icon: "link", group: "system" },
  { id: "sync", label: "Sync & Backup", icon: "cloud_sync", group: "system" },
  { id: "connectors", label: "Account connectors", icon: "hub", group: "system" },
  { id: "vaults", label: "Vaults", icon: moduleIcon("vaults"), group: "system" },
  { id: "repos", label: "Repos", icon: moduleIcon("repos"), group: "system" },
  { id: "queues", label: "Queues", icon: moduleIcon("messages"), group: "system" },
  { id: "calendars", label: "Calendars", icon: moduleIcon("calendars"), group: "system" },
  { id: "boards", label: "Boards", icon: moduleIcon("boards"), group: "system" },
  { id: "echoes", label: "Echoes", icon: moduleIcon("echoes"), group: "system" },
  { id: "workflow", label: "Workflow", icon: moduleIcon("workflows"), group: "system" },
  { id: "clocks", label: "Clocks", icon: "schedule", group: "system" },
  { id: "general", label: "Appearance", icon: "palette", group: "visuals" },
  { id: "terminal", label: "Terminal", icon: "terminal", group: "visuals" },
  { id: "editor", label: "Editor", icon: "edit_note", group: "visuals" },
];

/** Pinned at the bottom of the navigation, apart from the groups. */
export const ABOUT_SECTION: Omit<SettingsSection, "group"> = { id: "about", label: "About BRAIN2", icon: "info" };

export const REPO_URL = "https://github.com/brain2app/app-brain2";
export const SITE_URL = "https://brain2app.github.io";

/** The navigation as rendered: groups in their explicit order, each with its sections. */
export function settingsNav(): { id: SettingsGroupId; label: string; sections: SettingsSection[] }[] {
  return SETTINGS_GROUPS.map((g) => ({ ...g, sections: SETTINGS_SECTIONS.filter((s) => s.group === g.id) }));
}

const KNOWN = new Set([...SETTINGS_SECTIONS.map((s) => s.id), ABOUT_SECTION.id]);

/** Maps any requested section (including ids of retired sections) to one that exists. */
export function resolveSettingsSection(id: string | null | undefined): string {
  return id && KNOWN.has(id) ? id : "general";
}

export function settingsLabel(id: string): string {
  return id === ABOUT_SECTION.id ? ABOUT_SECTION.label : SETTINGS_SECTIONS.find((s) => s.id === id)?.label ?? id;
}
