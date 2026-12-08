// Settings > Sync & Backup: modules synced to brain2-<module>/main of one repository (pure helpers, no I/O).
import type { Conflict } from "./repoTypes";
import type { Vault } from "./types";

export type BackupModuleId = "configs" | "calendars" | "boards" | "echoes" | "workflows" | "monitor";
export type BackupState = "never" | "synced" | "conflicts" | "error" | "aborted" | "idle";

export interface BackupModuleStatus {
  id: BackupModuleId;
  label: string;
  branch: string;
  /** This BRAIN2 can sync the module (others come with later versions). */
  available: boolean;
  enabled: boolean;
  state: BackupState;
  last_sync: string | null;
  last_attempt: string | null;
  error: string | null;
  pushed: boolean | null;
  /** Settings / items the last sync brought in. */
  imported: number | null;
  conflicts: Conflict[];
  /** The module's private clone (internal-sync/<branch>), once it exists. */
  workdir: string | null;
}

export interface BackupStatus {
  repo: string | null;
  shared_with: { id: string; name: string }[];
  modules: BackupModuleStatus[];
}

export interface BackupModuleResult {
  state: "synced" | "conflicts" | "error" | "idle";
  error?: string;
  pushed?: boolean;
  created?: boolean;
  conflicts?: Conflict[];
  imported?: { changed: number; keys: string[] };
  terminal_id?: string;
}

export interface BackupSyncResponse extends BackupStatus {
  results: Partial<Record<BackupModuleId, BackupModuleResult>>;
}

export interface BackupAttachResult {
  ok: boolean;
  repo: string | null;
  detached?: boolean;
  changed?: boolean;
  empty?: boolean;
  existing?: BackupModuleId[];
  shared_with?: { id: string; name: string }[];
}

export const MODULES_KEY = "backup.modules";
export const REPO_KEY = "backup.repo";
export const BACKUP_TERMINAL = (module: string) => `backup:${module}`;

/** The repository of the first vault that syncs with git: a good default for the backup repository. */
export function suggestedRepo(vaults: Pick<Vault, "connections">[]): string | null {
  for (const v of vaults) {
    const url = v.connections?.git?.[0];
    if (url) return url;
  }
  return null;
}

/** A module that is missing from the toggles is on. */
export function moduleEnabled(toggles: unknown, id: string): boolean {
  if (!toggles || typeof toggles !== "object") return true;
  const v = (toggles as Record<string, unknown>)[id];
  return v === undefined ? true : !!v;
}

export function setModuleToggle(toggles: unknown, id: string, on: boolean): Record<string, boolean> {
  const base = toggles && typeof toggles === "object" ? (toggles as Record<string, boolean>) : {};
  return { ...base, [id]: on };
}

/** One line for a module's status ("Synced 12/8/2026, 10:00 · 3 settings imported").
 *  `connected` is false when no backup repository is set: the last sync result no longer says anything. */
export function moduleSummary(m: BackupModuleStatus, fmt: (iso: string) => string = (iso) => new Date(iso).toLocaleString(), connected = true): string {
  if (!m.available) return "Coming in a later version of BRAIN2";
  const off = m.enabled ? "" : "Off · ";
  if (!connected && m.state !== "conflicts") return off + "Not connected";
  switch (m.state) {
    case "conflicts": {
      const n = m.conflicts.length || 1;
      return `${n} conflict${n === 1 ? "" : "s"} waiting`;
    }
    case "error":
      return m.error ? `Failed: ${firstLine(m.error)}` : "The last sync failed";
    case "aborted":
      return off + (m.last_sync ? `Sync cancelled · last synced ${fmt(m.last_sync)}` : "Sync cancelled");
    default:
      if (!m.last_sync) return off + "Never synced";
      return `${off}Synced ${fmt(m.last_sync)}${m.imported ? ` · ${m.imported} change${m.imported === 1 ? "" : "s"} imported` : ""}`;
  }
}

export function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.trim() ?? text;
}

/** Toast text after "Sync now". */
export function syncToast(res: BackupSyncResponse): { text: string; error: boolean } {
  const entries = Object.entries(res.results) as [BackupModuleId, BackupModuleResult][];
  if (!entries.length) return { text: "No module to sync: turn one on first", error: true };
  const label = (id: string) => res.modules.find((m) => m.id === id)?.label ?? id;
  const failed = entries.filter(([, r]) => r.state === "error");
  const conflicts = entries.filter(([, r]) => r.state === "conflicts");
  if (failed.length) return { text: `${failed.map(([id]) => label(id)).join(", ")}: ${firstLine(failed[0][1].error ?? "sync failed")}`, error: true };
  if (conflicts.length) return { text: `${conflicts.map(([id]) => label(id)).join(", ")}: conflicts to resolve`, error: false };
  const pushed = entries.some(([, r]) => r.pushed);
  const imported = entries.reduce((n, [, r]) => n + (r.imported?.changed ?? 0), 0);
  const parts = [pushed ? "pushed" : "up to date", imported ? `${imported} change${imported === 1 ? "" : "s"} imported` : ""].filter(Boolean);
  return { text: `${entries.length === 1 ? label(entries[0][0]) : "Backup"}: ${parts.join(", ")}`, error: false };
}

/** JSON files can't be merged line by line ("Keep both" would break them). */
export function conflictChoicesFor(path: string): string[] {
  return path.endsWith(".json") ? ["mine", "theirs", "manual"] : ["mine", "theirs", "both", "manual"];
}
