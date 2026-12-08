// Vault sync branches (brain2-vaults/<vault>/main): pure helpers for Settings > Vaults.
import type { VaultGitAttachResult, VaultGitStatus } from "./repoTypes";
import type { Vault } from "./types";

const VAULT_BRANCH = /^brain2-vaults\/[^/]+\/main$/;

export function isVaultBranch(branch: string) {
  return VAULT_BRANCH.test(branch);
}

/**
 * Other vault branches already in the repository (e.g. a teammate's copy of this vault), sorted.
 * Branches in `used` (synced by other vaults on this computer) are left out: picking one would merge two vaults.
 */
export function otherVaultBranches(branches: string[] | undefined, own: string | undefined, used: string[] = []) {
  const skip = new Set(used);
  return [...new Set((branches ?? []).filter((b) => isVaultBranch(b) && b !== own && !skip.has(b)))].sort();
}

/** A path or file:// URL, where "x" and "x.git" are different folders (mirrors the backend). */
function isLocal(url: string) {
  if (url.startsWith("file:") || /^[A-Za-z]:[\\/]/.test(url)) return true;
  return !url.includes("://") && !/^[^/\\]+:/.test(url);
}

/** Same repository, ignoring a trailing slash and, on remote hosts, a trailing ".git" (mirrors the backend). */
export function sameRepo(a: string | null | undefined, b: string | null | undefined) {
  const norm = (u: string) => {
    const t = u.trim().replace(/\/+$/, "");
    return t.endsWith(".git") && !isLocal(t) ? t.slice(0, -4) : t;
  };
  return !!a && !!b && norm(a) === norm(b);
}

/**
 * The other local vault that already syncs `branch` on `url`'s repository, if any (mirrors the backend's
 * taken_branches): connecting there moves this vault to a new branch of its own.
 */
export function branchTakenBy(vaults: Vault[], self: string, url: string, branch: string | undefined) {
  if (!branch) return undefined;
  return vaults.find((o) => o.id !== self && o.connections?.git_branch?.[0] === branch && sameRepo(o.connections?.git?.[0], url));
}

export type RepoAction = "none" | "connect" | "change" | "detach";

/** What the Connect button does for the URL typed in the field, given the current one. */
export function repoAction(current: string, typed: string): RepoAction {
  const t = typed.trim();
  if (!t) return current ? "detach" : "none";
  if (!current) return "connect";
  return sameRepo(current, t) ? "none" : "change";
}

/** Message shown after setting or changing the repository. */
export function attachMessage(r: VaultGitAttachResult) {
  if (r.detached) return "Sync detached. The vault's files and git history stay on this computer.";
  const b = r.branch ?? "its branch";
  if (r.previous_branch && r.previous_branch !== r.branch)
    return `Connected. Another vault on this computer already syncs ${r.previous_branch} in this repository, so this vault now syncs to ${b}.`;
  if (r.branch_exists) return `Connected. The next sync merges with ${b}, which is already in the repository.`;
  if (r.changed) return `Repository changed. The next sync pushes ${b} to the new repository.`;
  return r.empty
    ? `Connected. The repository is empty: the first sync creates ${b}.`
    : `Connected. The first sync creates ${b}; the repository's other branches (main included) are left untouched.`;
}

/** One-line state of a vault's sync for the settings row. */
export function syncSummary(s: VaultGitStatus, fmt: (iso: string) => string = (iso) => new Date(iso).toLocaleString()) {
  if (s.state === "conflicts") return `${s.conflicts.length} conflict(s) waiting`;
  if (s.migration_pending) {
    const last = s.legacy_last_sync ? `Last synced on main ${fmt(s.legacy_last_sync)}. ` : "";
    return `${last}The next sync moves this vault to its own branch; main stays as it is.`;
  }
  if (s.interrupted) return "A sync stopped half-way. Sync now to finish it.";
  if (s.last_sync) return `Last synced ${fmt(s.last_sync)} · ${s.changes} local change(s)`;
  return "Never synced";
}
