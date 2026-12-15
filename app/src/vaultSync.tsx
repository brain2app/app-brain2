// Vault ⇄ git sync: start a sync (visible in the vault's terminal tab), resolve conflicts, settings UI.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { Icon, UserIcon } from "./components/Icon";
import { Modal } from "./components/Modal";
import { VaultReposPicker } from "./views/VaultRepos";
import { api } from "./lib/api";
import { backupApi, conflictChoicesFor } from "./lib/backupSync";
import { bridge } from "./lib/bridge";
import type { Conflict, GitSigning, VaultGitStatus } from "./lib/repoTypes";
import type { Vault } from "./lib/types";
import { flushSaves } from "./lib/editorRegistry";
import { attachMessage, branchTakenBy, otherVaultBranches, repoAction, syncSummary } from "./lib/vaultBranches";
import { confirmDialog, reportError, useApp, useWorkspace } from "./store";
import { useTerminals } from "./terminal/store";
import { type AutoSync, autoSyncOf, dueVaults, syncLockOn, withAutoSync } from "./lib/idleSync";

export interface BackupConflictTarget {
  module: string;
  label: string;
  workdir?: string | null;
  onDone?: () => void;
}

interface SyncState {
  busy: Record<string, boolean>;
  /** ``backup`` set: conflicts of a Sync & Backup module (its private clone), not of a vault. */
  conflicts: { vaultId: string; items: Conflict[]; backup?: BackupConflictTarget } | null;
  set(p: Partial<SyncState>): void;
}

export const useVaultSync = create<SyncState>((set) => ({
  busy: {},
  conflicts: null,
  set: (p) => set(p),
}));

function setBusy(id: string, v: boolean) {
  const s = useVaultSync.getState();
  s.set({ busy: { ...s.busy, [id]: v } });
}

async function showSyncTerminal(vault: Vault) {
  await useTerminals.getState().showKey(`vault:${vault.id}`, `Sync · ${vault.name}`, vault.path);
}

/** "Visible sync": show the vault's terminal while syncing. Otherwise git runs out of sight. */
export function isVisibleSync(vaultId: string) {
  return (useApp.getState().settings.visibleSyncVaults ?? []).includes(vaultId);
}

function setVisibleSync(vaultId: string, on: boolean) {
  const app = useApp.getState();
  const list = (app.settings.visibleSyncVaults ?? []).filter((id) => id !== vaultId);
  app.updateSettings({ visibleSyncVaults: on ? [...list, vaultId] : list });
}

// A background sync that runs this long is probably waiting for input (a password prompt): show it.
const REVEAL_AFTER_MS = 20_000;

/** Vaults sync with git, Notion, or both. */
export function canSync(vault: Vault | undefined) {
  return !!(vault?.connections?.git?.length || vault?.connections?.notion?.length);
}

async function startNotionSync(vault: Vault) {
  const app = useApp.getState();
  setBusy(vault.id, true);
  try {
    await flushSaves();
    await api.syncNotion(vault.id);
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await api.notionStatus(vault.id);
      if (st.state === "running") continue;
      if (st.state === "error") throw new Error(st.error || "Notion sync failed");
      const parts = [
        st.created ? `${st.created} new` : "",
        st.updated ? `${st.updated} updated` : "",
        st.conflicts ? `${st.conflicts} changed on both sides (saved as “(Notion)” copies)` : "",
      ].filter(Boolean);
      app.toast(`${vault.name}: ${parts.length ? parts.join(", ") : "up to date with Notion"}`);
      break;
    }
  } catch (e) {
    reportError(e);
  } finally {
    setBusy(vault.id, false);
    if (useWorkspace.getState().vaultId === vault.id) useWorkspace.getState().refresh().catch(() => undefined);
  }
}

export type SyncOutcome = "ok" | "conflicts" | "error" | "skipped";

