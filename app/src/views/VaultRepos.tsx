// Repos listed at the bottom of a vault's file explorer, below a resizable divider.
// Each repo shows as a folder named `repo_name/local_branch`; files move between the vault
// and the repos by drag and drop. Nothing is copied into the vault folder, so the vault's
// git sync never includes the repos.
import { useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { flushSaves } from "../lib/editorRegistry";
import { Icon, UserIcon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { api } from "../lib/api";
import { bridge } from "../lib/bridge";
import { basename } from "../lib/links";
import type { TreeFolder, TreeNode } from "../lib/types";
import { type MenuItem, reportError, useApp, useWorkspace } from "../store";
import { sortRepos } from "../repos/settingsList";
import { useRepos } from "../repos/store";
import { useTerminals } from "../terminal/store";

/** Drag payload of items dragged out of a repo: {repo, paths}. */
export const REPO_PATHS_TYPE = "application/x-brain2-repo-paths";
const HEIGHT_KEY = "brain2.repoPaneHeight";
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

interface RepoTreeState {
  trees: Record<string, (TreeFolder & { truncated?: boolean }) | { error: string }>;
  expanded: Record<string, boolean>;
  selected: string | null;
  load(vaultId: string, repoId: string): Promise<void>;
  toggle(key: string, open?: boolean): void;
}

export const useRepoTrees = create<RepoTreeState>((set, get) => ({
  trees: {},
  expanded: {},
  selected: null,
  async load(vaultId, repoId) {
    try {
      const tree = await api.vaultRepoTree(vaultId, repoId);
      set({ trees: { ...get().trees, [repoId]: tree } });
    } catch (e) {
      set({ trees: { ...get().trees, [repoId]: { error: e instanceof Error ? e.message : String(e) } } });
    }
  },
  toggle(key, open) {
    const expanded = { ...get().expanded, [key]: open ?? !get().expanded[key] };
    set({ expanded });
  },
}));

function sortChildren(children: TreeNode[]): TreeNode[] {
  return [...children].sort((a, b) =>
    a.type !== b.type ? (a.type === "folder" ? -1 : 1) : collator.compare(a.name, b.name),
  );
}

const ids = (vaultId: string) => useApp.getState().vaults.find((v) => v.id === vaultId)?.connections?.repos ?? [];

// ---------------------------------------------------------------------------- moving files
/** Moves dragged vault or repo items into `folder` of `dstRepo` (null = the vault). */
export async function dropIntoRepoOrVault(e: React.DragEvent, dstRepo: string | null, folder: string): Promise<boolean> {
  const vaultId = useWorkspace.getState().vaultId;
  if (!vaultId) return false;
  let src: string | null = null;
  let paths: string[] = [];
  const fromRepo = e.dataTransfer.getData(REPO_PATHS_TYPE);
  if (fromRepo) {
    try {
      ({ repo: src, paths } = JSON.parse(fromRepo));
    } catch {
      return false;
    }
  } else if (dstRepo) {
    try {
      paths = JSON.parse(e.dataTransfer.getData("application/x-brain2-paths") || "[]");
    } catch {
      paths = [];
    }
    const one = e.dataTransfer.getData("application/x-brain2-path");
    if (!paths.length && one) paths = [one];
  }
  if (!paths.length || (src === null && dstRepo === null)) return false;
  if (src === dstRepo) {
    // Inside one repo: skip no-op moves (same folder, or into itself).
    paths = paths.filter((p) => p.split("/").slice(0, -1).join("/") !== folder && p !== folder && !folder.startsWith(p + "/"));
    if (!paths.length) return true;
  }
  try {
    if (src === null) await flushSaves();
    const res = await api.transferRepoPaths(vaultId, { paths, src_repo: src, dst_repo: dstRepo, folder });
    const repos = new Set([src, dstRepo].filter(Boolean) as string[]);
    await Promise.all([...repos].map((r) => useRepoTrees.getState().load(vaultId, r)));
    if (src === null || dstRepo === null) await useWorkspace.getState().refresh();
    if (dstRepo && folder) useRepoTrees.getState().toggle(`${dstRepo}:${folder}`, true);
    if (!dstRepo && folder) useWorkspace.getState().toggleFolder(folder, true);
    const n = res.moved.length;
    if (n) useApp.getState().toast(`Moved ${n} item${n > 1 ? "s" : ""}`);
  } catch (err) {
    reportError(err);
  }
  return true;
}

// ---------------------------------------------------------------------------- picker
const usePicker = create<{ vaultId: string | null }>(() => ({ vaultId: null }));

/** Lets the user choose which repos the vault's explorer shows. */
export function chooseVaultRepos(vaultId: string) {
  if (!useRepos.getState().loaded) useRepos.getState().load().catch(reportError);
  usePicker.setState({ vaultId });
}

export function VaultReposDialog() {
  const vaultId = usePicker((s) => s.vaultId);
  const repos = useRepos((s) => s.repos);
  const vault = useApp((s) => s.vaults.find((v) => v.id === vaultId));
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (vaultId) setChosen(ids(vaultId));
  }, [vaultId]);
  if (!vaultId) return null;
  const close = () => usePicker.setState({ vaultId: null });
  const save = async () => {
    setBusy(true);
    try {
      await api.setVaultRepos(vaultId, chosen);
      await useApp.getState().loadVaults();
      close();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };
  const sorted = sortRepos(repos);
  return (
    <Modal
      title={`Repos in ${vault?.name ?? "the vault"}`}
      onClose={close}
      className="vault-repos-dialog"
      footer={
        <>
          <button className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={save}>Save</button>
        </>
      }
    >
      <p className="muted small">
        Chosen repos appear at the bottom of the file explorer, so you can move files between the vault and them.
        They stay where they are on disk and are never part of the vault's sync.
      </p>
      {sorted.length ? (
        <div className="vault-repos-list">
          {sorted.map((r) => (
            <label key={r.id} className="check vault-repos-row">
              <input
                type="checkbox"
                checked={chosen.includes(r.id)}
                onChange={(e) => setChosen(e.target.checked ? [...chosen, r.id] : chosen.filter((x) => x !== r.id))}
              />
              <UserIcon value={r.icon} fallback="folder_code" size={16} />
              <span className="vault-repos-name">{r.name}</span>
              <span className="muted tiny">{r.branch ?? ""}</span>
            </label>
          ))}
        </div>
      ) : (
        <div className="empty small">
          No repos yet.
          <button className="btn btn-small" onClick={() => (close(), useApp.getState().navigate({ module: "repos" }))}>
            Add one in Repos
          </button>
        </div>
      )}
    </Modal>
  );
}

/** Checkbox list of every repo; each toggle saves right away (used in Settings → Vaults). */
export function VaultReposPicker({ vaultId }: { vaultId: string }) {
  const repos = useRepos((s) => s.repos);
  const loaded = useRepos((s) => s.loaded);
  const chosen = useApp((s) => s.vaults.find((v) => v.id === vaultId)?.connections?.repos) ?? [];
  useEffect(() => {
    if (!loaded) useRepos.getState().load().catch(reportError);
  }, [loaded]);
  const toggle = async (id: string, on: boolean) => {
    try {
      await api.setVaultRepos(vaultId, on ? [...chosen, id] : chosen.filter((x) => x !== id));
      await useApp.getState().loadVaults();
    } catch (e) {
      reportError(e);
    }
  };
  const sorted = sortRepos(repos);
  return (
    <div className="vault-repos-picker">
      <div className="small vault-repos-heading">
        <Icon name="folder_code" size={16} /> Repos in this vault's tree view
      </div>
      {sorted.length ? (
        <div className="vault-repos-list">
          {sorted.map((r) => (
            <label key={r.id} className="check vault-repos-row">
              <input type="checkbox" checked={chosen.includes(r.id)} onChange={(e) => toggle(r.id, e.target.checked)} />
              <UserIcon value={r.icon} fallback="folder_code" size={16} />
              <span className="vault-repos-name">{r.name}/{r.branch ?? "detached"}</span>
            </label>
          ))}
        </div>
      ) : (
        <div className="muted tiny">No repos in BRAIN2 yet — add one in Repos.</div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------- explorer section
function storedHeight() {
  try {
    return Number(localStorage.getItem(HEIGHT_KEY)) || 220;
  } catch {
    return 220;
  }
}

/** The divider plus the repos pane (always shown, last in the explorer). */
export function RepoSection({ vaultId }: { vaultId: string }) {
  const repoIds = useApp((s) => s.vaults.find((v) => v.id === vaultId)?.connections?.repos) ?? [];
  const repos = useRepos((s) => s.repos);
  const loaded = useRepos((s) => s.loaded);
  const version = useRepos((s) => s.version);
  const [height, setHeight] = useState(storedHeight);
  const pane = useRef<HTMLDivElement>(null);
  const shown = sortRepos(repos.filter((r) => repoIds.includes(r.id)));
  const key = repoIds.join(",");

  useEffect(() => {
    if (!loaded) useRepos.getState().load().catch(reportError);
  }, [loaded]);
  const reload = useCallback(() => {
    repoIds.forEach((id) => useRepoTrees.getState().load(vaultId, id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultId, key]);
  // Reload when repos change (branch switch, sync) and when the window regains focus.
  useEffect(reload, [reload, version, repos]);
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const start = height;
    const box = pane.current?.parentElement?.getBoundingClientRect();
    const max = Math.max(80, (box?.height ?? 600) - 80);
    let last = start;
    const move = (ev: MouseEvent) => {
      last = Math.min(max, Math.max(60, start + startY - ev.clientY));
      setHeight(last);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove("resizing-row");
      try {
        localStorage.setItem(HEIGHT_KEY, String(Math.round(last)));
      } catch {
        /* per-viewer convenience only */
      }
    };
    document.body.classList.add("resizing-row");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <>
      <div
        className="explorer-divider"
        role="separator"
        aria-orientation="horizontal"
        title="Drag to resize · double-click to reset"
        onMouseDown={startResize}
        onDoubleClick={() => {
          setHeight(220);
          try {
            localStorage.removeItem(HEIGHT_KEY);
          } catch {
            /* ignore */
          }
        }}
      />
      <div className="repo-pane" ref={pane} style={{ height }}>
        <div className="panel-section-title repo-pane-title">
          <span>Repos</span>
          <span className="spacer" />
          <button className="icon-button" title="Refresh" onClick={reload}>
            <Icon name="refresh" size={16} />
          </button>
          <button className="icon-button" title="Choose repos…" onClick={() => chooseVaultRepos(vaultId)}>
            <Icon name="tune" size={16} />
          </button>
        </div>
        <div className="panel-body tree repo-tree">
          {shown.map((r) => (
            <RepoRoot key={r.id} vaultId={vaultId} repoId={r.id} label={`${r.name}/${r.branch ?? "detached"}`} icon={r.icon} path={r.path} />
          ))}
          {!repoIds.length && (
            <div className="empty small repo-empty">
              No repos in this vault yet.
              <button className="btn btn-small" onClick={() => chooseVaultRepos(vaultId)}>
                <Icon name="add" size={16} /> Choose repos
              </button>
            </div>
          )}
          {loaded && shown.length < repoIds.length && (
            <div className="muted tiny repo-missing">Some chosen repos were removed from BRAIN2.</div>
          )}
        </div>
      </div>
    </>
  );
}

function RepoRoot({ vaultId, repoId, label, icon, path }: { vaultId: string; repoId: string; label: string; icon: string | null; path: string }) {
  const tree = useRepoTrees((s) => s.trees[repoId]);
  const open = useRepoTrees((s) => !!s.expanded[`${repoId}:`]);
  const [over, setOver] = useState(false);
  const node: TreeFolder = { type: "folder", path: "", name: label, children: tree && "children" in tree ? tree.children : [] };
  return (
    <div className="tree-folder repo-root">
      <div
        className={`tree-item folder${over ? " drop-target" : ""}`}
        style={{ paddingLeft: 8 }}
        title={path}
        onClick={() => useRepoTrees.getState().toggle(`${repoId}:`)}
        onContextMenu={(e) => (e.preventDefault(), useApp.getState().showMenu(e, repoItemMenu(vaultId, repoId, path, "", true)))}
        {...dropProps(repoId, "", setOver)}
      >
        <Icon name={open ? "expand_more" : "chevron_right"} size={16} className="tree-chevron" />
        <UserIcon value={icon} fallback="folder_code" size={16} />
        <span className="tree-label">{label}</span>
      </div>
      {open && (
        <div className="tree-children">
          {!tree && <div className="muted tiny repo-note">Loading…</div>}
          {tree && "error" in tree && <div className="muted tiny repo-note">{tree.error}</div>}
          {sortChildren(node.children).map((c) => (
            <RepoItem key={c.path} vaultId={vaultId} repoId={repoId} root={path} node={c} depth={1} />
          ))}
          {tree && "truncated" in tree && tree.truncated && <div className="muted tiny repo-note">Large repo: only the first 50,000 files are listed.</div>}
        </div>
      )}
    </div>
  );
}

function dropProps(repoId: string, folder: string, setOver: (v: boolean) => void) {
  return {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      dropIntoRepoOrVault(e, repoId, folder);
    },
  };
}

function full(root: string, rel: string) {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return rel ? `${root.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}` : root;
}

function repoItemMenu(vaultId: string, repoId: string, root: string, rel: string, isFolder: boolean): MenuItem[] {
  const abs = full(root, rel);
  const dir = isFolder ? abs : full(root, rel.split("/").slice(0, -1).join("/"));
  const app = useApp.getState();
  return [
    ...(!isFolder ? [{ label: "Open with default app", icon: "open_in_new", action: () => bridge.openPath(abs) }] : []),
    {
      label: "Open in Repos",
      icon: "folder_code",
      action: () => app.navigate({ module: "repo", repoId, page: "files", arg: rel || undefined }),
    },
    { label: "Reveal in file manager", icon: "folder_open", action: () => bridge.reveal(abs) },
    {
      label: isFolder ? "Open in a new terminal" : "Open folder in a new terminal",
      icon: "terminal",
      action: () => useTerminals.getState().openAt(dir, rel ? undefined : basename(root)).catch(reportError),
    },
    { label: "Copy path", icon: "content_copy", action: () => navigator.clipboard.writeText(abs) },
    ...(!rel
      ? [
          { separator: true } as MenuItem,
          {
            label: "Hide from this vault",
            icon: "visibility_off",
            action: async () => {
              try {
                await api.setVaultRepos(vaultId, ids(vaultId).filter((x) => x !== repoId));
                await app.loadVaults();
              } catch (e) {
                reportError(e);
              }
            },
          },
        ]
      : []),
  ];
}

function RepoItem({ vaultId, repoId, root, node, depth }: { vaultId: string; repoId: string; root: string; node: TreeNode; depth: number }) {
  const key = `${repoId}:${node.path}`;
  const open = useRepoTrees((s) => !!s.expanded[key]);
  const selected = useRepoTrees((s) => s.selected === key);
  const [over, setOver] = useState(false);
  const pad = { paddingLeft: 8 + depth * 16 };
  const drag = {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(REPO_PATHS_TYPE, JSON.stringify({ repo: repoId, paths: [node.path] }));
      e.dataTransfer.setData("text/plain", full(root, node.path));
      e.dataTransfer.effectAllowed = "move";
    },
  };
  const menu = (e: React.MouseEvent) => {
    e.preventDefault();
    useRepoTrees.setState({ selected: key });
    useApp.getState().showMenu(e, repoItemMenu(vaultId, repoId, root, node.path, node.type === "folder"));
  };
  if (node.type === "folder") {
    return (
      <div className="tree-folder">
        <div
          className={`tree-item folder${selected ? " selected" : ""}${over ? " drop-target" : ""}`}
          style={pad}
          {...drag}
          onClick={() => (useRepoTrees.getState().toggle(key), useRepoTrees.setState({ selected: key }))}
          onContextMenu={menu}
          {...dropProps(repoId, node.path, setOver)}
        >
          <Icon name={open ? "expand_more" : "chevron_right"} size={16} className="tree-chevron" />
          <span className="tree-label">{node.name}</span>
        </div>
        {open && (
          <div className="tree-children">
            {sortChildren((node as TreeFolder).children).map((c) => (
              <RepoItem key={c.path} vaultId={vaultId} repoId={repoId} root={root} node={c} depth={depth + 1} />
            ))}
          </div>
        )}
      </div>
    );
  }
  const ext = node.name.includes(".") ? node.name.split(".").pop() : "";
  return (
    <div
      className={`tree-item file${selected ? " selected" : ""}`}
      style={pad}
      {...drag}
      title={`${node.path} · double-click to open`}
      onClick={() => useRepoTrees.setState({ selected: key })}
      onDoubleClick={() => bridge.openPath(full(root, node.path))}
      onContextMenu={menu}
    >
      <span className="tree-label">{node.name}</span>
      {ext && ext !== node.name && <span className="tree-ext">{ext}</span>}
    </div>
  );
}
