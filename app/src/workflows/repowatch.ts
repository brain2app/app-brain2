// Repo changed (trigger.repo): pure helpers for the inspector, the canvas summary and the monitor, plus the small
// validation results that flag nodes on the canvas (the store is in repoChecks.ts). Mirrors backend/brain2/workflows/repowatch.py:
// data {source: local|remote, repo_id (local) | url (remote), branch ("" = current/default), watch_seconds (60)}.
// A legacy node ({repo_id} only) is local, on the repo's current branch.
import type { RepoValidation, RepoWatchStatus } from "../lib/workflowTypes";
import { describePause, formatWait, type Tone } from "./always";
import { watchOf } from "./filewatch";

export { watchOf };
export type RepoSource = "local" | "remote";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** local or remote; a node without `source` is local unless it only has a URL (as the backend reads it). */
export function sourceOf(d: Record<string, unknown>): RepoSource {
  const s = str(d.source).toLowerCase();
  if (s === "local" || s === "remote") return s;
  return str(d.url) && !str(d.repo_id) ? "remote" : "local";
}

const URL_RE = /^(https?:\/\/[^\s/]+\/\S+|ssh:\/\/\S+|git:\/\/\S+|file:\/\/\S+|[\w.-]+@[^\s:]+:\S+)$/;
/** A git URL the watch can read: https, ssh://, git://, file:// or user@host:path. */
export const isRepoUrl = (url: string) => URL_RE.test(url.trim()) && !url.trim().startsWith("-");

