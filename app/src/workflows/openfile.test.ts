import { describe, expect, it, vi } from "vitest";
import { type OpenDeps, type OpenEvent, handleOpen, isFullPath, isWebUrl, openInOf, openProblem, openSummary, targetOf } from "./openfile";

const ev = (over: Partial<OpenEvent> = {}): OpenEvent => ({
  type: "workflow.notify", kind: "open", id: "e1", workflow_name: "Morning", target: "vault_file", open_in: "brain2",
  vault_id: "v1", path: "Daily/Today.md", full_path: "/notes/Daily/Today.md", ...over,
});

function deps(over: Partial<OpenDeps> = {}) {
  return {
    claim: vi.fn(async () => true),
    focus: vi.fn(async () => undefined),
    openInApp: vi.fn(async () => undefined),
    openPath: vi.fn(async () => undefined),
    openRaw: vi.fn(() => undefined),
    openExternal: vi.fn(async () => undefined),
    ...over,
  };
}

describe("open a file data", () => {
  it("reads the target and where it opens, with defaults", () => {
    expect(targetOf({})).toBe("vault_file");
    expect(targetOf({ target: "printer" })).toBe("vault_file");
    expect(openInOf({})).toBe("brain2");
    expect(openInOf({ target: "path" })).toBe("os_default");
    expect(openInOf({ target: "path", open_in: "brain2" })).toBe("brain2");
    expect(openInOf({ target: "url", open_in: "brain2" })).toBe("os_default");
  });

  it("recognises links and full paths", () => {
    expect(isWebUrl("https://example.com/a?b=1")).toBe(true);
    expect(isWebUrl("HTTP://x.y")).toBe(true);
    expect(isWebUrl("file:///etc/passwd") || isWebUrl("javascript:alert(1)") || isWebUrl("https://")).toBe(false);
    expect(isFullPath("/Users/me/a.pdf") && isFullPath("~/a.pdf") && isFullPath("C:\\a.pdf") && isFullPath("\\\\srv\\a")).toBe(true);
    expect(isFullPath("docs/a.pdf")).toBe(false);
  });

  it("explains what is missing", () => {
    expect(openProblem({})).toMatch(/Pick the file/);
    expect(openProblem({ vault_id: "v", path: "a.md" })).toBe("");
    expect(openProblem({ target: "path", file_path: "a.pdf" })).toMatch(/full path.*~\//);
    expect(openProblem({ target: "path", file_path: "{{input}}" })).toBe("");
    expect(openProblem({ target: "url", url: "ftp://x" })).toMatch(/http/);
    expect(openProblem({ target: "url", url: "https://x.y" })).toBe("");
  });

  it("summarises the node", () => {
    expect(openSummary({})).toBe("Pick a file");
    expect(openSummary({ vault_id: "v1", path: "Daily/Today.md" }, () => "Notes")).toBe("Today.md (Notes) in BRAIN2");
    expect(openSummary({ target: "path", file_path: "/Users/me/report.pdf" })).toBe("report.pdf · default app");
    expect(openSummary({ target: "url", url: "https://example.com/docs/" })).toBe("example.com/docs");
    expect(openSummary({ target: "url", url: "{{input}}" })).toBe("{{input}}");
    expect(openSummary({ target: "url" })).toBe("Type a link");
  });
});

describe("open events", () => {
  it("opens a vault note in BRAIN2 and brings the window to the front", async () => {
    const d = deps();
    expect(await handleOpen(ev(), d)).toBe("app");
    expect(d.claim).toHaveBeenCalledWith("e1");
    expect(d.focus).toHaveBeenCalled();
    expect(d.openInApp).toHaveBeenCalledWith("v1", "Daily/Today.md");
    expect(d.openPath).not.toHaveBeenCalled();
  });

  it("opens a file with the default app", async () => {
    const d = deps();
    expect(await handleOpen(ev({ open_in: "os_default", path: "report.pdf", full_path: "/notes/report.pdf" }), d)).toBe("os");
    expect(d.openPath).toHaveBeenCalledWith("/notes/report.pdf");
    expect(d.openInApp).not.toHaveBeenCalled();
    expect(d.focus).not.toHaveBeenCalled();
  });

  it("falls back to the raw file in the browser without the desktop app", async () => {
    const d = deps({ openPath: undefined });
    expect(await handleOpen(ev({ open_in: "os_default" }), d)).toBe("browser");
    expect(d.openRaw).toHaveBeenCalledWith("v1", "Daily/Today.md");
    // A full path outside vaults can't be opened from a browser.
    expect(await handleOpen(ev({ target: "path", open_in: "os_default", vault_id: undefined, path: undefined }), deps({ openPath: undefined }))).toBeNull();
  });

  it("opens http(s) links only", async () => {
    const d = deps();
    expect(await handleOpen(ev({ target: "url", url: "https://example.com" }), d)).toBe("external");
    expect(d.openExternal).toHaveBeenCalledWith("https://example.com");
    const bad = deps();
    expect(await handleOpen(ev({ target: "url", url: "file:///etc/passwd" }), bad)).toBeNull();
    expect(bad.openExternal).not.toHaveBeenCalled();
  });

  it("does nothing when another window claimed the event, or for other kinds", async () => {
    const d = deps({ claim: vi.fn(async () => false) });
    expect(await handleOpen(ev(), d)).toBeNull();
    expect(d.openInApp).not.toHaveBeenCalled();
    const other = deps();
    expect(await handleOpen({ ...ev(), kind: "beep" } as unknown as OpenEvent, other)).toBeNull();
    expect(other.claim).not.toHaveBeenCalled();
  });
});
