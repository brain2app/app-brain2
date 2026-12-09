// Settings → Boards actions: sync (re-read a board's content and refresh open views), delete (after confirming), open.
import { api, boardApi } from "../lib/api";
import type { BoardInfo } from "../lib/boardTypes";
import { parseBoard } from "../kanban/format";
import { confirmDialog, useApp } from "../store";
import { type BoardSyncPart, type BoardSyncResult, deleteMessage, mergedSources } from "./settingsList";
import { SOURCE_CHANGED, type SourceChange, useBoards } from "./store";

async function refreshList() {
  await useBoards.getState().load().catch(() => undefined);
}

/** Tells open board views (Boards module, merged boards) that this board's content should be read again. */
function announce(b: BoardInfo) {
  const detail: SourceChange = b.kind === "vault"
    ? { vault_id: b.config.vault_id, paths: b.config.path ? [b.config.path] : [] }
    : { board_id: b.id };
  window.dispatchEvent(new CustomEvent(SOURCE_CHANGED, { detail }));
}

/** Reads one non-merged board's content again (file, vault file or GitHub project) and counts its columns and cards. */
async function syncOne(b: BoardInfo): Promise<BoardSyncPart> {
  const base = { id: b.id, name: b.name, kind: b.kind };
  try {
    if (b.kind === "github") {
      const gh = await boardApi.github(b.id);
      const cards = gh.lanes.reduce((n, l) => n + l.cards.length, 0);
      return { ...base, ok: true, lanes: gh.lanes.length, cards, url: gh.project.url };
    }
    const text = b.kind === "local"
      ? (await boardApi.content(b.id)).content
      : (await api.readFile(b.config.vault_id ?? "", b.config.path ?? "")).content ?? "";
    const board = parseBoard(text);
    return { ...base, ok: true, lanes: board.lanes.length, cards: board.lanes.reduce((n, l) => n + l.cards.length, 0) };
  } catch (e) {
    return { ...base, ok: false, lanes: 0, cards: 0, error: e instanceof Error ? e.message : String(e) };
  } finally {
    announce(b);
  }
}

/**
 * Sync from Settings: refreshes the board list, reads the board's content again (each source of a merged board)
 * and makes open views reload it. Nothing is written.
 */
export async function syncFromSettings(b: BoardInfo, all: BoardInfo[]): Promise<BoardSyncResult> {
  await refreshList();
  const fresh = useBoards.getState().boards;
  const list = fresh.length ? fresh : all;
  const current = list.find((x) => x.id === b.id) ?? b;
  const targets = current.kind === "merged" ? mergedSources(current, list).boards : [current];
  const parts = await Promise.all(targets.map(syncOne));
  if (current.kind === "merged") announce(current);
  return { parts };
}

/** Asks, then deletes through BoardService.delete (local file removed, merged boards cleaned up). */
export async function deleteFromSettings(b: BoardInfo, all: BoardInfo[]): Promise<boolean> {
  const ok = await confirmDialog("Delete board", deleteMessage(b, all), { okLabel: "Delete", danger: true });
  if (!ok) return false;
  await boardApi.remove(b.id);
  const app = useApp.getState();
  if (app.route.module === "board" && app.route.boardId === b.id) app.navigate({ module: "boards" });
  await refreshList();
  app.toast(`${b.name} deleted`);
  return true;
}

/** Closes Settings and opens the board. */
export function goToBoard(boardId: string) {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "board", boardId });
}

/** Closes Settings and opens the Boards home (to create one). */
export function goToBoards() {
  useApp.setState({ settingsSection: null });
  useApp.getState().navigate({ module: "boards" });
}
