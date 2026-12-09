// Settings → Repos actions: sync a repo (result shown in the list), remove it, open it.
import { api } from "../lib/api";
import type { Repo } from "../lib/repoTypes";
import { useApp } from "../store";
import { useTerminals } from "../terminal/store";
import type { SyncResult } from "./settingsList";
import { useRepos } from "./store";

function refresh() {
  useRepos.getState().load().catch(() => undefined);
  useRepos.getState().bump();
}

/** Runs Sync (fetch, fast-forward, push; typed in the repo's terminal) and returns its result for the list. */
export async function syncFromSettings(repo: Repo): Promise<SyncResult> {
  try {
    return await api.syncRepo(repo.id);
  } finally {
    refresh();
  }
}

/**
 * Removes a repo. By default only BRAIN2 forgets it and the folder stays on disk; the folder is deleted only when
 * `deleteFiles` is true (moved to the Trash when the desktop app can, else deleted by the server).
 */
export async function removeFromSettings(repo: Repo, deleteFiles: boolean): Promise<void> {
  const trash = window.brain2?.trashItem;
  if (deleteFiles && trash && repo.exists) {
    await trash(repo.path);
    await api.removeRepo(repo.id, false);
  } else {
    await api.removeRepo(repo.id, deleteFiles === true);
  }
  const app = useApp.getState();
  if (app.route.module === "repo" && app.route.repoId === repo.id) app.navigate({ module: "repos" });
  await useRepos.getState().load().catch(() => undefined);
  await useTerminals.getState().refresh().catch(() => undefined);
  app.toast(deleteFiles ? `${repo.name} removed and its folder deleted` : `${repo.name} removed from BRAIN2 (folder kept)`);
}

/** Closes Settings and opens the repo. */
export function goToRepo(repoId: string) {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "repo", repoId, page: "files" });
}

/** Closes Settings and opens the Repos home (to add a repo). */
export function goToRepos() {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "repos" });
}
