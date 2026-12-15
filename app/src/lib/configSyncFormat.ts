// System config file format (pure helpers, no I/O): see backend/brain2/configsync.py.

export const CONFIG_FORMAT = "brain2-config";
export const CONFIG_VERSION = 1;

export interface ConfigDocument {
  format: typeof CONFIG_FORMAT;
  version: number;
  exported_at?: string;
  settings: Record<string, unknown>;
}

export type ImportMode = "merge" | "replace";

export interface ImportResult {
  mode: ImportMode;
  keys: string[];
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
  dry_run: boolean;
  backup: string | null;
  settings?: Record<string, unknown>;
}

/** "brain2-config-2026-12-08.json" */
export function exportFileName(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `brain2-config-${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}.json`;
}

export function serializeConfig(doc: ConfigDocument): string {
  return JSON.stringify(doc, null, 2) + "\n";
}

/** Quick client-side check, so an obviously wrong file is flagged before asking the server. */
export function checkConfigText(text: string): { ok: true; doc: ConfigDocument } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "This file is not valid JSON." };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "This file is not a BRAIN2 config export." };
  const d = data as Record<string, unknown>;
  if (d.format !== CONFIG_FORMAT) return { ok: false, error: "This file is not a BRAIN2 config export." };
  if (typeof d.version !== "number" || !Number.isInteger(d.version) || d.version < 1) return { ok: false, error: "Invalid config version." };
  if (d.version > CONFIG_VERSION) return { ok: false, error: "This config was exported by a newer BRAIN2. Update BRAIN2 to import it." };
  if (!d.settings || typeof d.settings !== "object" || Array.isArray(d.settings)) return { ok: false, error: "This file has no settings." };
  return { ok: true, doc: d as unknown as ConfigDocument };
}

const LABELS: Record<string, string> = {
  skin: "Skin",
  customThemes: "Custom themes",
  colorScheme: "Color scheme",
  accentColor: "Accent color",
  interfaceFont: "Interface font",
  textFont: "Text font",
  monoFont: "Monospace font",
  fontSize: "Font size",
  clocks: "Clocks",
  backgroundWorkflows: "Background workflows",
  visibleSyncVaults: "Visible vault sync",
  autoSync: "Vault auto-sync when idle",
  syncLock: "Pause editing while a vault syncs",
};

/** A readable name for a settings key ("connectors.google" -> "Google connector", "fontSize" -> "Font size"). */
export function settingLabel(key: string): string {
  if (LABELS[key]) return LABELS[key];
  const conn = /^connectors\.(.+)$/.exec(key);
  if (conn) return `${conn[1].charAt(0).toUpperCase()}${conn[1].slice(1)} connector`;
  const words = key.replace(/[._-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}
