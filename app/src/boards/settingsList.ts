// Settings → Boards: pure helpers for the list (kind badges, details, merged sources, sync result, delete text).
import type { BoardInfo, BoardKind } from "../lib/boardTypes";

export const KIND_LABEL: Record<BoardKind, string> = {
  local: "Local",
  vault: "Vault",
  github: "GitHub project",
  merged: "Merged",
};

export const KIND_ICON: Record<BoardKind, string> = {
  local: "view_kanban",
  vault: "inventory_2",
  github: "hub",
  merged: "join",
};

/** Same order as the Boards home (sort_order, then name), without mutating the input. */
export function sortBoards(list: BoardInfo[]): BoardInfo[] {
  return [...list].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** "owner #7" for a GitHub project board, null otherwise. */
export function githubRef(b: BoardInfo): string | null {
  if (b.kind !== "github" || !b.config.owner) return null;
  return b.config.number != null ? `${b.config.owner} #${b.config.number}` : b.config.owner;
}

/** The boards a merged board shows (in its order), plus how many of its sources no longer exist. */
export function mergedSources(b: BoardInfo, all: BoardInfo[]): { boards: BoardInfo[]; missing: number } {
  if (b.kind !== "merged") return { boards: [], missing: 0 };
  const ids = b.config.boards ?? [];
  const boards = ids.map((id) => all.find((x) => x.id === id)).filter((x): x is BoardInfo => !!x);
  return { boards, missing: ids.length - boards.length };
}

/** True for GitHub project boards and merged boards that show a GitHub project. */
export function usesGithub(b: BoardInfo, all: BoardInfo[]): boolean {
  return b.kind === "github" || mergedSources(b, all).boards.some((x) => x.kind === "github");
}

/** Badges for a board: its kind, and "GitHub" on a merged board that includes a GitHub project. */
export function boardBadges(b: BoardInfo, all: BoardInfo[]): { kind: BoardKind; label: string; title: string }[] {
  const out = [{ kind: b.kind, label: KIND_LABEL[b.kind], title: kindTitle(b.kind) }];
  if (b.kind === "merged" && usesGithub(b, all)) {
    out.push({ kind: "github", label: "GitHub", title: "Includes a GitHub project" });
  }
  return out;
}

function kindTitle(kind: BoardKind): string {
  if (kind === "local") return "Markdown board stored in BRAIN2";
  if (kind === "vault") return "Linked to a kanban file in a vault";
  if (kind === "github") return "Live view of a GitHub project";
  return "Several boards shown together";
}

/** One line under the name: where the board's cards live. */
export function boardDetail(b: BoardInfo, all: BoardInfo[], vaults: { id: string; name: string }[]): string {
  if (b.kind === "local") return "Markdown file stored in BRAIN2";
  if (b.kind === "vault") {
    const vault = vaults.find((v) => v.id === b.config.vault_id)?.name ?? "Missing vault";
    return `${vault} · ${b.config.path ?? ""}`;
  }
  if (b.kind === "github") {
    return `Live from GitHub · columns from “${b.config.field || "Status"}”`;
  }
  const { boards, missing } = mergedSources(b, all);
  if (!boards.length) return "No boards left to merge";
  const names = boards.map((x) => x.name).join(" + ");
  return missing ? `${names} (${missing} removed)` : names;
}

/** Merged boards that include this board (deleting it removes it from them). */
export function mergedUsing(b: BoardInfo, all: BoardInfo[]): BoardInfo[] {
  return all.filter((m) => m.kind === "merged" && m.id !== b.id && (m.config.boards ?? []).includes(b.id));
}

/** Confirmation text for Delete, matching BoardService.delete: what is removed and what stays. */
export function deleteMessage(b: BoardInfo, all: BoardInfo[]): string {
  const what =
    b.kind === "local"
      ? "Its markdown file and all its cards are removed from BRAIN2. This cannot be undone."
      : b.kind === "vault"
        ? `The kanban file stays in the vault${b.config.path ? ` (${b.config.path})` : ""}.`
        : b.kind === "github"
          ? `The project on GitHub${githubRef(b) ? ` (${githubRef(b)})` : ""} is not affected.`
          : "The boards it merges are not affected.";
  const used = mergedUsing(b, all);
  const merged = used.length
    ? ` It is also taken out of the merged board${used.length === 1 ? "" : "s"} ${used.map((m) => `“${m.name}”`).join(", ")}.`
    : "";
  return `Delete “${b.name}”? ${what}${merged}`;
}

export interface BoardSyncPart {
  id: string;
  name: string;
  kind: BoardKind;
  ok: boolean;
  lanes: number;
  cards: number;
  error?: string;
  url?: string | null;
}

export interface BoardSyncResult {
  parts: BoardSyncPart[];
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function syncSummary(r: BoardSyncResult): { ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[] } {
  const good = r.parts.filter((p) => p.ok);
  const bad = r.parts.filter((p) => !p.ok);
  const lanes = good.reduce((n, p) => n + p.lanes, 0);
  const cards = good.reduce((n, p) => n + p.cards, 0);
  const multi = r.parts.length > 1;
  const details = [
    ...(multi ? good.map((p) => `${p.name}: ${plural(p.cards, "card")} in ${plural(p.lanes, "column")}`) : []),
    ...bad.map((p) => (multi ? `${p.name}: ${p.error}` : p.error ?? "Unknown error")),
  ];
  if (!r.parts.length) return { ok: false, level: "error", title: "Nothing to sync", details: ["This merged board has no boards left."] };
  if (!good.length) return { ok: false, level: "error", title: "Sync failed", details };
  const title = `Up to date: ${plural(cards, "card")} in ${plural(lanes, "column")}`;
  if (bad.length) return { ok: false, level: "warn", title: `${title}, ${bad.length} failed`, details };
  return { ok: true, level: "ok", title, details };
}

export function boardsTotalsText(list: BoardInfo[]): string {
  const parts = [plural(list.length, "board")];
  const gh = list.filter((b) => b.kind === "github").length;
  const merged = list.filter((b) => b.kind === "merged").length;
  if (gh) parts.push(`${gh} GitHub`);
  if (merged) parts.push(`${merged} merged`);
  return parts.join(" · ");
}
