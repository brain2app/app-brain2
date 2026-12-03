// Vault ⇄ git sync: start a sync (visible in the vault's terminal tab), resolve conflicts, settings UI.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { Icon, UserIcon } from "./components/Icon";
import { Modal } from "./components/Modal";
import { VaultReposPicker } from "./views/VaultRepos";
import { api } from "./lib/api";
import type { Conflict, GitSigning, VaultGitStatus } from "./lib/repoTypes";
import type { Vault } from "./lib/types";
import { flushSaves } from "./lib/editorRegistry";
import { reportError, useApp, useWorkspace } from "./store";
import { useTerminals } from "./terminal/store";

interface SyncState {
  busy: Record<string, boolean>;
  conflicts: { vaultId: string; items: Conflict[] } | null;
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

export async function startVaultSync(vaultId: string) {
  const app = useApp.getState();
  const vault = app.vaults.find((v) => v.id === vaultId);
  if (!vault) return;
  if (useVaultSync.getState().busy[vaultId]) return;
  if (vault.connections?.notion?.length && !vault.connections?.git?.length) return startNotionSync(vault);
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
    } else {
      app.toast(r.pushed ? `${vault.name}: synced and pushed` : `${vault.name}: up to date`);
    }
  } catch (e) {
    reportError(e);
    if (!isVisibleSync(vaultId)) showSyncTerminal(vault).catch(() => undefined); // show what went wrong
  } finally {
    clearTimeout(revealTimer);
    setBusy(vaultId, false);
    if (useWorkspace.getState().vaultId === vaultId) useWorkspace.getState().refresh().catch(() => undefined);
  }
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
      setChoices(Object.fromEntries(conflicts.items.map((c) => [c.path, c.mine_deleted || c.theirs_deleted ? "theirs" : "both"])));
    }
  }, [conflicts]);
  if (!conflicts) return null;
  const vault = useApp.getState().vaults.find((v) => v.id === conflicts.vaultId);
  const close = () => useVaultSync.getState().set({ conflicts: null });

  const apply = async () => {
    setBusyLocal(true);
    try {
      const r = await api.resolveVault(conflicts.vaultId, choices);
      if (r.state === "conflicts") {
        useVaultSync.getState().set({ conflicts: { vaultId: conflicts.vaultId, items: r.conflicts ?? [] } });
      } else {
        close();
        useApp.getState().toast(`${vault?.name ?? "Vault"}: conflicts resolved and synced`);
        useWorkspace.getState().refresh().catch(() => undefined);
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
      await api.abortVaultSync(conflicts.vaultId);
      close();
      useApp.getState().toast("Sync cancelled — your edits are untouched");
      useWorkspace.getState().refresh().catch(() => undefined);
    } catch (e) {
      reportError(e);
    } finally {
      setBusyLocal(false);
    }
  };
  const open = (path: string) => {
    if (useWorkspace.getState().vaultId === conflicts.vaultId) useWorkspace.getState().openFile(path, { newTab: true });
    else useApp.getState().navigate({ module: "vault", vaultId: conflicts.vaultId });
  };

  return (
    <Modal
      title={<><Icon name="warning" size={20} /> Sync conflicts — {vault?.name}</>}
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
        Someone else changed the same parts of {conflicts.items.length === 1 ? "this file" : "these files"} since your last sync.
        Choose what to keep for each one. “Cancel sync” leaves your files exactly as they were.
      </p>
      <div className="conflict-list">
        {conflicts.items.map((c) => (
          <div key={c.path} className="conflict-row">
            <button className="conflict-path link-button" title="Open the file" onClick={() => open(c.path)}>
              <Icon name="description" size={18} /> {c.path}
              {c.mine_deleted && <span className="kind-badge">you deleted it</span>}
              {c.theirs_deleted && <span className="kind-badge">deleted remotely</span>}
            </button>
            <div className="segmented small">
              {CHOICES.map((ch) => (
                <button key={ch.id} title={ch.hint} className={choices[c.path] === ch.id ? "active" : ""} onClick={() => setChoices({ ...choices, [c.path]: ch.id })}>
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
  const [checking, setChecking] = useState(false);
  const busy = useVaultSync((s) => !!s.busy[vault.id]);
  const visible = useApp((s) => (s.settings.visibleSyncVaults ?? []).includes(vault.id));

  useEffect(() => setValue(url), [url]);
  useEffect(() => {
    api.vaultGit(vault.id).then(setStatus).catch(() => setStatus(null));
  }, [vault.id, url, busy]);

  const connect = async () => {
    setMsg(null);
    setChecking(true);
    try {
      if (isVisibleSync(vault.id)) await showSyncTerminal(vault);
      const r = await api.attachVaultGit(vault.id, value.trim() || null);
      await useApp.getState().loadVaults();
      setMsg({
        ok: true,
        text: value.trim()
          ? r.empty
            ? "Connected. The repository is empty — the first sync creates its main branch."
            : "Connected. The repository has a main branch."
          : "Disconnected.",
      });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setChecking(false);
    }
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
            <Icon name="sync" size={16} className={busy ? "spin" : ""} /> {busy ? "Syncing…" : "Sync"}
          </button>
        )}
      </div>
      <div className="row">
        <input
          className="input"
          placeholder="https://github.com/you/notes.git"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && connect()}
        />
        <button className="btn" disabled={checking || value.trim() === url} onClick={connect}>
          <Icon name={value.trim() ? "link" : "link_off"} size={16} /> {checking ? "Checking…" : value.trim() ? "Connect" : "Disconnect"}
        </button>
      </div>
      <label className="check" title="Show the vault's terminal while it syncs. Off: git runs in the background.">
        <input type="checkbox" checked={visible} onChange={(e) => setVisibleSync(vault.id, e.target.checked)} />
        Visible sync
      </label>
      {msg && <div className={`muted small ${msg.ok ? "ok-text" : "danger-text"}`}>{msg.text}</div>}
      <VaultReposPicker vaultId={vault.id} />
      {status && url && (
        <div className="muted tiny vault-git-status">
          {status.state === "conflicts" ? (
            <button className="link-button danger-text" onClick={() => useVaultSync.getState().set({ conflicts: { vaultId: vault.id, items: status.conflicts } })}>
              {status.conflicts.length} conflict(s) waiting — resolve
            </button>
          ) : status.last_sync ? (
            <>Last synced state {new Date(status.last_sync).toLocaleString()} · {status.changes} local change(s)</>
          ) : (
            <>Never synced</>
          )}
        </div>
      )}
    </div>
  );
}

/** Commit signing: keep the SSH key's passphrase in the system keychain so syncs never ask for it. */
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
            ? "Git signs every commit with this key, so each sync asks for its passphrase. Save it in your system keychain to stop that."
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
      <h2>Vault settings</h2>
      <p className="muted small">
        Connect a vault to a git repository (GitHub, GitLab, Azure DevOps, any https or SSH remote with a <code>main</code> branch) to
        sync it between machines and people. Each sync commits your changes on a branch named after you and the date, merges
        everybody else's work from <code>main</code>, squash-merges into <code>main</code>, pushes, and deletes the branch. Everything runs
        in the vault's terminal tab with your own git credentials. BRAIN2's local index (<code>.brain2/</code>) is not synced.
        Tick the repos each vault should list at the bottom of its tree view; they are never part of the vault's sync.
      </p>
      <SigningRow />
      {vaults.map((v) => <VaultGitRow key={v.id} vault={v} />)}
      {!vaults.length && <div className="empty small">No vaults yet.</div>}
    </>
  );
}
