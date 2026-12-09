// Settings > Sync & Backup: one git repository for the BRAIN2 modules, each on its own brain2-<module>/main branch.
import { useCallback, useEffect, useState } from "react";
import {
  BACKUP_TERMINAL, MODULES_KEY, REPO_KEY, backupApi, firstLine, moduleEnabled, moduleSummary, setModuleToggle,
  suggestedRepo, syncToast, type BackupModuleStatus, type BackupStatus,
} from "../lib/backupSync";
import { api } from "../lib/api";
import { confirmDialog, reportError, useApp } from "../store";
import { useTerminals } from "../terminal/store";
import { useVaultSync } from "../vaultSync";
import { Icon } from "./Icon";
import "../styles/backupsync.css";

type Msg = { ok: boolean; text: string } | null;

async function showTerminal(m: Pick<BackupModuleStatus, "id" | "label" | "workdir">) {
  await useTerminals.getState().showKey(BACKUP_TERMINAL(m.id), `Sync · ${m.label}`, m.workdir ?? undefined);
}

function openConflicts(m: BackupModuleStatus, onDone: () => void) {
  useVaultSync.getState().set({
    conflicts: { vaultId: "", items: m.conflicts, backup: { module: m.id, label: m.label, workdir: m.workdir, onDone } },
  });
}

function ModuleRow({ m, repo, busy, locked, onToggle, onSync, onRefresh }: {
  m: BackupModuleStatus;
  repo: string | null;
  busy: boolean;
  locked: boolean;
  onToggle: (on: boolean) => void;
  onSync: () => void;
  onRefresh: () => void;
}) {
  const state = repo || m.state === "conflicts" ? m.state : "idle"; // disconnected: the last result is stale
  const tone = state === "error" ? "danger-text" : state === "conflicts" ? "warn-text" : state === "synced" ? "" : "muted";
  const summary = moduleSummary(m, undefined, !!repo);
  return (
    <div className={`backup-module${m.available ? "" : " unavailable"}`} role="listitem" data-testid={`backup-module-${m.id}`}>
      <button
        className="switch-row"
        role="switch"
        aria-checked={m.available && m.enabled}
        aria-label={`Sync ${m.label}`}
        disabled={!m.available}
        onClick={() => onToggle(!m.enabled)}
        title={m.available ? (m.enabled ? "On: included in “Sync all now”" : "Off: skipped by “Sync all now”") : "Coming in a later version of BRAIN2"}
      >
        <span className={`toggle small${m.available && m.enabled ? " on" : ""}`}><span /></span>
      </button>
      <div className="backup-module-info">
        <div className="backup-module-title">
          <strong>{m.label}</strong>
          <code className="backup-module-branch">{m.branch}</code>
        </div>
        <div className={`small backup-module-status ${tone}`} data-testid={`backup-status-${m.id}`} title={m.error ?? undefined} aria-live="polite">
          {m.state === "conflicts" ? (
            <button className="link-button" onClick={() => openConflicts(m, onRefresh)}>
              <Icon name="warning" size={15} /> {summary} — resolve
            </button>
          ) : (
            <>
              {state === "error" && <Icon name="error" size={15} />}
              {state === "synced" && <Icon name="check_circle" size={15} className="ok-text" />}
              <span>{summary}</span>
            </>
          )}
        </div>
      </div>
      {m.available && (
        <div className="backup-module-actions">
          {(m.state === "error" || m.workdir) && (
            <button className="btn btn-small" title="Show this module's sync terminal" aria-label={`Show the ${m.label} sync terminal`} onClick={() => showTerminal(m).catch(reportError)}>
              <Icon name="terminal" size={16} />
            </button>
          )}
          <button className="btn btn-small" disabled={!repo || locked} onClick={onSync} data-testid={`backup-sync-${m.id}`}
            title={repo ? `Sync ${m.label} with ${m.branch} now` : "Connect a backup repository first"} aria-label={`Sync ${m.label} now`}>
            <Icon name="sync" size={16} className={busy ? "spin" : ""} /> {busy ? "Syncing…" : "Sync now"}
          </button>
        </div>
      )}
    </div>
  );
}