/** ``quiet``: an automatic sync (idle auto-sync) — no toast when it worked; conflicts and errors still show. */
export async function startVaultSync(vaultId: string, opts: { quiet?: boolean } = {}): Promise<SyncOutcome> {
  const app = useApp.getState();
  const vault = app.vaults.find((v) => v.id === vaultId);
  if (!vault) return "skipped";
  if (useVaultSync.getState().busy[vaultId]) return "skipped";
  if (vault.connections?.notion?.length && !vault.connections?.git?.length) {
    await startNotionSync(vault);
    return "ok";
  }
  setBusy(vaultId, true);
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Unsaved edits must reach the disk before git looks at the folder.
    await flushSaves();
    const visible = isVisibleSync(vaultId);
    if (visible) await showSyncTerminal(vault);
    else
      revealTimer = setTimeout(() => {
        app.toast(`${vault.name}: sync is taking a while — showing its terminal`);
        showSyncTerminal(vault).catch(() => undefined);
      }, REVEAL_AFTER_MS);
    const r = await api.syncVault(vaultId);
    if (r.state === "conflicts") {
      useVaultSync.getState().set({ conflicts: { vaultId, items: r.conflicts ?? [] } });
      return "conflicts";
    }
    if (!opts.quiet) app.toast(r.pushed ? `${vault.name}: synced and pushed` : `${vault.name}: up to date`);
    return "ok";
  } catch (e) {
    reportError(e);
    if (!isVisibleSync(vaultId)) showSyncTerminal(vault).catch(() => undefined); // show what went wrong
    return "error";
  } finally {
    clearTimeout(revealTimer);
    setBusy(vaultId, false);
    if (useWorkspace.getState().vaultId === vaultId) useWorkspace.getState().refresh().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------- editing paused while syncing
export function setSyncLock(vaultId: string, on: boolean) {
  const app = useApp.getState();
  app.updateSettings({ syncLock: { ...app.settings.syncLock, [vaultId]: on } });
}

/** True while this vault syncs and its edits are paused. */
export function useSyncLocked(vaultId: string | null | undefined): boolean {
  const busy = useVaultSync((s) => !!vaultId && !!s.busy[vaultId]);
  const on = useApp((s) => !!vaultId && syncLockOn(s.settings.syncLock, vaultId));
  return busy && on;
}

const LOCKED_AREAS = ".main-content, .vault-sidebar";
const BLOCKED_EVENTS = ["keydown", "keypress", "beforeinput", "paste", "cut", "drop", "dragover"] as const;

/** While the vault syncs: notes and the file list can't be changed (the terminal stays usable, a sync may
 *  ask for a password there). Pointer input is blocked with CSS (.app.sync-locked), keys and paste here. */
export function SyncLock({ vaultId }: { vaultId: string | null | undefined }) {
  const locked = useSyncLocked(vaultId);
  const name = useApp((s) => s.vaults.find((v) => v.id === vaultId)?.name ?? "Vault");
  useEffect(() => {
    if (!locked) return;
    // The note you were typing in gets its focus back when the sync is over.
    const active = document.activeElement as HTMLElement | null;
    const refocus = active?.closest(LOCKED_AREAS) ? active : null;
    refocus?.blur();
    const block = (e: Event) => {
      const t = e.target as Element | null;
      if (t?.closest?.(".terminal-panel, .modal, .dialog, .menu")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    for (const type of BLOCKED_EVENTS) window.addEventListener(type, block, true);
    return () => {
      for (const type of BLOCKED_EVENTS) window.removeEventListener(type, block, true);
      if (refocus?.isConnected && (!document.activeElement || document.activeElement === document.body)) refocus.focus();
    };
  }, [locked]);
  if (!locked) return null;
  return (
    <div className="sync-lock-banner" role="status">
      <Icon name="sync" size={16} className="spin" />
      Syncing {name} — editing is paused until it finishes
    </div>
  );
}

// ---------------------------------------------------------------------------- idle auto-sync
const ACTIVITY_KEY = "brain2.lastActivity"; // shared by every BRAIN2 window (same origin)
const AUTOSYNC_KEY = "brain2.autoSync.state";
const ACTIVITY_EVENTS = ["keydown", "mousedown", "pointermove", "wheel", "touchstart"] as const;

interface AutoSyncState {
  last: Record<string, number>; // last automatic sync (attempt) per vault
  failed: Record<string, number>; // last failed one: not retried until the user is back
}

function readJson<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "") as T) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Vault auto-sync while BRAIN2 is not used (Settings › Vaults, sidebar switch). Mount once per window. */
export function useIdleAutoSync() {
  useEffect(() => {
    let lastWrite = 0;
    const mark = (e: Event) => {
      // Chromium fires a pointermove without movement when the page changes under a still mouse (a toast,
      // a refresh): that is not the user.
      if (e.type === "pointermove" && !(e as PointerEvent).movementX && !(e as PointerEvent).movementY) return;
      const now = Date.now();
      if (now - lastWrite < 5000) return;
      lastWrite = now;
      localStorage.setItem(ACTIVITY_KEY, String(now));
      window.brain2?.reportActivity?.(); // the main process syncs on its own once no window is left
    };
    localStorage.setItem(ACTIVITY_KEY, String(Date.now()));
    for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, mark, { passive: true, capture: true });
    const tick = () => {
      const now = Date.now();
      const lastActivity = Number(localStorage.getItem(ACTIVITY_KEY)) || now;
      const state = readJson<AutoSyncState>(AUTOSYNC_KEY, { last: {}, failed: {} });
      const conflicts = useVaultSync.getState().conflicts;
      const busy = { ...useVaultSync.getState().busy };
      for (const [id, at] of Object.entries(state.failed ?? {})) if (at > lastActivity) busy[id] = true;
      if (conflicts) busy[conflicts.vaultId] = true;
      const due = dueVaults({
        now, lastActivity, busy,
        vaults: useApp.getState().vaults,
        autoSync: useApp.getState().settings.autoSync,
        lastSync: state.last ?? {},
      });
      for (const id of due) {
        // Claim the run first, so other BRAIN2 windows don't start the same sync.
        const fresh = readJson<AutoSyncState>(AUTOSYNC_KEY, { last: {}, failed: {} });
        fresh.last = { ...(fresh.last ?? {}), [id]: now };
        localStorage.setItem(AUTOSYNC_KEY, JSON.stringify(fresh));
        startVaultSync(id, { quiet: true }).then((outcome) => {
          const after = readJson<AutoSyncState>(AUTOSYNC_KEY, { last: {}, failed: {} });
          const failed = { ...(after.failed ?? {}) };
          if (outcome === "error") failed[id] = Date.now();
          else delete failed[id];
          localStorage.setItem(AUTOSYNC_KEY, JSON.stringify({ ...after, failed }));
        });
      }
    };
    const timer = window.setInterval(tick, 15_000);
    return () => {
      window.clearInterval(timer);
      for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, mark, { capture: true });
    };
  }, []);
}

