// Terminal panel state: which backend terminals exist, which one is shown, panel size.
import { create } from "zustand";
import { api } from "../lib/api";
import { dirname } from "../lib/links";
import type { TerminalInfo } from "../lib/repoTypes";
import { useRepos } from "../repos/store";
import { reportError, useApp, useWorkspace } from "../store";
import { pruneSessions } from "./sessions";
import { keepSelection } from "./selection";

const HEIGHT_KEY = "brain2.terminal.height";
const OPEN_KEY = "brain2.terminal.open";
const COLS_KEY = "brain2.terminal.cols";
const ORDER_KEY = "brain2.terminal.order";
export const MAX_COLS = 4;

function storedOrder(): string[] {
  try {
    const v = JSON.parse(stored(ORDER_KEY, "[]"));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Terminals in the user's order (drag and drop); new ones go last. Saves the order. */
function sortByOrder(terminals: TerminalInfo[], order: string[]) {
  const rank = new Map(order.map((id, i) => [id, i]));
  const sorted = terminals
    .map((t, i) => ({ t, r: rank.get(t.id) ?? order.length + i }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.t);
  store(ORDER_KEY, JSON.stringify(sorted.map((t) => t.id)));
  return sorted;
}

function storedCols(): Record<string, number> {
  try {
    const v = JSON.parse(stored(COLS_KEY, "{}"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function stored(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

interface TerminalState {
  terminals: TerminalInfo[];
  /** The terminal the user activated: the only one that may take the keyboard focus (never a background one). */
  focusId: string | null;
  /** The focused terminal (in whichever column). */
  activeId: string | null;
  /** Side-by-side columns: terminal id -> column index (missing = 0). */
  cols: Record<string, number>;
  /** The terminal shown in each column. */
  shown: Record<number, string>;
  open: boolean;
  maximized: boolean;
  height: number;
  refresh(): Promise<void>;
  setOpen(open: boolean): void;
  toggle(): void;
  setHeight(h: number): void;
  setMaximized(m: boolean): void;
  activate(id: string): void;
  /** New terminal tab; cd's into `cwd` when given. */
  create(opts?: { cwd?: string; title?: string; key?: string }): Promise<TerminalInfo | null>;
  close(id: string): Promise<void>;
  rename(id: string, title: string): Promise<void>;
  /** Show (and create if needed) the terminal registered under `key`. */
  showKey(key: string, title: string, cwd?: string): Promise<TerminalInfo | null>;
  /** Open a terminal positioned in `folder` (reuses the tab for that folder). */
  openAt(folder: string, title?: string): Promise<void>;
  /** Activate the terminal with this id once it is known (after an action created it). */
  reveal(id: string): Promise<void>;
  /** Move a terminal one column left (-1) or right (+1), opening a new column at the edge. */
  move(id: string, dir: -1 | 1): void;
  canMove(id: string, dir: -1 | 1): boolean;
  /** Drag and drop: put a terminal before/after another one, in that one's column. */
  place(id: string, targetId: string, after: boolean): void;
  /** Drag and drop onto a pane: move a terminal into column `col` (-1 or the next index = a new column). */
  toColumn(id: string, col: number): void;
  /** A new terminal in the same folder, next to this one. */
  duplicate(id: string): Promise<void>;
}

const colOf = (cols: Record<string, number>, id: string) => cols[id] ?? 0;

/** Columns renumbered 0..n-1 (no gaps) and a shown terminal for each. */
function layout(terminals: TerminalInfo[], cols: Record<string, number>, shown: Record<number, string>, activeId: string | null) {
  const used = [...new Set(terminals.map((t) => colOf(cols, t.id)))].sort((a, b) => a - b);
  const remap = new Map(used.map((c, i) => [c, i]));
  const nextCols: Record<string, number> = {};
  for (const t of terminals) {
    const c = remap.get(colOf(cols, t.id))!;
    if (c) nextCols[t.id] = c;
  }
  const nextShown: Record<number, string> = {};
  used.forEach((old, i) => {
    const inCol = terminals.filter((t) => colOf(nextCols, t.id) === i);
    nextShown[i] = inCol.find((t) => t.id === shown[old])?.id ?? inCol.at(-1)!.id;
  });
  if (activeId && terminals.some((t) => t.id === activeId)) nextShown[colOf(nextCols, activeId)] = activeId;
  store(COLS_KEY, JSON.stringify(nextCols));
  return { cols: nextCols, shown: nextShown };
}

export const useTerminals = create<TerminalState>((set, get) => ({
  terminals: [],
  activeId: null,
  focusId: null,
  cols: storedCols(),
  shown: {},
  open: stored(OPEN_KEY, "0") === "1",
  maximized: false,
  height: Number(stored(HEIGHT_KEY, "260")) || 260,

  async refresh() {
    const terminals = sortByOrder(await api.terminals(), get().terminals.length ? get().terminals.map((t) => t.id) : storedOrder());
    pruneSessions(new Set(terminals.map((t) => t.id)));
    const { activeId, focusId } = keepSelection(terminals.map((t) => t.id), get().activeId, get().focusId);
    set({ terminals, activeId, focusId, ...layout(terminals, get().cols, get().shown, activeId) });
  },
  setOpen(open) {
    store(OPEN_KEY, open ? "1" : "0");
    const opening = open && !get().open;
    set({ open, maximized: open ? get().maximized : false });
    if (!opening) return;
    // Opening the panel shows a terminal in the folder you're looking at (the focused note's folder,
    // the vault, the repo), reusing one that is already there.
    const folder = contextFolder();
    const same = (a: string) => !!folder && a.replace(/[\\/]+$/, "") === folder.replace(/[\\/]+$/, "");
    const existing = get().terminals.find((t) => t.alive && same(t.cwd));
    if (existing) get().activate(existing.id);
    else if (folder) get().openAt(folder).catch(reportError);
    else if (!get().terminals.length) get().create().catch(reportError);
    // Opening the panel is the user's action: the terminal already shown takes the focus.
    else if (get().activeId) get().activate(get().activeId!);
  },
  toggle() {
    get().setOpen(!get().open);
  },
  setHeight(height) {
    const h = Math.max(120, Math.min(height, window.innerHeight - 160));
    store(HEIGHT_KEY, String(Math.round(h)));
    set({ height: h });
  },
  setMaximized(maximized) {
    set({ maximized });
  },
  activate(id) {
    set({ activeId: id, focusId: id, open: true, shown: { ...get().shown, [colOf(get().cols, id)]: id } });
    store(OPEN_KEY, "1");
  },
  async create(opts = {}) {
    try {
      const info = await api.createTerminal(opts);
      // New terminals open in the focused column.
      const col = get().activeId ? colOf(get().cols, get().activeId!) : 0;
      if (col) set({ cols: { ...get().cols, [info.id]: col } });
      await get().refresh();
      get().activate(info.id);
      return info;
    } catch (e) {
      reportError(e);
      return null;
    }
  },
  async close(id) {
    try {
      await api.closeTerminal(id);
    } catch {
      /* already gone */
    }
    await get().refresh();
    // Closing a tab is the user's action: the terminal that takes its place gets the focus, as before.
    set({ focusId: get().activeId });
  },
  async rename(id, title) {
    await api.renameTerminal(id, title);
    await get().refresh();
  },
  async showKey(key, title, cwd) {
    const existing = get().terminals.find((t) => t.key === key && t.alive);
    if (existing) {
      get().activate(existing.id);
      return existing;
    }
    return get().create({ key, title, cwd });
  },
  async openAt(folder, title) {
    // Always a new terminal, so the user can open as many as they want at the same place.
    await get().create({ cwd: folder, title: title ?? (folder.split(/[\\/]/).filter(Boolean).pop() || folder) });
  },
  async reveal(id) {
    if (!get().terminals.some((t) => t.id === id)) await get().refresh();
    get().activate(id);
  },
  canMove(id, dir) {
    const { terminals, cols } = get();
    const c = colOf(cols, id);
    const last = Math.max(0, ...terminals.map((t) => colOf(cols, t.id)));
    const alone = terminals.filter((t) => colOf(cols, t.id) === c).length === 1;
    if (dir < 0) return c > 0 || (!alone && last + 1 < MAX_COLS);
    return c < last || (!alone && last + 1 < MAX_COLS);
  },
  move(id, dir) {
    if (!get().canMove(id, dir)) return;
    get().toColumn(id, colOf(get().cols, id) + dir);
  },
  toColumn(id, col) {
    const { terminals } = get();
    let cols = { ...get().cols };
    const last = Math.max(0, ...terminals.map((t) => colOf(cols, t.id)));
    if (col > last + 1 || (col > last && last + 1 >= MAX_COLS)) return;
    if (col < 0) {
      if (last + 1 >= MAX_COLS) return;
      // A new column on the left: everything else shifts right.
      cols = Object.fromEntries(terminals.map((t) => [t.id, colOf(cols, t.id) + 1]));
      cols[id] = 0;
    } else cols[id] = col;
    // A drag or move is the user's action: the moved terminal takes the focus when it remounts.
    set({ activeId: id, focusId: id, ...layout(terminals, cols, get().shown, id) });
  },
  place(id, targetId, after) {
    if (id === targetId) return;
    const rest = get().terminals.filter((t) => t.id !== id);
    const moving = get().terminals.find((t) => t.id === id);
    const at = rest.findIndex((t) => t.id === targetId);
    if (!moving || at < 0) return;
    rest.splice(after ? at + 1 : at, 0, moving);
    const terminals = sortByOrder(rest, rest.map((t) => t.id));
    const cols = { ...get().cols, [id]: colOf(get().cols, targetId) };
    set({ terminals, activeId: id, focusId: id, ...layout(terminals, cols, get().shown, id) });
  },
  async duplicate(id) {
    const src = get().terminals.find((t) => t.id === id);
    if (!src) return;
    get().activate(id); // so the copy opens in the same column
    await get().create({ cwd: src.cwd, title: `${src.title} copy` });
  },
}));

/** The folder the user is "looking at": the active note's folder, the vault, or the open repo. */
export function contextFolder(): string | undefined {
  const app = useApp.getState();
  const route = app.route;
  if (route.module === "vault") {
    const vault = app.vaults.find((v) => v.id === route.vaultId);
    if (!vault) return undefined;
    const tab = useWorkspace.getState().activeTab();
    const rel = tab?.type === "file" && tab.path ? dirname(tab.path) : "";
    return rel ? joinPath(vault.path, rel) : vault.path;
  }
  if (route.module === "repo") return useRepos.getState().repos.find((r) => r.id === route.repoId)?.path;
  if (route.module === "repos") return app.settings.reposFolder || undefined;
  return undefined;
}

export function joinPath(root: string, rel: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return [root.replace(/[\\/]+$/, ""), ...rel.split("/").filter(Boolean)].join(sep);
}

export function openTerminalHere() {
  const folder = contextFolder();
  const t = useTerminals.getState();
  if (folder) t.openAt(folder).catch(reportError);
  else t.create().catch(reportError);
}