const BAD_BRANCH = /[\s~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|^-|\.$/;
/** A branch name git accepts ("" = the current / default branch). */
export const validBranch = (b: string) => b === "" || !BAD_BRANCH.test(b);

/** "https://github.com/me/app.git" -> "me/app"; "git@github.com:me/app.git" -> "me/app". */
export function repoLabel(url: string): string {
  let tail = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  if (/^[\w.-]+@[^\s:/]+:/.test(tail)) tail = tail.slice(tail.indexOf(":") + 1);
  const parts = tail.split(/[/:]/).filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : parts[parts.length - 1] ?? url;
}

/** What the node watches: [source, repo id or URL, branch], or null while it isn't set up. */
export function targetOf(d: Record<string, unknown>): [RepoSource, string, string] | null {
  const src = sourceOf(d);
  const where = str(src === "local" ? d.repo_id : d.url);
  return where ? [src, where, str(d.branch)] : null;
}

/** Canvas summary, most useful part first: "app · main · every 1 min". */
export function repoSummary(d: Record<string, unknown>, repoName?: string): string {
  const t = targetOf(d);
  if (!t) return sourceOf(d) === "remote" ? "Type a repo URL" : "Pick a repo";
  const [src, where, branch] = t;
  const name = src === "remote" ? repoLabel(where) : repoName ?? "Missing repo";
  const br = branch || (src === "local" ? "current branch" : "default branch");
  return `${name} · ${br} · every ${describePause(watchOf(d))}`;
}

/** A signature of what a validation checked, to know whether a result still applies to the node. */
export function validationKey(d: Record<string, unknown>): string {
  const t = targetOf(d);
  return t ? t.join("|") : "";
}

/** What the inspector and the monitor say about a watch. */
export function repoStatusText(st: Pick<RepoWatchStatus, "state" | "warning" | "next_check_at" | "changed_at" | "sha" | "resolved_branch">,
  now: Date = new Date()): { icon: string; text: string; tone: Tone } {
  const wait = st.next_check_at ? (new Date(st.next_check_at).getTime() - now.getTime()) / 1000 : 0;
  const next = st.next_check_at && wait >= 1 ? ` Next check in ${formatWait(wait)}.` : "";
  const at = st.sha ? ` at ${st.sha.slice(0, 7)}` : "";
  const br = st.resolved_branch ? `${st.resolved_branch}${at}` : `The branch${at}`;
  const last = st.changed_at ? ` Last new commit seen ${new Date(st.changed_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}.` : "";
  switch (st.state) {
    case "off":
      return { icon: "pause_circle", text: "The workflow is off: turn it on to watch the repo.", tone: "idle" };
    case "unset":
      return { icon: "account_tree", text: "Pick a repo to watch.", tone: "idle" };
    case "pending":
      return { icon: "hourglass_top", text: "Checks the repo at the next tick.", tone: "ok" };
    case "baseline":
      return { icon: "commit", text: `${br}: a new commit starts the workflow.${next}`, tone: "ok" };
    case "watching":
      return { icon: "visibility", text: `No new commit${st.resolved_branch || st.sha ? ` (${br.replace(/^The branch /, "")})` : ""}.${next}${last}`, tone: "ok" };
    case "changed":
      return { icon: "bolt", text: `New commit on ${br}: the workflow started.${next}`, tone: "ok" };
    case "busy":
      return { icon: "hourglass_top", text: "New commit: waits for the workflow's current run to finish.", tone: "idle" };
    case "missing":
      return { icon: "warning", text: st.warning || "The branch doesn't exist.", tone: "warn" };
    case "error":
      return { icon: "error", text: st.warning || "Can't read the repo.", tone: "error" };
    default:
      return { icon: "help", text: "", tone: "idle" };
  }
}

/** The status box in the inspector: an error or missing state whose warning the repo check box above already shows
 *  gets a short line (what's wrong · when it was checked) instead of repeating git's message; any other warning is
 *  shown in full but clamped by the editor (`clamp`), followed by when it was checked. */
export function repoStatusBox(
  st: Pick<RepoWatchStatus, "state" | "warning" | "next_check_at" | "changed_at" | "sha" | "resolved_branch" | "last_checked_at">,
  shownIssue: string | null | undefined,
  source: RepoSource,
  now: Date = new Date(),
): { icon: string; tone: Tone; text: string; when: string; clamp: boolean } {
  const base = repoStatusText(st, now);
  if (st.state !== "error" && st.state !== "missing") return { ...base, when: "", clamp: false };
  const ago = st.last_checked_at ? (now.getTime() - new Date(st.last_checked_at).getTime()) / 1000 : NaN;
  const wait = st.next_check_at ? (new Date(st.next_check_at).getTime() - now.getTime()) / 1000 : 0;
  const parts = [
    Number.isFinite(ago) ? `checked ${ago < 1 ? "just now" : `${formatWait(ago)} ago`}` : "",
    st.next_check_at && wait >= 1 ? `next check in ${formatWait(wait)}` : "",
  ].filter(Boolean);
  const when = parts.join(" · ");
  const headline = st.state === "error" ? "Can't read the repo" : "The branch doesn't exist";
  if (warningMatches(st.warning, shownIssue, source)) {
    return { icon: base.icon, tone: base.tone, text: when ? `${headline} · ${when}` : headline, when: "", clamp: false };
  }
  return { icon: base.icon, tone: base.tone, text: base.text, when: when ? when.charAt(0).toUpperCase() + when.slice(1) : "", clamp: true };
}

/** Does the watch's warning say the same thing as the validation problem already on screen? */
export function warningMatches(warning: string | null | undefined, issue: string | null | undefined, source: RepoSource): boolean {
  const w = (warning ?? "").trim();
  const i = (issue ?? "").trim();
  if (!i) return false;
  if (!w || w === i) return true;
  const generic = source === "local" ? "Can't read this repo" : "Can't read this remote repo";
  const tw = repoIssueTitle(w, source);
  return tw === repoIssueTitle(i, source) && tw !== generic;
}

// ---------------------------------------------------------------------------- validation results
export interface RepoCheck {
  /** validationKey() of the data that was checked. */
  key: string;
  pending: boolean;
  result?: RepoValidation;
}

/** The problem to flag on a node, from its last validation (null when fine, unchecked or out of date). */
export function repoIssue(check: RepoCheck | undefined, d: Record<string, unknown>): string | null {
  if (!check || check.pending || !check.result || check.key !== validationKey(d)) return null;
  return check.result.ok ? null : check.result.error || "Can't read this repo";
}

/** A short headline for a repo problem (the raw git message stays as the detail): what went wrong, in plain words. */
export function repoIssueTitle(error: string, source: RepoSource): string {
  const e = error.toLowerCase();
  if (/not installed|not on path/.test(e)) return "Git isn't installed";
  if (/valid branch name/.test(e)) return "That isn't a valid branch name";
  if (/^the branch /.test(e)) return "This branch doesn't exist";
  if (/the url must/.test(e)) return "That isn't a repo address";
  if (/^pick a repo|^type the repo/.test(e)) return source === "local" ? "Pick a repo" : "Type the repo's URL";
  if (/registered in brain2|aren't available/.test(e)) return "This repo isn't in your repos any more";
  if (/didn't answer|timed out/.test(e)) return "The repo took too long to answer";
  if (/could not resolve host|connection refused|network is unreachable|failed to connect|unable to access/.test(e)) return "Can't reach the host";
  if (/permission denied|authentication|could not read username|terminal prompts disabled|access denied/.test(e)) return "Git couldn't sign in to this repo";
  if (/^the folder .* doesn't exist/.test(e)) return "The repo's folder is gone";
  if (/git repository|repository not found|not found/.test(e)) return source === "local" ? "This folder isn't a git repo" : "No git repo at this address";
  return source === "local" ? "Can't read this repo" : "Can't read this remote repo";
}