export function BackupRepoSection() {
  const vaults = useApp((s) => s.vaults);
  const settings = useApp((s) => s.settings) as unknown as Record<string, unknown>;
  const storedRepo = typeof settings[REPO_KEY] === "string" ? (settings[REPO_KEY] as string) : "";
  const toggles = settings[MODULES_KEY];
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [value, setValue] = useState(storedRepo);
  const [msg, setMsg] = useState<Msg>(null);
  const [checking, setChecking] = useState(false);
  const [syncing, setSyncing] = useState<string | null>(null); // module id, or "all"

  const [loadError, setLoadError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    backupApi.status()
      .then((s) => { setStatus(s); setLoadError(null); })
      .catch((e) => { setStatus(null); setLoadError(firstLine(e instanceof Error ? e.message : String(e))); });
  }, []);
  useEffect(refresh, [refresh, storedRepo, toggles]);
  const repo = status?.repo ?? (storedRepo || null);
  useEffect(() => setValue(repo ?? ""), [repo]);

  const suggestion = suggestedRepo(vaults);
  const trimmed = value.trim();
  const action = !repo ? (trimmed ? "connect" : "none") : !trimmed ? "none" : trimmed === repo ? "none" : "change";

  const attach = async (url: string | null) => {
    setChecking(true);
    setMsg(null);
    try {
      if (url) await showTerminal({ id: "configs", label: "Backup", workdir: null }).catch(() => undefined);
      const r = await backupApi.setRepo(url);
      await useApp.getState().loadSettings();
      if (!url) setMsg({ ok: true, text: "The modules no longer sync. The repository and the local clones are untouched." });
      else {
        const parts = [r.empty ? "The repository is empty: the first sync creates the module branches." : "Repository reachable."];
        if (r.existing?.length) parts.push(`It already has backups of: ${r.existing.join(", ")} (the first sync brings them in).`);
        if (r.shared_with?.length) parts.push(`Shared with vault${r.shared_with.length === 1 ? "" : "s"} ${r.shared_with.map((v) => v.name).join(", ")}; every one keeps its own branch.`);
        setMsg({ ok: true, text: parts.join(" ") });
      }
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: firstLine(e instanceof Error ? e.message : String(e)) });
    } finally {
      setChecking(false);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog(
      "Stop syncing modules?",
      "BRAIN2 stops syncing settings and the other modules to this repository. Nothing is deleted, here or in the repository.",
      { okLabel: "Disconnect", danger: true },
    );
    if (ok) await attach(null);
  };

  const toggle = async (id: string, on: boolean) => {
    try {
      await api.putSettings({ [MODULES_KEY]: setModuleToggle(toggles, id, on) });
      await useApp.getState().loadSettings();
    } catch (e) {
      reportError(e);
    }
  };

  const sync = async (module?: string) => {
    setSyncing(module ?? "all");
    setMsg(null);
    try {
      const r = await backupApi.sync(module);
      setStatus(r);
      const t = syncToast(r);
      useApp.getState().toast(t.text, t.error ? "error" : "info");
      const conflicted = r.modules.find((m) => r.results[m.id]?.state === "conflicts");
      if (conflicted) openConflicts(conflicted, refresh);
    } catch (e) {
      setMsg({ ok: false, text: firstLine(e instanceof Error ? e.message : String(e)) });
    } finally {
      setSyncing(null);
    }
  };

  const modules = status?.modules ?? [];
  const anyOn = modules.some((m) => m.available && moduleEnabled(toggles, m.id));
  return (
    <div className="backup-repo" data-testid="backup-repo-section">
      <div className="setting-row backup-repo-row">
        <div className="setting-info">
          <div className="setting-title">Backup repository</div>
          <div className="setting-description">
            A Git repository (GitHub, GitLab, any HTTPS or SSH remote) where BRAIN2 keeps your settings and modules. Each module
            syncs to its own branch, <code>brain2-&lt;module&gt;/main</code>, so it can be the same repository as your vaults:
            vault branches and <code>main</code> are never touched. Passwords and tokens are never pushed.
          </div>
        </div>
      </div>
      <div className="row backup-repo-input">
        <input
          className="input"
          placeholder="https://github.com/you/brain2-backup.git"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label="Backup repository URL"
          spellCheck={false}
          data-testid="backup-repo-url"
          onKeyDown={(e) => e.key === "Enter" && action !== "none" && attach(trimmed)}
        />
        <button className="btn" disabled={checking || action === "none"} onClick={() => attach(trimmed)} data-testid="backup-repo-connect"
          title="Checks the repository with git ls-remote">
          <Icon name={action === "change" ? "swap_horiz" : "link"} size={16} /> {checking ? "Checking…" : action === "change" ? "Change" : "Connect"}
        </button>
        {repo && (
          <button className="btn" disabled={checking} onClick={remove} title="Stop syncing modules; nothing is deleted">
            <Icon name="link_off" size={16} /> Disconnect
          </button>
        )}
      </div>
      {!repo && !trimmed && suggestion && (
        <div className="small muted backup-repo-suggest">
          <Icon name="lightbulb" size={15} /> Use your vault repository?{" "}
          <button className="link-button" onClick={() => setValue(suggestion)} data-testid="backup-repo-suggest"><code>{suggestion}</code></button>
        </div>
      )}
      {repo && !!status?.shared_with.length && (
        <div className="small muted backup-repo-suggest">
          <Icon name="share" size={15} /> Shared with vault{status.shared_with.length === 1 ? "" : "s"} {status.shared_with.map((v) => v.name).join(", ")}
        </div>
      )}
      {msg && (
        <div className={`small backup-repo-msg ${msg.ok ? "ok-text" : "danger-text"}`} role={msg.ok ? "status" : "alert"} data-testid="backup-repo-msg">
          <Icon name={msg.ok ? "check_circle" : "error"} size={16} /> <span>{msg.text}</span>
        </div>
      )}
      <div className="backup-modules-head">
        <span className="setting-title">Modules</span>
        {!repo && status && <span className="small muted backup-modules-hint">Connect a repository to start syncing</span>}
        <button className="btn btn-small" disabled={!repo || !anyOn || !!syncing} onClick={() => sync()} data-testid="backup-sync-all"
          title={!repo ? "Connect a backup repository first" : !anyOn ? "Turn on at least one module" : "Sync every module that is on"}>
          <Icon name="sync" size={16} className={syncing === "all" ? "spin" : ""} /> {syncing === "all" ? "Syncing…" : "Sync all now"}
        </button>
      </div>
      <div className="backup-modules" role="list" aria-label="Backup modules">
        {modules.map((m) => (
          <ModuleRow
            key={m.id}
            m={{ ...m, enabled: moduleEnabled(toggles, m.id) }}
            repo={repo}
            busy={syncing === m.id || (syncing === "all" && m.available && moduleEnabled(toggles, m.id))}
            locked={!!syncing}
            onToggle={(on) => toggle(m.id, on)}
            onSync={() => sync(m.id)}
            onRefresh={refresh}
          />
        ))}
        {!status && (
          <div className={`backup-module small ${loadError ? "danger-text" : "muted"}`} role="listitem">
            {loadError ? <><Icon name="error" size={15} /> Could not read the backup status: {loadError}</> : "Loading…"}
          </div>
        )}
      </div>
    </div>
  );
}
