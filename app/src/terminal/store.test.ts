import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalInfo } from "../lib/repoTypes";

const listed: { terminals: TerminalInfo[] } = { terminals: [] };

vi.mock("../lib/api", () => ({
  api: {
    terminals: vi.fn(async () => listed.terminals),
    createTerminal: vi.fn(),
    closeTerminal: vi.fn(async () => undefined),
    renameTerminal: vi.fn(async () => undefined),
  },
}));
vi.mock("../repos/store", () => ({ useRepos: { getState: () => ({ repos: [] }) } }));
vi.mock("../store", () => ({
  reportError: vi.fn(),
  // No folder context: a module that is neither a vault, a repo nor the repos list.
  useApp: { getState: () => ({ route: { module: "home" }, vaults: [], settings: {} }) },
  useWorkspace: { getState: () => ({ activeTab: () => null }) },
}));
vi.mock("./sessions", () => ({ pruneSessions: vi.fn() }));

const { useTerminals } = await import("./store");

const term = (id: string): TerminalInfo => ({
  id,
  title: id,
  cwd: `/tmp/${id}`,
  key: null,
  shell: "zsh",
  flavor: "shell",
  alive: true,
  created_at: 0,
});

describe("terminal store focus", () => {
  beforeEach(async () => {
    listed.terminals = [term("a"), term("b"), term("c")];
    useTerminals.setState({ terminals: [], activeId: null, focusId: null, cols: {}, shown: {}, open: false });
    // As after a reload: the terminals come from a refresh, so none of them has the focus.
    await useTerminals.getState().refresh();
  });

  it("a refresh-created (background) terminal never gets the focus", async () => {
    useTerminals.getState().activate("a");
    listed.terminals = [...listed.terminals, term("wf")];
    await useTerminals.getState().refresh();
    expect(useTerminals.getState().activeId).toBe("a");
    expect(useTerminals.getState().focusId).toBe("a");
    useTerminals.setState({ focusId: null });
    await useTerminals.getState().refresh();
    expect(useTerminals.getState().focusId).toBeNull();
  });

  it("dragging a tab to another column focuses it", () => {
    expect(useTerminals.getState().focusId).toBeNull();
    useTerminals.getState().toColumn("b", 1);
    const s = useTerminals.getState();
    expect(s.activeId).toBe("b");
    expect(s.focusId).toBe(s.activeId);
  });

  it("moving a tab with move() focuses it", () => {
    useTerminals.getState().move("a", 1);
    const s = useTerminals.getState();
    expect(s.activeId).toBe("a");
    expect(s.focusId).toBe("a");
  });

  it("dropping a tab at another position focuses it", () => {
    useTerminals.getState().place("a", "c", true);
    const s = useTerminals.getState();
    expect(s.terminals.map((t) => t.id)).toEqual(["b", "c", "a"]);
    expect(s.activeId).toBe("a");
    expect(s.focusId).toBe(s.activeId);
  });

  it("opening the panel with no folder context focuses the active terminal", () => {
    expect(useTerminals.getState().focusId).toBeNull();
    useTerminals.getState().setOpen(true);
    const s = useTerminals.getState();
    expect(s.open).toBe(true);
    expect(s.activeId).toBe("c");
    expect(s.focusId).toBe(s.activeId);
  });
});
