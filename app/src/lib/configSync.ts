// System config export / import (Settings > Sync & Backup): one JSON with every user setting, no secrets.
import { config } from "./bridge";
import type { ConfigDocument, ImportMode, ImportResult } from "./configSyncFormat";

export * from "./configSyncFormat";

async function call<T>(method: string, path: string, body?: string, query?: Record<string, string>): Promise<T> {
  const url = new URL(config.baseUrl + path);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
    },
    body,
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

export const configApi = {
  export: () => call<ConfigDocument>("GET", "/api/config/export"),
  /** ``text`` is the file's raw content: the server validates it, so a malformed file changes nothing. */
  import: (text: string, mode: ImportMode, dryRun = false) =>
    call<ImportResult>("POST", "/api/config/import", text, { mode, dry_run: String(dryRun) }),
};

/** Save the export: Electron's save dialog when available, a browser download otherwise. */
export async function saveConfigFile(text: string, name: string): Promise<string | null> {
  const bridge = window.brain2;
  if (bridge?.saveTextFile) return bridge.saveTextFile(text, name, [{ name: "BRAIN2 config", extensions: ["json"] }]);
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}
