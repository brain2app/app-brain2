// Vault auto-sync when idle, for when no BRAIN2 window exists (macOS keeps the app running after its last window
// closes). While a window exists, that window runs auto-sync (src/vaultSync.tsx, useIdleAutoSync) and only reports
// activity here. Same rules as src/lib/idleSync.ts: per vault on/off and idle minutes (settings.autoSync), only
// vaults with a Git repository, once per idle period, a failed sync is not retried until the user is back.
"use strict";

const DEFAULT_IDLE_MINUTES = 4;
const TICK_MS = 15_000;

function autoSyncOf(all, id) {
  const c = all && typeof all === "object" ? all[id] : undefined;
  return { on: !!(c && c.on), idleMinutes: c && c.idleMinutes > 0 ? c.idleMinutes : DEFAULT_IDLE_MINUTES };
}

const hasRepo = (v) => !!(v && v.connections && Array.isArray(v.connections.git) && v.connections.git.length);

/** Vault ids to sync now (mirrors dueVaults in src/lib/idleSync.ts). */
function dueVaults({ now, lastActivity, vaults, autoSync, lastSync, busy }) {
  return (vaults || [])
    .filter((v) => {
      const c = autoSyncOf(autoSync, v.id);
      if (!c.on || !hasRepo(v) || busy[v.id]) return false;
      const idle = c.idleMinutes * 60_000;
      if (now - lastActivity < idle) return false;
      const last = lastSync[v.id] || 0;
      return last < lastActivity || now - last >= idle;
    })
    .map((v) => v.id);
}

function createIdleSync({ getConfig, hasWindows, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), log = console.error }) {
  let lastActivity = now();
  const last = {};
  const failed = {};
  const running = new Set();
  let timer = null;

  const headers = (cfg) => (cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {});
  async function getJson(cfg, p) {
    const r = await fetchImpl(`${cfg.baseUrl}${p}`, { headers: headers(cfg) });
    if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`);
    return r.json();
  }

  async function tick() {
    const cfg = getConfig();
    if (!cfg || hasWindows()) return []; // a window runs auto-sync itself
    let settings, vaults;
    try {
      [settings, vaults] = await Promise.all([getJson(cfg, "/api/settings"), getJson(cfg, "/api/vaults")]);
    } catch (err) {
      log("[brain2] idle auto-sync: could not read the vaults:", err && err.message);
      return [];
    }
    const t = now();
    const busy = {};
    for (const id of running) busy[id] = true;
    for (const [id, at] of Object.entries(failed)) if (at > lastActivity) busy[id] = true;
    const due = dueVaults({ now: t, lastActivity, vaults, autoSync: settings && settings.autoSync, lastSync: last, busy });
    for (const id of due) {
      last[id] = t;
      running.add(id);
      fetchImpl(`${cfg.baseUrl}/api/vaults/${encodeURIComponent(id)}/git/sync`, { method: "POST", headers: headers(cfg) })
        .then((r) => {
          if (r.ok) delete failed[id];
          else failed[id] = now();
        })
        .catch(() => {
          failed[id] = now();
        })
        .finally(() => running.delete(id));
    }
    return due;
  }

  return {
    /** The user did something in a window (reported by the windows, throttled there). */
    activity() {
      lastActivity = now();
    },
    tick,
    start() {
      if (!timer) timer = setInterval(() => tick().catch(() => undefined), TICK_MS);
      return this;
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { createIdleSync, dueVaults };
