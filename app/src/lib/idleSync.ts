// Auto-sync of vaults while the user is away: once nobody used BRAIN2 for the vault's idle time (4 minutes by
// default), the vault is saved, committed, merged and pushed to its repository; while still away it syncs again
// every idle period, so changes pushed from other machines come in too. Configured per vault in Settings › Vaults
// and toggled from the sidebar.

export const DEFAULT_IDLE_MINUTES = 4;

export interface AutoSync {
  on: boolean;
  idleMinutes: number;
}

export type AutoSyncSettings = Record<string, AutoSync>;

export function autoSyncOf(all: AutoSyncSettings | undefined, vaultId: string): AutoSync {
  const c = all?.[vaultId];
  return { on: !!c?.on, idleMinutes: c?.idleMinutes && c.idleMinutes > 0 ? c.idleMinutes : DEFAULT_IDLE_MINUTES };
}

export function withAutoSync(all: AutoSyncSettings | undefined, vaultId: string, patch: Partial<AutoSync>): AutoSyncSettings {
  const next = { ...autoSyncOf(all, vaultId), ...patch };
  const n = Number(next.idleMinutes);
  next.idleMinutes = Number.isFinite(n) ? Math.min(24 * 60, Math.max(1, Math.round(n))) : DEFAULT_IDLE_MINUTES;
  return { ...(all ?? {}), [vaultId]: next };
}

interface VaultLike {
  id: string;
  connections?: { git?: string[] } | Record<string, unknown>;
}

export function hasRepo(v: VaultLike | undefined): boolean {
  const git = (v?.connections as { git?: string[] } | undefined)?.git;
  return !!git?.length;
}

/** Vaults to sync now. */
export function dueVaults(o: {
  now: number;
  lastActivity: number;
  vaults: VaultLike[];
  autoSync: AutoSyncSettings | undefined;
  lastSync: Record<string, number>;
  busy: Record<string, boolean>;
}): string[] {
  return o.vaults
    .filter((v) => {
      const c = autoSyncOf(o.autoSync, v.id);
      if (!c.on || !hasRepo(v) || o.busy[v.id]) return false;
      const idle = c.idleMinutes * 60_000;
      if (o.now - o.lastActivity < idle) return false;
      const last = o.lastSync[v.id] ?? 0;
      return last < o.lastActivity || o.now - last >= idle;
    })
    .map((v) => v.id);
}

/** "Pause editing while syncing" (Settings › Vaults): on unless switched off for the vault. */
export const syncLockOn = (all: Record<string, boolean> | undefined, vaultId: string) => all?.[vaultId] !== false;

/** Sidebar label next to the auto-sync switch (narrow, the full time is in its tooltip): "Last sync 2:32 PM"
 *  today, "Last sync Mon 9:05 AM" within the past week, "Last sync Dec 1" before that. */
export function lastSyncLabel(iso: string | null | undefined, now = new Date()): string {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return "Never synced";
  const time = t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (t.toDateString() === now.toDateString()) return `Last sync ${time}`;
  if (now.getTime() - t.getTime() < 6 * 86_400_000) return `Last sync ${t.toLocaleDateString([], { weekday: "short" })} ${time}`;
  const year = t.getFullYear() !== now.getFullYear() ? { year: "numeric" as const } : {};
  return `Last sync ${t.toLocaleDateString([], { month: "short", day: "numeric", ...year })}`;
}
