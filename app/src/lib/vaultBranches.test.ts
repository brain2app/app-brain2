import { describe, expect, it } from "vitest";
import { attachMessage, branchTakenBy, isVaultBranch, otherVaultBranches, repoAction, sameRepo, syncSummary } from "./vaultBranches";
import type { VaultGitStatus } from "./repoTypes";
import type { Vault } from "./types";

const base: VaultGitStatus = {
  url: "file:///r.git", is_repo: true, state: "idle", conflicts: [], branch: "brain2-vaults/notes/main",
  changes: 2, last_sync: null, sync_branch: "brain2-vaults/notes/main",
};

describe("vault branches", () => {
  it("recognises vault branches", () => {
    expect(isVaultBranch("brain2-vaults/notes/main")).toBe(true);
    expect(isVaultBranch("main")).toBe(false);
    expect(isVaultBranch("brain2-configs/main")).toBe(false);
  });

  it("lists the other vault branches of a repository", () => {
    const all = ["main", "brain2-vaults/b/main", "brain2-vaults/a/main", "brain2-echoes/main", "brain2-vaults/a/main"];
    expect(otherVaultBranches(all, "brain2-vaults/b/main")).toEqual(["brain2-vaults/a/main"]);
    expect(otherVaultBranches(undefined, undefined)).toEqual([]);
    // Branches other local vaults sync to in this repository are never offered.
    const remote = ["brain2-vaults/notes/main", "brain2-vaults/work/main", "brain2-vaults/team/main"];
    expect(otherVaultBranches(remote, "brain2-vaults/fresh/main", ["brain2-vaults/notes/main", "brain2-vaults/work/main"])).toEqual([
      "brain2-vaults/team/main",
    ]);
  });

  it("decides between connect, change and detach", () => {
    expect(repoAction("", "")).toBe("none");
    expect(repoAction("", " https://x/y.git ")).toBe("connect");
    expect(repoAction("https://x/y.git", "https://x/y")).toBe("none");
    expect(repoAction("https://x/y.git", "https://x/z.git")).toBe("change");
    expect(repoAction("https://x/y.git", "")).toBe("detach");
    expect(sameRepo("https://h/a/", "https://h/a.git")).toBe(true);
    expect(sameRepo("git@h:u/a.git", "git@h:u/a")).toBe(true);
    expect(sameRepo("/tmp/remote", "/tmp/remote.git")).toBe(false);
    expect(sameRepo("file:///tmp/remote", "file:///tmp/remote.git")).toBe(false);
    expect(sameRepo("file:///tmp/remote.git/", "file:///tmp/remote.git")).toBe(true);
    expect(sameRepo(null, "a")).toBe(false);
  });

  it("explains the attach result", () => {
    expect(attachMessage({ ok: true, detached: true })).toMatch(/stay on this computer/);
    expect(attachMessage({ ok: true, branch: "brain2-vaults/n/main", changed: true })).toMatch(/pushes brain2-vaults\/n\/main to the new/);
    expect(attachMessage({ ok: true, branch: "b", branch_exists: true })).toMatch(/merges with b/);
    expect(attachMessage({ ok: true, branch: "b", empty: true })).toMatch(/empty/);
    expect(attachMessage({ ok: true, branch: "b" })).toMatch(/main included/);
    expect(attachMessage({ ok: true, branch: "brain2-vaults/n-2/main", previous_branch: "brain2-vaults/n/main", changed: true })).toMatch(
      /already syncs brain2-vaults\/n\/main .* now syncs to brain2-vaults\/n-2\/main/,
    );
  });

  it("summarises the sync state", () => {
    const fmt = (iso: string) => iso.slice(0, 10);
    expect(syncSummary(base, fmt)).toBe("Never synced");
    expect(syncSummary({ ...base, last_sync: "2026-12-01T10:00:00Z" }, fmt)).toBe("Last synced 2026-12-01 · 2 local change(s)");
    expect(syncSummary({ ...base, migration_pending: true, legacy_last_sync: "2026-11-01T00:00:00Z" }, fmt)).toMatch(
      /^Last synced on main 2026-11-01\. The next sync moves/,
    );
    expect(syncSummary({ ...base, interrupted: true }, fmt)).toMatch(/half-way/);
    expect(syncSummary({ ...base, state: "conflicts", conflicts: [{ path: "a", code: "UU", mine_deleted: false, theirs_deleted: false }] })).toBe(
      "1 conflict(s) waiting",
    );
  });

  it("finds the local vault that already syncs a branch on a repository", () => {
    const v = (id: string, name: string, git?: string, branch?: string) =>
      ({ id, name, connections: { ...(git ? { git: [git] } : {}), ...(branch ? { git_branch: [branch] } : {}) } }) as unknown as Vault;
    const all = [
      v("a", "Notes", "https://h/r.git", "brain2-vaults/notes/main"),
      v("b", "Notes", "https://h/other.git", "brain2-vaults/notes/main"),
      v("c", "Detached", undefined, "brain2-vaults/work/main"),
    ];
    expect(branchTakenBy(all, "b", "https://h/r", "brain2-vaults/notes/main")?.id).toBe("a");
    expect(branchTakenBy(all, "a", "https://h/r.git", "brain2-vaults/notes/main")).toBeUndefined();
    expect(branchTakenBy(all, "b", "https://h/r.git", "brain2-vaults/work/main")).toBeUndefined();
    expect(branchTakenBy(all, "b", "https://h/r.git", undefined)).toBeUndefined();
  });
});
