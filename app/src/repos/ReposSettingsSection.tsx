// Settings → Repos: every registered repository (name, path, branch, ahead/behind) with Sync and Remove.
// Remove only unregisters by default; deleting the folder is an explicit, unchecked option.
import { useEffect, useMemo, useState } from "react";
import { Icon, UserIcon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { Spinner } from "../components/Spinner";
import type { Repo } from "../lib/repoTypes";
import { reportError } from "../store";
import { RepoStatus } from "./ReposHome";
import { goToRepo, goToRepos, removeFromSettings, syncFromSettings } from "./settingsActions";
import {
  aheadBehindText, aheadBehindTitle, branchText, lossWarning, removeButtonLabel, reposTotalsText, sortRepos, syncBlocker,
  syncSummary,
} from "./settingsList";
import { useRepos } from "./store";
import "../styles/reposSettings.css";

type SyncView = { busy: true } | { busy: false; ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[] };

export function ReposSettingsSection() {
  const { repos, loaded } = useRepos();
  const [error, setError] = useState<string | null>(null);
  const [sync, setSync] = useState<Record<string, SyncView>>({});
  const [removing, setRemoving] = useState<Repo | null>(null);

  const load = () => {
    setError(null);
    useRepos.getState().load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, []);

  const list = useMemo(() => sortRepos(repos), [repos]);

  const runSync = async (repo: Repo) => {
    setSync((s) => ({ ...s, [repo.id]: { busy: true } }));
    try {
      const res = syncSummary(await syncFromSettings(repo));
      setSync((s) => ({ ...s, [repo.id]: { busy: false, ...res } }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSync((s) => ({ ...s, [repo.id]: { busy: false, ok: false, level: "error", title: "Sync failed", details: [msg] } }));
    }
  };

  return (
    <>
      <h2>Repos</h2>
      <p className="muted small">
        The git repositories BRAIN2 knows about. Sync fetches, fast-forwards and pushes every tracking branch that can be
        synced safely; the commands run in the repo's terminal. Removing a repo only makes BRAIN2 forget it unless you
        also choose to delete its folder.
      </p>
      <div className="connector-group" data-testid="repos-settings-list">
        <div className="connector-group-head">
          <h3>Repositories</h3>
          {loaded && !error && list.length > 0 && <span className="muted small repo-set-totals">{reposTotalsText(list)}</span>}
          <button className="btn btn-small" onClick={load} title="Reload the list" aria-label="Reload repos">
            <Icon name="refresh" size={16} />
          </button>
        </div>
        {error ? (
          <div className="muted small connector-empty repo-set-msg">
            <Icon name="error" size={16} /> Repos could not load: {error}
            <button className="btn btn-small" onClick={load}><Icon name="refresh" size={16} /> Try again</button>
          </div>
        ) : !loaded ? (
          <Spinner />
        ) : !list.length ? (
          <div className="muted small connector-empty repo-set-msg" data-testid="repos-empty">
            No repos yet.
            <button className="btn btn-small" onClick={goToRepos}><Icon name="add" size={16} /> Add a repo</button>
          </div>
        ) : (
          <div className="repo-set-list">
            {list.map((repo) => {
              const s = sync[repo.id];
              const blocker = syncBlocker(repo);
              // "Up to date" is already the status label of a synced repo; say it once.
              const ab = repo.state === "synced" && !repo.ahead && !repo.behind ? "" : aheadBehindText(repo);
              return (
                <div key={repo.id} className="repo-set-item" data-repo={repo.id}>
                  <div className="repo-set-row">
                    <span className="repo-set-icon">
                      <UserIcon value={repo.icon} fallback="account_tree" size={20} />
                    </span>
                    <div className="repo-set-text">
                      <strong className="repo-set-name" title={repo.name}>{repo.name}</strong>
                      <code className="muted small repo-set-path" title={repo.path}>{repo.path}</code>
                      <span className="repo-set-meta">
                        <RepoStatus repo={{ ...repo, branch: null, ahead: 0, behind: 0, changes: 0 }} />
                        <span className="repo-set-branch" data-testid="repo-branch" title="Current branch">
                          <Icon name="fork_right" size={14} /> {branchText(repo)}
                        </span>
                        {ab && <span className="repo-set-ab" data-testid="repo-ahead-behind" title={aheadBehindTitle(repo)}>{ab}</span>}
                        {repo.changes > 0 && <span className="repo-set-changes">{repo.changes} changed</span>}
                      </span>
                    </div>
                    <div className="repo-set-actions">
                      <button className="btn btn-small" data-action="open" title="Open this repo" aria-label={`Open ${repo.name}`}
                        disabled={!repo.exists} onClick={() => goToRepo(repo.id)}>
                        <Icon name="open_in_new" size={15} /> Open
                      </button>
                      <button className="btn btn-small" data-action="sync" title={blocker ?? "Fetch, pull and push"}
                        aria-label={`Sync ${repo.name}`} disabled={!!blocker || s?.busy} onClick={() => runSync(repo)}>
                        <Icon name={s?.busy ? "progress_activity" : "sync"} size={15} className={s?.busy ? "spin" : undefined} />
                        {s?.busy ? "Syncing…" : "Sync"}
                      </button>
                      <button className="btn btn-small" data-action="remove" title="Remove repo" aria-label={`Remove ${repo.name}`}
                        onClick={() => setRemoving(repo)}>
                        <Icon name="delete" size={15} /> Remove
                      </button>
                    </div>
                  </div>
                  {s && !s.busy && (
                    <div className={`repo-set-result is-${s.level}`} data-testid="sync-result" role="status">
                      <Icon name={s.level === "ok" ? "check_circle" : s.level === "warn" ? "warning" : "error"} size={16} />
                      <div>
                        <div>{s.title}</div>
                        {s.details.length > 0 && <ul>{s.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
                      </div>
                      <button className="icon-button" aria-label="Dismiss sync result" title="Dismiss"
                        onClick={() => setSync(({ [repo.id]: _, ...rest }) => rest)}>
                        <Icon name="close" size={14} />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {removing && <RemoveRepoSettingsDialog repo={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

/** Remove dialog: "Remove from BRAIN2" by default; deleting the folder needs the (unchecked) option. */
export function RemoveRepoSettingsDialog({ repo, onClose }: { repo: Repo; onClose: () => void }) {
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const canTrash = !!window.brain2?.trashItem;
  const loss = lossWarning(repo);
  const submit = async () => {
    setBusy(true);
    try {
      await removeFromSettings(repo, deleteFiles);
      onClose();
    } catch (e) {
      reportError(e);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={<><Icon name="delete" size={20} /> Remove repo</>}
      onClose={onClose}
      className="modal-medium"
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}><Icon name="cancel" size={18} /> Cancel</button>
          <button className={`btn ${deleteFiles ? "btn-danger" : "btn-primary"}`} disabled={busy} onClick={submit}
            data-testid="remove-repo-confirm" autoFocus>
            <Icon name={deleteFiles ? "delete_forever" : "link_off"} size={18} />
            {busy ? "Removing…" : removeButtonLabel(deleteFiles, canTrash)}
          </button>
        </>
      }
    >
      <p>Remove <strong>{repo.name}</strong> from BRAIN2?</p>
      <p className="muted small">
        BRAIN2 forgets the repo; the folder stays at <code>{repo.path}</code> and you can add it again later.
      </p>
      <label className="repo-set-delete-opt">
        <input type="checkbox" checked={deleteFiles} disabled={!repo.exists} data-testid="remove-repo-delete-files"
          onChange={(e) => setDeleteFiles(e.target.checked)} />
        <span>
          Also delete the folder from disk
          <span className="muted small">
            {repo.exists ? (canTrash ? " (moved to the Trash)" : " (cannot be undone)") : " (the folder is already missing)"}
          </span>
        </span>
      </label>
      {deleteFiles && loss && <p className="danger-text small">{loss}</p>}
    </Modal>
  );
}
