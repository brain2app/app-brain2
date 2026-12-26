import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Repo } from "../lib/repoTypes";

const removeRepo = vi.fn(async () => ({ ok: true }));
const syncRepo = vi.fn();
const repos = vi.fn(async () => [] as Repo[]);
const navigate = vi.fn();
const toast = vi.fn();
const setState = vi.fn();
const refresh = vi.fn(async () => undefined);
let route: Record<string, unknown> = { module: "home" };

vi.mock("../lib/api", () => ({ api: { removeRepo, syncRepo, repos } }));
vi.mock("../store", () => ({ useApp: { getState: () => ({ navigate, toast, route }), setState } }));
vi.mock("../terminal/store", () => ({ useTerminals: { getState: () => ({ refresh }) } }));

const L = await import("./settingsList");
const A = await import("./settingsActions");

const repo = (id: string, over: Partial<Repo> = {}): Repo => ({
  id, name: id, path: `/tmp/${id}`, icon: null, sort_order: 0, exists: true, is_git: true, branch: "main",
  upstream: "origin/main", remote: "git@github.com:a/b.git", web_url: null, provider: "github", ahead: 0, behind: 0,
  changes: 0, state: "synced", ...over,
});

beforeEach(() => {
  route = { module: "home" };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Settings → Repos list", () => {
  it("sorts like the Repos home without mutating", () => {
    const list = [repo("b", { sort_order: 1 }), repo("Z", { sort_order: 2 }), repo("app 10"), repo("a", { sort_order: 3 }), repo("App 2")];
    expect(L.sortRepos(list).map((r) => r.id)).toEqual(["a", "App 2", "app 10", "b", "Z"]);
    expect(list.map((r) => r.id)).toEqual(["b", "Z", "app 10", "a", "App 2"]);
  });

  it("shows the branch or why there is none", () => {
    expect(L.branchText(repo("x"))).toBe("main");
    expect(L.branchText(repo("x", { branch: "(detached)" }))).toBe("Detached HEAD");
    expect(L.branchText(repo("x", { exists: false }))).toBe("Folder missing");
    expect(L.branchText(repo("x", { is_git: false }))).toBe("Not a Git repository");
  });

  it("shows ahead/behind only when there is an upstream", () => {
    expect(L.aheadBehindText(repo("x"))).toBe("Up to date");
    expect(L.aheadBehindText(repo("x", { ahead: 2, behind: 1 }))).toBe("↑2 ↓1");
    expect(L.aheadBehindText(repo("x", { behind: 3 }))).toBe("↓3");
    expect(L.aheadBehindText(repo("x", { upstream: null, ahead: 4 }))).toBe("");
    expect(L.aheadBehindTitle(repo("x", { ahead: 1, behind: 2 }))).toBe("1 commit ahead, 2 behind origin/main");
    expect(L.aheadBehindTitle(repo("x", { upstream: null }))).toBeUndefined();
  });

  it("only offers Sync for repos with a remote", () => {
    expect(L.syncBlocker(repo("x"))).toBeNull();
    expect(L.syncBlocker(repo("x", { remote: null }))).toMatch(/no remote/);
    expect(L.syncBlocker(repo("x", { exists: false }))).toMatch(/missing/);
    expect(L.syncBlocker(repo("x", { is_git: false }))).toMatch(/Not a Git/);
  });

  it("summarizes sync results with warnings and failed steps", () => {
    expect(L.syncSummary({ ok: true, steps: [{ command: "git fetch --all --prune", code: 0 }], warnings: [] })).toEqual({
      ok: true, level: "ok", title: "In sync · 1 step ran", details: [],
    });
    const bad = L.syncSummary({
      ok: false,
      steps: [{ command: "git fetch", code: 0 }, { command: "git push origin x:x", code: 1, error: "hint\nrejected" }],
      warnings: ["Push of x failed"],
    });
    expect(bad).toEqual({
      ok: false, level: "error", title: "Sync stopped: 1 step failed", details: ["Push of x failed", "git push origin x:x: rejected"],
    });
    expect(L.syncSummary({ ok: true, steps: [{ command: "git fetch", code: 0 }], warnings: ["main has no upstream", "main has no upstream"] }))
      .toEqual({ ok: false, level: "warn", title: "Synced with 1 warning", details: ["main has no upstream"] });
    expect(L.syncSummary({ ok: false, steps: [], warnings: [] })).toMatchObject({ level: "error", title: "Sync did not finish" });
    expect(L.syncSummary({ ok: false, steps: [{ command: "git fetch", code: 128 }], warnings: [] }).details).toEqual(["git fetch (exit 128)"]);
  });

  it("totals the list", () => {
    expect(L.reposTotalsText([repo("a")])).toBe("1 repo");
    expect(L.reposTotalsText([repo("a"), repo("b", { state: "behind" }), repo("c", { state: "local" })])).toBe("3 repos · 1 needs attention");
    expect(L.reposTotalsText([repo("a", { state: "missing" }), repo("b", { state: "diverged" })])).toBe("2 repos · 2 need attention");
  });

  it("words the remove button and the loss warning", () => {
    expect(L.removeButtonLabel(false, true)).toBe("Remove from BRAIN2");
    expect(L.removeButtonLabel(true, true)).toBe("Remove and move folder to Trash");
    expect(L.removeButtonLabel(true, false)).toBe("Remove and delete folder");
    expect(L.lossWarning(repo("x"))).toBe("");
    expect(L.lossWarning(repo("x", { ahead: 1, changes: 3 }))).toBe("This repo has 1 unpushed commit and 3 uncommitted changes that would be lost.");
  });
});

