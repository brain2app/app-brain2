// File changed (trigger.file): pure helpers for the inspector, the canvas summary, the monitor and the vault file
// picker. Mirrors backend/brain2/workflows/filewatch.py: data {vault_id, path, watch_seconds (default 60, min 5)};
// every watch time the file's MD5 is compared with the baseline, a different hash starts the workflow.
import type { FileEntry } from "../lib/types";
import type { FileWatchStatus } from "../lib/workflowTypes";
import { fuzzyScore } from "../lib/fuzzy";
import { describePause, formatWait, type Tone } from "./always";

export const DEFAULT_WATCH = 60;
export const MIN_WATCH = 5;
export const MAX_WATCH = 7 * 24 * 3600;

/** How often the file is checked, in seconds, as the backend reads it. */
export function watchOf(d: Record<string, unknown>): number {
  for (const k of ["watch_seconds", "interval_seconds"]) {
    const v = d[k];
    if (v === undefined || v === null || typeof v === "boolean" || v === "") continue;
    const n = Math.trunc(Number(v));
    if (Number.isFinite(n) && n > 0) return Math.max(MIN_WATCH, Math.min(MAX_WATCH, n));
  }
  return DEFAULT_WATCH;
}

/** Last part of a path: "Inbox/Todo.md" -> "Todo.md". */
export const baseName = (p: string) => p.split("/").pop() || p;
/** Folder of a path ("" at the vault root). */
export const folderOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Canvas summary, most useful part first because the node cuts it: "Todo.md · every 1 min · Notes".
 * A vault that is gone is said up front: "Missing vault · Todo.md · every 1 min". */
export function fileSummary(d: Record<string, unknown>, vaultName?: string): string {
  const path = typeof d.path === "string" ? d.path : "";
  if (!d.vault_id || !path) return "Pick a file to watch";
  const every = `every ${describePause(watchOf(d))}`;
  return vaultName ? `${baseName(path)} · ${every} · ${vaultName}` : `Missing vault · ${baseName(path)} · ${every}`;
}

/** Which characters of `text` a fuzzy `query` matched (same greedy walk as fuzzyScore), for highlighting.
 * Empty when the query doesn't match. */
export function matchIndices(query: string, text: string): Set<number> {
  const q = query.toLowerCase().replace(/\s+/g, "");
  const t = text.toLowerCase();
  const out = new Set<number>();
  let ti = 0;
  for (const ch of q) {
    const idx = t.indexOf(ch, ti);
    if (idx < 0) return new Set();
    out.add(idx);
    ti = idx + 1;
  }
  return out;
}

/** One file of any vault, as the picker lists it. */
export interface VaultFile {
  vaultId: string;
  vault: string;
  path: string;
  title?: string | null;
  kind?: string;
}

export function toVaultFiles(vaultId: string, vault: string, files: Pick<FileEntry, "path" | "title" | "kind">[]): VaultFile[] {
  return files.map((f) => ({ vaultId, vault, path: f.path, title: f.title, kind: f.kind }));
}

/** Search the files of every vault: fuzzy on "vault/path" (the path counts most); empty query = the first files
 * in the order given (most recently changed first, vault by vault). */
export function searchVaultFiles(files: VaultFile[], query: string, limit = 50): VaultFile[] {
  const q = query.trim();
  if (!q) return files.slice(0, limit);
  return files
    .map((f) => {
      const onPath = fuzzyScore(q, f.path.replace(/\.(md|markdown)$/i, ""));
      const onAll = fuzzyScore(q, `${f.vault}/${f.path}`);
      const score = onPath !== null ? onPath + 2 : onAll;
      return { f, score };
    })
    .filter((x): x is { f: VaultFile; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.f);
}

/** What the inspector and the monitor say about a watch: an icon, a sentence and a tone. */
export function watchStatusText(st: Pick<FileWatchStatus, "state" | "warning" | "next_check_at" | "changed_at" | "watch_seconds">,
  now: Date = new Date()): { icon: string; text: string; tone: Tone } {
  const wait = st.next_check_at ? (new Date(st.next_check_at).getTime() - now.getTime()) / 1000 : 0;
  const next = st.next_check_at && wait >= 1 ? ` Next check in ${formatWait(wait)}.` : "";
  const last = st.changed_at ? ` Last change seen ${new Date(st.changed_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}.` : "";
  switch (st.state) {
    case "off":
      return { icon: "pause_circle", text: "The workflow is off: turn it on to watch the file.", tone: "idle" };
    case "unset":
      return { icon: "draft", text: "Pick a file to watch.", tone: "idle" };
    case "pending":
      return { icon: "hourglass_top", text: "Checks the file at the next tick.", tone: "ok" };
    case "baseline":
      return { icon: "fingerprint", text: `Took the file's fingerprint: a change starts the workflow.${next}`, tone: "ok" };
    case "watching":
      return { icon: "visibility", text: `No change.${next}${last}`, tone: "ok" };
    case "changed":
      return { icon: "bolt", text: `Changed: the workflow started.${next}`, tone: "ok" };
    case "busy":
      return { icon: "hourglass_top", text: "Changed: waits for the workflow's current run to finish.", tone: "idle" };
    case "missing":
      return { icon: "warning", text: st.warning || "The file doesn't exist.", tone: "warn" };
    case "error":
      return { icon: "error", text: st.warning || "Can't read the file.", tone: "error" };
    default:
      return { icon: "help", text: "", tone: "idle" };
  }
}
