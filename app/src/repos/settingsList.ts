// Settings → Repos: pure helpers for the list (order, branch, ahead/behind), Sync results and the remove dialog.
import type { Repo } from "../lib/repoTypes";

export interface SyncResult {
  ok: boolean;
  steps: { command: string; code: number; error?: string }[];
  warnings: string[];
}

const byNickname = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Repos by nickname, A to Z: the order of every repo list in the app. Does not mutate. */
export function sortRepos<T extends Pick<Repo, "name">>(repos: T[]): T[] {
  return [...repos].sort((a, b) => byNickname.compare(a.name, b.name));
}

/** The checked-out branch, or why there is none. */
export function branchText(repo: Repo): string {
  if (!repo.exists) return "Folder missing";
  if (!repo.is_git) return "Not a Git repository";
  if (!repo.branch || repo.branch === "(detached)") return "Detached HEAD";
  return repo.branch;
}

/** "↑2 ↓1" against the upstream; "Up to date" when even; "" when there is no upstream to compare with. */
export function aheadBehindText(repo: Repo): string {
  if (!repo.is_git || !repo.upstream) return "";
  const parts: string[] = [];
  if (repo.ahead) parts.push(`↑${repo.ahead}`);
  if (repo.behind) parts.push(`↓${repo.behind}`);
  return parts.length ? parts.join(" ") : "Up to date";
}

/** Long form for the tooltip. */
export function aheadBehindTitle(repo: Repo): string | undefined {
  if (!repo.is_git || !repo.upstream) return undefined;
  const bits = [`${repo.ahead} commit${repo.ahead === 1 ? "" : "s"} ahead`, `${repo.behind} behind`];
  return `${bits.join(", ")} ${repo.upstream}`;
}

/** Whether Sync can run, and why not. */
export function syncBlocker(repo: Repo): string | null {
  if (!repo.exists) return "The folder is missing";
  if (!repo.is_git) return "Not a Git repository";
  if (!repo.remote) return "Local only: no remote to sync with";
  return null;
}

/** One-line headline plus detail lines (warnings, failed steps) for a Sync result. `level` drives the colour. */
export function syncSummary(result: SyncResult): { ok: boolean; level: "ok" | "warn" | "error"; title: string; details: string[] } {
  const failed = result.steps.filter((s) => s.code !== 0);
  const details = [...new Set([
    ...result.warnings,
    ...failed.map((s) => `${s.command}${s.error ? `: ${s.error.split("\n").filter(Boolean).pop()}` : ` (exit ${s.code})`}`),
  ])];
  const ran = result.steps.length;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (result.ok && !details.length) return { ok: true, level: "ok", title: `In sync · ${plural(ran, "step")} ran`, details };
  if (failed.length) return { ok: false, level: "error", title: `Sync stopped: ${plural(failed.length, "step")} failed`, details };
  if (details.length) return { ok: false, level: "warn", title: `Synced with ${plural(details.length, "warning")}`, details };
  return { ok: false, level: "error", title: "Sync did not finish", details };
}

/** "3 repos · 1 needs attention" */
export function reposTotalsText(repos: Repo[]): string {
  const n = repos.length;
  const attention = repos.filter((r) => ["missing", "not-a-repo", "diverged", "behind", "ahead", "changes"].includes(r.state)).length;
  return `${n} repo${n === 1 ? "" : "s"}${attention ? ` · ${attention} need${attention === 1 ? "s" : ""} attention` : ""}`;
}

/** What the remove dialog's main button says. */
export function removeButtonLabel(deleteFiles: boolean, canTrash: boolean): string {
  if (!deleteFiles) return "Remove from BRAIN2";
  return canTrash ? "Remove and move folder to Trash" : "Remove and delete folder";
}

/** Work the user would lose by deleting the folder (unpushed commits, uncommitted changes), or "". */
export function lossWarning(repo: Repo): string {
  const bits: string[] = [];
  if (repo.ahead) bits.push(`${repo.ahead} unpushed commit${repo.ahead === 1 ? "" : "s"}`);
  if (repo.changes) bits.push(`${repo.changes} uncommitted change${repo.changes === 1 ? "" : "s"}`);
  return bits.length ? `This repo has ${bits.join(" and ")} that would be lost.` : "";
}
