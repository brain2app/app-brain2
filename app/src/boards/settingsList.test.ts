import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardInfo } from "../lib/boardTypes";

const KANBAN = "---\n\nkanban-plugin: board\n\n---\n\n## Todo\n\n- [ ] A\n- [ ] B\n\n## Done\n\n**Complete**\n- [x] C\n";

const remove = vi.fn(async () => ({ ok: true }));
const content = vi.fn(async () => ({ content: KANBAN, mtime: 1 }));
const github = vi.fn(async () => ({
  project: { id: "P", title: "Roadmap", url: "https://github.com/orgs/acme/projects/7", field: "Status", field_id: "F" },
  lanes: [{ id: "l1", title: "Todo", color: null, cards: [{ id: "c1" }, { id: "c2" }] }, { id: "l2", title: "Done", color: null, cards: [] }],
  fields: ["Status"],
}));
const readFile = vi.fn(async () => ({ content: KANBAN }));
const navigate = vi.fn();
const toast = vi.fn();
const setState = vi.fn();
const confirm = vi.fn(async () => true);
let boards: BoardInfo[] = [];
const load = vi.fn(async () => undefined);
let route: Record<string, unknown> = { module: "home" };

vi.mock("../lib/api", () => ({ boardApi: { remove, content, github }, api: { readFile } }));
vi.mock("../store", () => ({
  useApp: { getState: () => ({ navigate, toast, route }), setState },
  confirmDialog: (...a: unknown[]) => confirm(...(a as [])),
}));
vi.mock("./store", () => ({
  SOURCE_CHANGED: "brain2:board-source-changed",
  useBoards: { getState: () => ({ load, boards }) },
}));

// Tests run in node: a bare EventTarget stands in for window (open views listen there).
vi.stubGlobal("window", new EventTarget());

const L = await import("./settingsList");
const A = await import("./settingsActions");

const board = (id: string, over: Partial<BoardInfo> = {}): BoardInfo => ({
  id, name: id, kind: "local", icon: null, config: {}, sort_order: 0, created_at: "", updated_at: "", ...over,
});
const gh = board("Roadmap", { kind: "github", config: { owner: "acme", number: 7, field: null } });
const vault = board("Plan", { kind: "vault", config: { vault_id: "v1", path: "Boards/Plan.md" } });
const local = board("Sprint");
const merged = board("All", { kind: "merged", config: { boards: ["Sprint", "Roadmap", "gone"] } });
const all = [local, gh, vault, merged];

afterEach(() => {
  vi.clearAllMocks();
  route = { module: "home" };
  boards = [];
});