/** Turn a vault's idle auto-sync on or off (sidebar switch, settings). */
export function setAutoSync(vaultId: string, patch: Partial<AutoSync>) {
  const app = useApp.getState();
  app.updateSettings({ autoSync: withAutoSync(app.settings.autoSync, vaultId, patch) });
}

// ---------------------------------------------------------------------------- conflicts
const CHOICES: { id: string; label: string; icon: string; hint: string }[] = [
  { id: "mine", label: "Keep mine", icon: "person", hint: "Use your version of the file" },
  { id: "theirs", label: "Keep theirs", icon: "group", hint: "Use the version from the repository" },
  { id: "both", label: "Keep both", icon: "join", hint: "Merge both versions line by line (no markers)" },
  { id: "manual", label: "I edited it", icon: "edit", hint: "Open the file, fix the <<<<<<< markers, then continue" },
];

export function SyncConflictDialog() {
  const conflicts = useVaultSync((s) => s.conflicts);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [busy, setBusyLocal] = useState(false);
  useEffect(() => {
    if (conflicts) {
      // Markdown merges cleanly line by line: default to keeping both sides.
      setChoices(Object.fromEntries(conflicts.items.map((c) => [c.path, c.mine_deleted || c.theirs_deleted || (conflicts.backup && !conflictChoicesFor(c.path).includes("both")) ? "theirs" : "both"])));
    }
  }, [conflicts]);
  if (!conflicts) return null;
  const backup = conflicts.backup;
  const vault = useApp.getState().vaults.find((v) => v.id === conflicts.vaultId);
  const name = backup ? backup.label : vault?.name;
  const close = () => {
    useVaultSync.getState().set({ conflicts: null });
    backup?.onDone?.();
  };

  const apply = async () => {
    setBusyLocal(true);
    try {
      const r = backup ? await backupApi.resolve(backup.module, choices) : await api.resolveVault(conflicts.vaultId, choices);
      if (r.state === "conflicts") {
        useVaultSync.getState().set({ conflicts: { ...conflicts, items: r.conflicts ?? [] } });
      } else {
        close();
        useApp.getState().toast(`${name ?? "Vault"}: conflicts resolved and synced`);
        if (!backup) useWorkspace.getState().refresh().catch(() => undefined);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setBusyLocal(false);
    }
  };
  const abort = async () => {
    setBusyLocal(true);
    try {
      if (backup) await backupApi.abort(backup.module);
      else await api.abortVaultSync(conflicts.vaultId);
      close();
      useApp.getState().toast("Sync canceled — your edits are untouched");
      if (!backup) useWorkspace.getState().refresh().catch(() => undefined);
    } catch (e) {
      reportError(e);
    } finally {
      setBusyLocal(false);
    }
  };
  const open = (path: string) => {
    if (backup) {
      if (backup.workdir) bridge.openPath(`${backup.workdir}/${path}`).catch(() => undefined);
      return;
    }
    if (useWorkspace.getState().vaultId === conflicts.vaultId) useWorkspace.getState().openFile(path, { newTab: true });
    else useApp.getState().navigate({ module: "vault", vaultId: conflicts.vaultId });
  };

  return (
    <Modal
      title={<><Icon name="warning" size={20} /> Sync conflicts — {name}</>}
      onClose={close}
      className="modal-medium conflict-dialog"
      footer={
        <>
          <button className="btn" disabled={busy} onClick={abort}><Icon name="undo" size={18} /> Cancel sync</button>
          <button className="btn btn-primary" disabled={busy} onClick={apply}><Icon name="sync" size={18} /> Resolve and sync</button>
        </>
      }
    >
      <p className="muted small">
        {backup
          ? <>Another computer changed the same {backup.module === "configs" ? "settings" : "items"} since your last sync. Choose what to keep for each file{backup.module === "configs" ? <>: “Keep mine” and “Keep theirs” only decide the settings both computers changed, every other setting is still merged</> : null}. “Cancel sync” leaves this computer exactly as it was.</>
          : <>Someone else changed the same parts of {conflicts.items.length === 1 ? "this file" : "these files"} since your last sync.
        Choose what to keep for each one. “Cancel sync” leaves your files exactly as they were.</>}
      </p>
      <div className="conflict-list">
        {conflicts.items.map((c) => (
          <div key={c.path} className="conflict-row">
            <button className="conflict-path link-button" title={backup ? "Open the file in its default app" : "Open the file"} onClick={() => open(c.path)}>
              <Icon name="description" size={18} /> {c.path}
              {c.mine_deleted && <span className="kind-badge">you deleted it</span>}
              {c.theirs_deleted && <span className="kind-badge">deleted remotely</span>}
            </button>
            <div className="segmented small">
              {CHOICES.filter((ch) => !backup || conflictChoicesFor(c.path).includes(ch.id)).map((ch) => (
                <button key={ch.id} title={ch.hint} aria-pressed={choices[c.path] === ch.id} className={choices[c.path] === ch.id ? "active" : ""} onClick={() => setChoices({ ...choices, [c.path]: ch.id })}>
                  <Icon name={ch.icon} size={15} /> {ch.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------- settings section
function VaultGitRow({ vault }: { vault: Vault }) {
  const url = vault.connections?.git?.[0] ?? "";
  const [value, setValue] = useState(url);
  const [status, setStatus] = useState<VaultGitStatus | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [others, setOthers] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const busy = useVaultSync((s) => !!s.busy[vault.id]);
  const visible = useApp((s) => (s.settings.visibleSyncVaults ?? []).includes(vault.id));
  const action = repoAction(url, value);
  const branch = status?.sync_branch ?? vault.connections?.git_branch?.[0];

  useEffect(() => setValue(url), [url]);
  // Once a sync starts, the connect message and the branch picker are stale.
  useEffect(() => {
    if (busy) {
      setOthers([]);
      setMsg(null);
    }
  }, [busy]);
  useEffect(() => {
    api.vaultGit(vault.id).then(setStatus).catch(() => setStatus(null));
  }, [vault.id, url, busy, vault.connections?.git_branch?.[0]]);

  const attach = async (next: string | null, pick?: string) => {
    setMsg(null);
    setChecking(true);
    try {
      if (next && isVisibleSync(vault.id)) await showSyncTerminal(vault);
      const r = await api.attachVaultGit(vault.id, next, pick);
      await useApp.getState().loadVaults();
      setOthers(next && !r.branch_exists ? otherVaultBranches(r.branches, r.branch, r.used_branches) : []);
      setMsg({ ok: true, text: attachMessage(r) });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setChecking(false);
    }
  };

  const apply = async () => {
    if (action === "none") return;
    if (action === "detach") return detach();
    if (action === "change") {
      const owner = branchTakenBy(useApp.getState().vaults, vault.id, value.trim(), branch);
      const ok = await confirmDialog(
        `Change ${vault.name}'s repository?`,
        owner
          ? `The vault “${owner.name}” on this computer already syncs ${branch} to ${value.trim()}, so ${vault.name} moves to a new branch of its own there. Nothing is deleted from the old repository.`
          : `The next sync pushes ${branch ?? "the vault's branch"} to ${value.trim()}. Nothing is deleted from the old repository.`,
        { okLabel: "Change repository" },
      );
      if (!ok) return;
    }
    await attach(value.trim());
  };

  const detach = async () => {
    const ok = await confirmDialog(
      `Detach ${vault.name} from Git sync?`,
      "The vault stops syncing. Its files and Git history stay on this computer, and the repository is not changed.",
      { okLabel: "Detach", danger: true },
    );
    if (ok) await attach(null);
  };

  return (
    <div className="vault-git-row">
      <div className="vault-git-head">
        <UserIcon value={vault.icon} fallback="inventory_2" size={20} />
        <div className="vault-git-title">
          <strong>{vault.name}</strong>
          <span className="muted tiny path">{vault.path}</span>
        </div>
        {url && (
          <button className="btn btn-small" disabled={busy} onClick={() => startVaultSync(vault.id)}>
            <Icon name="sync" size={16} className={busy ? "spin" : ""} /> {busy ? "Syncing…" : "Sync now"}
          </button>
        )}
      </div>
      <div className="kv vault-git-info">
        <span>Repository</span>
        {url ? <code>{url}</code> : <em className="muted">Not synced</em>}
        <span>Branch</span>
        {branch ? (
          <code title="Each vault syncs to its own branch, so several vaults can share one repository">{branch}</code>
        ) : (
          <em className="muted">{url ? "Set on the next sync" : "Chosen when you connect a repository"}</em>
        )}
        {url && status && (
          <>
            <span>Last sync</span>
            {status.state === "conflicts" ? (
              <button className="link-button danger-text" onClick={() => useVaultSync.getState().set({ conflicts: { vaultId: vault.id, items: status.conflicts } })}>
                {syncSummary(status)} — resolve
              </button>
            ) : (
              <span className={`vault-git-status${status.migration_pending || status.interrupted ? " warn-text" : ""}`}>{syncSummary(status)}</span>
            )}
          </>
        )}
      </div>
      <div className="row">
        <input
          className="input"
          placeholder="https://github.com/you/notes.git"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label={`Git repository URL for ${vault.name}`}
          spellCheck={false}
          onKeyDown={(e) => e.key === "Enter" && apply()}
        />
        <button className="btn" disabled={checking || action === "none" || action === "detach"} onClick={apply}
          title="Checks the repository with git ls-remote">
          <Icon name={action === "change" ? "swap_horiz" : "link"} size={16} /> {checking ? "Checking…" : action === "change" ? "Change" : "Connect"}
        </button>
        {url && (
          <button className="btn" disabled={checking} onClick={detach} title="Stop syncing; keep the files and history">
            <Icon name="link_off" size={16} /> Detach
          </button>
        )}
      </div>
      {others.length > 0 && (
        <div className="row vault-git-pick">
          <span className="muted small">This repository already has other vault branches. Use one of them instead?</span>
          <select className="select" value="" aria-label="Vault branch to sync with" disabled={checking} onChange={(e) => e.target.value && attach(url || value.trim(), e.target.value)}>
            <option value="">Keep {branch ?? "this vault's branch"}</option>
            {others.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        </div>
      )}
      <button className="switch-row" role="switch" aria-checked={visible} onClick={() => setVisibleSync(vault.id, !visible)}
        title="Show the vault's terminal while it syncs. Off: Git runs in the background.">
        <span className={`toggle small${visible ? " on" : ""}`}><span /></span>
        Visible sync
      </button>
      {url && <AutoSyncRow vaultId={vault.id} />}
      {url && <SyncLockRow vaultId={vault.id} />}
      {msg && <div className={`muted small ${msg.ok ? "ok-text" : "danger-text"}`}>{msg.text}</div>}
      <VaultReposPicker vaultId={vault.id} />
    </div>
  );
}

/** Settings › Vaults: sync the vault on its own when BRAIN2 was not used for a while. */
function AutoSyncRow({ vaultId }: { vaultId: string }) {
  const on = useApp((s) => autoSyncOf(s.settings.autoSync, vaultId).on);
  const idleMinutes = useApp((s) => autoSyncOf(s.settings.autoSync, vaultId).idleMinutes);
  const cfg = { on, idleMinutes };
  const [minutes, setMinutes] = useState(String(cfg.idleMinutes));
  useEffect(() => setMinutes(String(cfg.idleMinutes)), [cfg.idleMinutes]);
  const commit = () => setAutoSync(vaultId, { idleMinutes: Number(minutes) });
  return (
    <div className="row vault-autosync">
      <button className="switch-row" role="switch" aria-checked={cfg.on} onClick={() => setAutoSync(vaultId, { on: !cfg.on })}
        title="Save, commit and push the vault to its repository when you are away; also switchable from the sidebar">
        <span className={`toggle small${cfg.on ? " on" : ""}`}><span /></span>
        Auto-sync when idle
      </button>
      <label className="muted small vault-autosync-minutes">
        after
        <input className="input input-small" type="number" min={1} max={1440} value={minutes} disabled={!cfg.on}
          aria-label="Minutes without using BRAIN2 before the vault syncs"
          onChange={(e) => setMinutes(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
        minutes without using BRAIN2
      </label>
    </div>
  );
}

function SyncLockRow({ vaultId }: { vaultId: string }) {
  const on = useApp((s) => syncLockOn(s.settings.syncLock, vaultId));
  return (
    <div className="row vault-autosync">
      <button className="switch-row" role="switch" aria-checked={on} onClick={() => setSyncLock(vaultId, !on)}
        title="While the vault syncs, notes and files can't be changed, so nothing is edited half-way through a sync">
        <span className={`toggle small${on ? " on" : ""}`}><span /></span>
        Pause editing while syncing
      </button>
    </div>
  );
}

/** Commit signing: keep the SSH key's passphrase in BRAIN2's secret store so syncs never ask for it. */
function SigningRow() {
  const [info, setInfo] = useState<GitSigning | null>(null);
  const [editing, setEditing] = useState(false);
  const [pass, setPass] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.gitSigning().then(setInfo).catch(() => setInfo(null));
  }, []);
  if (!info?.enabled || !info.key || !info.encrypted) return null;

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      setInfo(await api.rememberSigningPassphrase(pass));
      setEditing(false);
      setMsg({ ok: true, text: `Saved in ${info.store}. Syncs won't ask for it again.` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setPass("");
      setSaving(false);
    }
  };
  const forget = async () => {
    setMsg(null);
    setInfo(await api.forgetSigningPassphrase());
  };

  return (
    <div className="vault-git-row">
      <div className="vault-git-head">
        <Icon name="key" size={20} />
        <div className="vault-git-title">
          <strong>Commit signing key</strong>
          <span className="muted tiny path">{info.key}</span>
        </div>
        {info.remembered ? (
          <>
            <span className="muted small ok-text"><Icon name="check" size={14} /> Passphrase in {info.store}</span>
            <button className="btn btn-small" onClick={forget}>Forget</button>
          </>
        ) : (
          !editing && info.supported && (
            <button className="btn btn-small" onClick={() => setEditing(true)}>Remember passphrase…</button>
          )
        )}
      </div>
      {!info.remembered && !editing && (
        <div className="muted small">
          {info.supported
            ? "Git signs every commit with this key, so each sync asks for its passphrase. Save it in BRAIN2 to stop that."
            : "Git signs every commit with this key. No system keychain is available, so the terminal will ask for the passphrase."}
        </div>
      )}
      {editing && (
        <div className="row">
          <input
            className="input"
            type="password"
            autoFocus
            placeholder="Key passphrase"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && pass) save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <button className="btn" disabled={!pass || saving} onClick={save}>{saving ? "Checking…" : "Save"}</button>
          <button className="btn" onClick={() => { setEditing(false); setPass(""); }}>Cancel</button>
        </div>
      )}
      {msg && <div className={`muted small ${msg.ok ? "ok-text" : "danger-text"}`}>{msg.text}</div>}
    </div>
  );
}

export function VaultSettingsSection() {
  const vaults = useApp((s) => s.vaults);
  return (
    <>
      <h2>Vaults</h2>
      <p className="muted small">
        Connect a vault to a Git repository (GitHub, GitLab, Azure DevOps, any HTTPS or SSH remote) to sync it between machines
        and people. Each vault syncs to its own branch, <code>brain2-vaults/&lt;vault&gt;/main</code>, so several vaults can share one
        repository, or each can use a different one. Other branches, <code>main</code> included, are never touched.
      </p>
      <p className="muted small">
        A sync commits your changes on a short-lived work branch, merges everybody else's work from the vault branch, squash-merges
        into it and pushes. It runs in the vault's terminal tab with your own Git credentials; BRAIN2's local index
        (<code>.brain2/</code>) is not synced. Tick the repos each vault should list at the bottom of its tree view; they are never
        part of the vault's sync.
      </p>
      <SigningRow />
      {vaults.map((v) => <VaultGitRow key={v.id} vault={v} />)}
      {!vaults.length && <div className="empty small">No vaults yet.</div>}
    </>
  );
}
