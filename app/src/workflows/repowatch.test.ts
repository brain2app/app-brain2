import { describe, expect, it } from "vitest";
import { isRepoUrl, repoIssue, repoIssueTitle, repoLabel, repoStatusBox, repoStatusText, repoSummary, sourceOf, targetOf, validBranch, validationKey, warningMatches, watchOf } from "./repowatch";

describe("Repo changed helpers", () => {
  it("reads legacy and new data like the backend", () => {
    expect(sourceOf({ repo_id: "r1" })).toBe("local"); // legacy node
    expect(sourceOf({ url: "https://h/a/b.git" })).toBe("remote");
    expect(sourceOf({ source: "REMOTE", repo_id: "r1" })).toBe("remote");
    expect(targetOf({ repo_id: "r1" })).toEqual(["local", "r1", ""]);
    expect(targetOf({ source: "remote", url: " file:///r.git ", branch: "dev" })).toEqual(["remote", "file:///r.git", "dev"]);
    expect(targetOf({ source: "remote", repo_id: "r1" })).toBeNull();
    expect(watchOf({})).toBe(60);
    expect(watchOf({ watch_seconds: 1 })).toBe(5);
  });

  it("checks URLs and branch names", () => {
    for (const u of ["https://github.com/me/app.git", "git@github.com:me/app.git", "ssh://git@h/x", "file:///tmp/r.git"]) expect(isRepoUrl(u)).toBe(true);
    for (const u of ["", "not a url", "--upload-pack=x", "github.com/me/app"]) expect(isRepoUrl(u)).toBe(false);
    expect(validBranch("")).toBe(true);
    expect(validBranch("feature/x")).toBe(true);
    for (const b of ["a..b", "-x", "a b", "x.lock", "a:b"]) expect(validBranch(b)).toBe(false);
  });

  it("names remotes", () => {
    expect(repoLabel("https://github.com/me/app.git")).toBe("me/app");
    expect(repoLabel("git@github.com:me/app.git")).toBe("me/app");
    expect(repoLabel("file:///tmp/remote.git")).toBe("tmp/remote");
  });

  it("summarises the node", () => {
    expect(repoSummary({}, undefined)).toBe("Pick a repo");
    expect(repoSummary({ source: "remote" }, undefined)).toBe("Type a repo URL");
    expect(repoSummary({ repo_id: "r1" }, "app")).toBe("app · current branch · every 1 min");
    expect(repoSummary({ repo_id: "gone", branch: "main" }, undefined)).toBe("Missing repo · main · every 1 min");
    expect(repoSummary({ source: "remote", url: "https://github.com/me/app.git", branch: "main", watch_seconds: 300 })).toBe("me/app · main · every 5 min");
    expect(repoSummary({ source: "remote", url: "https://github.com/me/app.git" })).toBe("me/app · default branch · every 1 min");
  });

  it("flags a node only from a current, failed validation", () => {
    const d = { source: "remote", url: "file:///x.git", branch: "" };
    const key = validationKey(d);
    const bad = { ok: false, source: "remote" as const, branches: [], default: "", error: "unreachable" };
    expect(repoIssue(undefined, d)).toBeNull();
    expect(repoIssue({ key, pending: true }, d)).toBeNull();
    expect(repoIssue({ key, pending: false, result: bad }, d)).toBe("unreachable");
    expect(repoIssue({ key, pending: false, result: { ...bad, ok: true, error: null } }, d)).toBeNull();
    // the node was changed after the check: the old result doesn't apply
    expect(repoIssue({ key, pending: false, result: bad }, { ...d, branch: "main" })).toBeNull();
  });

  it("describes the watch state", () => {
    const now = new Date("2026-03-02T09:00:00Z");
    expect(repoStatusText({ state: "baseline", sha: "abcdef123456", resolved_branch: "main", next_check_at: "2026-03-02T09:01:00Z" }, now).text)
      .toBe("main at abcdef1: a new commit starts the workflow. Next check in 1 min.");
    expect(repoStatusText({ state: "error", warning: "Can't reach x" }).tone).toBe("error");
    expect(repoStatusText({ state: "missing" }).tone).toBe("warn");
    expect(repoStatusText({ state: "off" }).tone).toBe("idle");
  });

  it("doesn't repeat in the status box the problem the check box already shows", () => {
    const now = new Date("2026-03-02T09:00:00Z");
    const url = "file:///private/tmp/some/very/long/path/that/does/not/exist/anywhere/repo.git";
    const warning = `fatal: '${url}' does not appear to be a git repository`;
    const st = { state: "error" as const, warning, last_checked_at: "2026-03-02T08:59:48Z", next_check_at: "2026-03-02T09:00:48Z" };
    // same message as the check box: a short line with the time of the last check
    const short = repoStatusBox(st, warning, "remote", now);
    expect(short.text).toBe("Can't read the repo · checked 12 s ago · next check in 48 s");
    expect(short.text).not.toContain(url);
    expect(short.clamp).toBe(false);
    expect(short.tone).toBe("error");
    // nothing on screen yet: git's message in full (clamped by the editor) and the timing on its own line
    const full = repoStatusBox(st, null, "remote", now);
    expect(full.text).toBe(warning);
    expect(full.clamp).toBe(true);
    expect(full.when).toBe("Checked 12 s ago · next check in 48 s");
    // a missing branch, already shown above
    const miss = repoStatusBox({ state: "missing", warning: "The branch 'dev' doesn't exist.", last_checked_at: "2026-03-02T08:59:00Z" },
      "The branch 'dev' doesn't exist.", "local", now);
    expect(miss.text).toBe("The branch doesn't exist · checked 1 min ago");
    expect(miss.tone).toBe("warn");
    // other states are unchanged
    const ok = repoStatusBox({ state: "baseline", resolved_branch: "main", sha: "abcdef123456" }, null, "local", now);
    expect(ok).toEqual({ ...repoStatusText({ state: "baseline", resolved_branch: "main", sha: "abcdef123456" }, now), when: "", clamp: false });
  });

  it("matches a watch warning to the problem on screen", () => {
    expect(warningMatches("x", null, "local")).toBe(false);
    expect(warningMatches("same", "same", "local")).toBe(true);
    expect(warningMatches("", "anything", "local")).toBe(true);
    expect(warningMatches("fatal: unable to access 'https://a/x.git': Could not resolve host: a",
      "fatal: unable to access 'https://a/x.git/': Could not resolve host: a", "remote")).toBe(true);
    expect(warningMatches("something odd", "another odd thing", "remote")).toBe(false);
  });

  it("gives a plain headline for each kind of repo problem", () => {
    expect(repoIssueTitle("'/x/nowhere.git' does not appear to be a git repository", "remote")).toBe("No Git repo at this address");
    expect(repoIssueTitle("/x isn't a git repository", "local")).toBe("This folder isn't a Git repo");
    expect(repoIssueTitle("The folder /x doesn't exist", "local")).toBe("The repo's folder is gone");
    expect(repoIssueTitle("The branch “dev” doesn't exist in this repo", "local")).toBe("This branch doesn't exist");
    expect(repoIssueTitle("“a..b” isn't a valid branch name", "remote")).toBe("That isn't a valid branch name");
    expect(repoIssueTitle("unable to access 'https://x/': Could not resolve host: x", "remote")).toBe("Can't reach the host");
    expect(repoIssueTitle("could not read Username for 'https://github.com': terminal prompts disabled", "remote")).toBe("Git couldn't sign in to this repo");
    expect(repoIssueTitle("git didn't answer within 20 s", "remote")).toBe("The repo took too long to answer");
    expect(repoIssueTitle("This repo isn't registered in BRAIN2 any more: pick it again", "local")).toBe("This repo isn't in your repos any more");
    expect(repoIssueTitle("something odd", "local")).toBe("Can't read this repo");
  });
});