describe("Settings → Boards list", () => {
  it("sorts like the Boards home without mutating", () => {
    const list = [board("b", { sort_order: 1 }), board("Z"), board("a", { sort_order: 1 })];
    expect(L.sortBoards(list).map((b) => b.id)).toEqual(["Z", "a", "b"]);
    expect(list.map((b) => b.id)).toEqual(["b", "Z", "a"]);
  });

  it("marks GitHub project boards clearly, with owner and number", () => {
    expect(L.githubRef(gh)).toBe("acme #7");
    expect(L.githubRef(local)).toBeNull();
    expect(L.boardBadges(gh, all).map((x) => [x.kind, x.label])).toEqual([["github", "GitHub project"]]);
    expect(L.boardBadges(local, all)[0].label).toBe("Local");
    expect(L.boardBadges(vault, all)[0].label).toBe("Vault");
    // A merged board that shows a GitHub project carries a GitHub badge too.
    expect(L.boardBadges(merged, all).map((x) => x.label)).toEqual(["Merged", "GitHub"]);
    expect(L.usesGithub(board("M", { kind: "merged", config: { boards: ["Sprint", "Plan"] } }), all)).toBe(false);
  });

  it("describes where each board lives", () => {
    const vaults = [{ id: "v1", name: "Notes" }];
    expect(L.boardDetail(local, all, vaults)).toMatch(/stored in BRAIN2/);
    expect(L.boardDetail(vault, all, vaults)).toBe("Notes · Boards/Plan.md");
    expect(L.boardDetail(vault, all, [])).toBe("Missing vault · Boards/Plan.md");
    expect(L.boardDetail(gh, all, vaults)).toBe("Live from GitHub · columns from “Status”");
    expect(L.boardDetail(board("G", { kind: "github", config: { owner: "me", number: 1, field: "Stage" } }), all, vaults))
      .toBe("Live from GitHub · columns from “Stage”");
    expect(L.boardDetail(merged, all, vaults)).toBe("Sprint + Roadmap (1 removed)");
    expect(L.boardDetail(board("E", { kind: "merged", config: { boards: [] } }), all, vaults)).toBe("No boards left to merge");
  });

  it("explains delete the way BoardService.delete works", () => {
    const m = L.deleteMessage(local, all);
    expect(m).toMatch(/markdown file and all its cards are removed/);
    expect(m).toMatch(/taken out of the merged board “All”/);
    expect(L.deleteMessage(vault, all)).toMatch(/kanban file stays in the vault \(Boards\/Plan.md\)/);
    expect(L.deleteMessage(gh, all)).toMatch(/project on GitHub \(acme #7\) is not affected/);
    expect(L.deleteMessage(merged, all)).toMatch(/boards it merges are not affected/);
    expect(L.mergedUsing(vault, all)).toEqual([]);
  });

  it("summarises sync results", () => {
    const part = (over = {}) => ({ id: "x", name: "X", kind: "local" as const, ok: true, lanes: 2, cards: 3, ...over });
    expect(L.syncSummary({ parts: [part()] })).toMatchObject({ ok: true, level: "ok", title: "Up to date: 3 cards in 2 columns", details: [] });
    const mixed = L.syncSummary({ parts: [part(), part({ name: "Y", ok: false, error: "boom" })] });
    expect(mixed).toMatchObject({ level: "warn", title: "Up to date: 3 cards in 2 columns, 1 failed" });
    expect(mixed.details).toEqual(["X: 3 cards in 2 columns", "Y: boom"]);
    expect(L.syncSummary({ parts: [part({ ok: false, error: "gh missing" })] })).toMatchObject({ level: "error", details: ["gh missing"] });
    expect(L.syncSummary({ parts: [] })).toMatchObject({ level: "error", title: "Nothing to sync" });
  });

  it("totals", () => {
    expect(L.boardsTotalsText(all)).toBe("4 boards · 1 GitHub · 1 merged");
    expect(L.boardsTotalsText([local])).toBe("1 board");
  });
});

describe("Settings → Boards actions", () => {
  it("syncs a local board: re-reads it and tells open views", async () => {
    const seen: unknown[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener("brain2:board-source-changed", on);
    const r = await A.syncFromSettings(local, all);
    window.removeEventListener("brain2:board-source-changed", on);
    expect(load).toHaveBeenCalled();
    expect(content).toHaveBeenCalledWith("Sprint");
    expect(r.parts).toEqual([{ id: "Sprint", name: "Sprint", kind: "local", ok: true, lanes: 2, cards: 3 }]);
    expect(seen).toEqual([{ board_id: "Sprint" }]);
  });

  it("syncs a GitHub board from GitHub and a vault board from its file", async () => {
    const r = await A.syncFromSettings(gh, all);
    expect(github).toHaveBeenCalledWith("Roadmap");
    expect(r.parts[0]).toMatchObject({ ok: true, lanes: 2, cards: 2, url: "https://github.com/orgs/acme/projects/7" });
    await A.syncFromSettings(vault, all);
    expect(readFile).toHaveBeenCalledWith("v1", "Boards/Plan.md");
  });

  it("syncs each source of a merged board, using the reloaded list, and reports failures", async () => {
    boards = all;
    github.mockRejectedValueOnce(new Error("Sign in to GitHub"));
    const r = await A.syncFromSettings(merged, []);
    expect(r.parts.map((p) => [p.id, p.ok])).toEqual([["Sprint", true], ["Roadmap", false]]);
    expect(r.parts[1].error).toBe("Sign in to GitHub");
  });

  it("deletes after confirmation and leaves an open board page", async () => {
    route = { module: "board", boardId: "Sprint" };
    expect(await A.deleteFromSettings(local, all)).toBe(true);
    expect(confirm).toHaveBeenCalledWith("Delete board", expect.stringContaining("“Sprint”"), { okLabel: "Delete", danger: true });
    expect(remove).toHaveBeenCalledWith("Sprint");
    expect(navigate).toHaveBeenCalledWith({ module: "boards" });
    expect(load).toHaveBeenCalled();
    expect(toast).toHaveBeenCalled();
  });

  it("does nothing when delete is cancelled", async () => {
    confirm.mockResolvedValueOnce(false);
    expect(await A.deleteFromSettings(local, all)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it("opens a board and closes Settings", () => {
    A.goToBoard("Sprint");
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "board", boardId: "Sprint" });
  });
});
