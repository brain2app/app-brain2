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