describe("Settings → Repos actions", () => {
  it("removes from BRAIN2 only by default (folder kept)", async () => {
    vi.stubGlobal("window", { brain2: { trashItem: vi.fn() } });
    await A.removeFromSettings(repo("x"), false);
    expect(removeRepo).toHaveBeenCalledWith("x", false);
    expect((window as unknown as { brain2: { trashItem: ReturnType<typeof vi.fn> } }).brain2.trashItem).not.toHaveBeenCalled();
    expect(toast.mock.calls[0][0]).toMatch(/folder kept/);
    expect(repos).toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("deletes the folder only when opted in: to the Trash in the desktop app", async () => {
    const trashItem = vi.fn(async () => undefined);
    vi.stubGlobal("window", { brain2: { trashItem } });
    route = { module: "repo", repoId: "x" };
    await A.removeFromSettings(repo("x"), true);
    expect(trashItem).toHaveBeenCalledWith("/tmp/x");
    expect(removeRepo).toHaveBeenCalledWith("x", false);
    expect(navigate).toHaveBeenCalledWith({ module: "repos" });
  });

  it("asks the server to delete the folder without a desktop Trash", async () => {
    vi.stubGlobal("window", {});
    await A.removeFromSettings(repo("x"), true);
    expect(removeRepo).toHaveBeenCalledWith("x", true);
  });

  it("does not trash a missing folder", async () => {
    const trashItem = vi.fn();
    vi.stubGlobal("window", { brain2: { trashItem } });
    await A.removeFromSettings(repo("x", { exists: false }), true);
    expect(trashItem).not.toHaveBeenCalled();
    expect(removeRepo).toHaveBeenCalledWith("x", true);
  });

  it("syncs and reloads the list even when sync fails", async () => {
    syncRepo.mockResolvedValueOnce({ ok: true, steps: [], warnings: [] });
    await expect(A.syncFromSettings(repo("x"))).resolves.toEqual({ ok: true, steps: [], warnings: [] });
    syncRepo.mockRejectedValueOnce(new Error("no remote"));
    await expect(A.syncFromSettings(repo("x"))).rejects.toThrow("no remote");
    expect(repos).toHaveBeenCalledTimes(2);
  });

  it("opens a repo after closing Settings", () => {
    A.goToRepo("x");
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "repo", repoId: "x", page: "files" });
    A.goToRepos();
    expect(navigate).toHaveBeenLastCalledWith({ module: "repos" });
  });
});
