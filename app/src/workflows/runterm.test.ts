import { describe, expect, it } from "vitest";
import { summary } from "./catalog";
import { prettyTemplate } from "./conditions";
import {
  DEFAULT_TIMEOUT_MIN, RUNTERM_DEFAULTS, isLegacyRunTerm, parseTimeout, runTermError, runTermOf, runTermPatch, runTermStepLabel, runTermSummary,
} from "./runterm";

const names = { vault: (id?: string) => (id === "v1" ? "Notes" : undefined), repo: (id?: string) => (id === "r1" ? "site" : undefined), echo: () => undefined, calendar: () => undefined };

describe("Run in terminal node data", () => {
  it("fills the defaults", () => {
    expect(runTermOf({})).toEqual({ command: "", folder: null, terminal: "shared", timeout_min: DEFAULT_TIMEOUT_MIN, fail_on_nonzero: true });
    expect(runTermOf({ ...RUNTERM_DEFAULTS, command: "ls" }).command).toBe("ls");
    expect(runTermOf({ fail_on_nonzero: false }).fail_on_nonzero).toBe(false);
    expect(runTermOf({ folder: { kind: "path", path: "~/x" } }).folder).toEqual({ kind: "path", path: "~/x" });
    expect(runTermOf({ folder: { kind: "disk", id: "x" } }).folder).toBeNull();
    // the repo's terminal only with a repo folder
    expect(runTermOf({ terminal: "repo", folder: { kind: "vault", id: "v1" } }).terminal).toBe("shared");
    expect(runTermOf({ terminal: "repo", folder: { kind: "repo", id: "r1" } }).terminal).toBe("repo");
  });

  it("reads an older repo.command node as Run in terminal in its repo", () => {
    const old = { repo_id: "r1", command: "git status" };
    expect(isLegacyRunTerm("repo.command", old)).toBe(true);
    expect(isLegacyRunTerm("terminal.run", old)).toBe(false);
    expect(runTermOf(old, "repo.command")).toEqual({ command: "git status", folder: { kind: "repo", id: "r1" }, terminal: "repo", timeout_min: 10, fail_on_nonzero: true });
    // once edited it is saved in the new shape, repo_id kept in step
    const patch = runTermPatch({ ...runTermOf(old, "repo.command"), command: "git pull" }, "repo.command");
    expect(patch).toEqual({ command: "git pull", folder: { kind: "repo", id: "r1" }, terminal: "repo", timeout_min: 10, fail_on_nonzero: true, repo_id: "r1" });
    expect(isLegacyRunTerm("repo.command", patch)).toBe(false);
    // a new terminal.run node never gets repo_id; a repo terminal without a repo folder is saved as shared
    expect(runTermPatch({ ...runTermOf({}), terminal: "repo" })).toEqual({ command: "", folder: null, terminal: "shared", timeout_min: 10, fail_on_nonzero: true });
  });

  it("parses the timeout like the backend", () => {
    expect(parseTimeout(undefined)).toBe(10);
    expect(parseTimeout("30")).toBe(30);
    for (const bad of [0, 1441, "soon", true]) expect(parseTimeout(bad)).toBeNull();
  });

  it("reports what is missing", () => {
    expect(runTermError(runTermOf({}), true)).toBe("Type the command to run");
    expect(runTermError(runTermOf({ command: "ls", folder: { kind: "vault", id: "gone" } }), false)).toMatch(/vault picked/);
    expect(runTermError(runTermOf({ command: "ls", folder: { kind: "path", path: "relative/dir" } }), true)).toMatch(/full folder path/);
    for (const p of ["/tmp", "~/code", "C:\\work", "{{var.DIR}}"]) expect(runTermError(runTermOf({ command: "ls", folder: { kind: "path", path: p } }), true)).toBeNull();
  });

  it("summarises the node on the canvas", () => {
    expect(runTermSummary({}, "terminal.run")).toBe("Type a command");
    expect(summary({ id: "n", type: "terminal.run", x: 0, y: 0, data: { command: "pwd", folder: { kind: "vault", id: "v1" } } }, names)).toBe("pwd · in Notes");
    expect(summary({ id: "n", type: "terminal.run", x: 0, y: 0, data: { command: "make", folder: { kind: "path", path: "/home/me/site/" }, terminal: "new", timeout_min: 30, fail_on_nonzero: false } }, names))
      .toBe("make · in site · new terminal · max 30 min · any exit code");
    expect(summary({ id: "n", type: "repo.command", x: 0, y: 0, data: { repo_id: "r1", command: "git status" } }, names)).toBe("git status · in site");
    expect(summary({ id: "n", type: "terminal.run", x: 0, y: 0, data: { command: "ls", folder: { kind: "repo", id: "gone" } } }, names)).toBe("ls · in missing repo");
    expect(runTermSummary({ command: "x".repeat(80) }, "terminal.run")).toHaveLength(48);
  });

  it("labels a finished step with its exit code", () => {
    expect(runTermStepLabel({ code: "0" })).toBe("exit code 0");
    expect(runTermStepLabel({})).toBeNull();
    expect(prettyTemplate('{{node."Build".code}} = 0')).toBe("Build.code = 0");
  });
});
