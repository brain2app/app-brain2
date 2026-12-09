// Settings > Sync & Backup: HTTP calls for module sync (brain2-<module>/main branches).
import { config } from "./bridge";
import type { BackupAttachResult, BackupModuleResult, BackupStatus, BackupSyncResponse } from "./backupSyncFormat";

export * from "./backupSyncFormat";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(config.baseUrl + path, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const data = await res.json();
      if (typeof data.detail === "string") msg = data.detail;
    } catch {
      /* not json */
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const backupApi = {
  status: () => call<BackupStatus>("GET", "/api/backup/status"),
  /** Validates the URL with git ls-remote; ``null`` removes it. */
  setRepo: (url: string | null) => call<BackupAttachResult>("PUT", "/api/backup/repo", { url }),
  sync: (module?: string) => call<BackupSyncResponse>("POST", "/api/backup/sync", module ? { module } : {}),
  resolve: (module: string, choices: Record<string, string>) =>
    call<BackupModuleResult & { module: string }>("POST", `/api/backup/${module}/resolve`, { choices }),
  abort: (module: string) => call<{ state: string }>("POST", `/api/backup/${module}/abort`),
};
