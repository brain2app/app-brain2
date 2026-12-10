import { describe, expect, it } from "vitest";
import { fileSummary, folderOf, baseName, matchIndices, searchVaultFiles, toVaultFiles, watchOf, watchStatusText } from "./filewatch";

const files = [
  ...toVaultFiles("v1", "Notes", [
    { path: "Inbox/Todo.md", title: "Todo", kind: "markdown" },
    { path: "Daily/2026-03-02.md", title: null, kind: "markdown" },
    { path: "pic.png", title: null, kind: "image" },
  ]),
  ...toVaultFiles("v2", "Work", [{ path: "Projects/Roadmap.md", title: "Roadmap", kind: "markdown" }]),
];

describe("File changed helpers", () => {
  it("reads the watch time like the backend", () => {
    expect(watchOf({})).toBe(60);
    expect(watchOf({ watch_seconds: 2 })).toBe(5);
    expect(watchOf({ watch_seconds: "90" })).toBe(90);
    expect(watchOf({ watch_seconds: 0 })).toBe(60);
    expect(watchOf({ interval_seconds: 30 })).toBe(30);
  });

  it("summarises the node", () => {
    expect(fileSummary({}, undefined)).toBe("Pick a file to watch");
    expect(fileSummary({ vault_id: "v1", path: "a.md", watch_seconds: 120 }, "Notes")).toBe("a.md · every 2 min · Notes");
    expect(fileSummary({ vault_id: "gone", path: "a.md" }, undefined)).toBe("Missing vault · a.md · every 1 min");
  });

  it("splits paths", () => {
    expect(baseName("Inbox/Todo.md")).toBe("Todo.md");
    expect(folderOf("Inbox/Todo.md")).toBe("Inbox");
    expect(folderOf("Todo.md")).toBe("");
  });

  it("searches the files of every vault, path first", () => {
    expect(searchVaultFiles(files, "").length).toBe(4);
    expect(searchVaultFiles(files, "todo")[0]).toMatchObject({ vaultId: "v1", path: "Inbox/Todo.md" });
    expect(searchVaultFiles(files, "roadmap")[0]).toMatchObject({ vaultId: "v2", vault: "Work" });
    // the vault name matches too
    expect(searchVaultFiles(files, "work").map((f) => f.path)).toContain("Projects/Roadmap.md");
    expect(searchVaultFiles(files, "zzzz")).toEqual([]);
    expect(searchVaultFiles(files, "", 2).length).toBe(2);
  });

  it("describes the watch state", () => {
    const now = new Date("2026-03-02T09:00:00Z");
    expect(watchStatusText({ state: "missing", warning: "“a.md” doesn't exist", watch_seconds: 60 }, now)).toMatchObject({ tone: "warn", icon: "warning" });
    expect(watchStatusText({ state: "watching", watch_seconds: 60, next_check_at: "2026-03-02T09:00:42Z" }, now).text).toContain("Next check in 42 s");
    expect(watchStatusText({ state: "off", watch_seconds: 60 }, now).tone).toBe("idle");
    expect(watchStatusText({ state: "error", watch_seconds: 60 }, now).tone).toBe("error");
  });
});

describe("matchIndices", () => {
  it("marks the characters a fuzzy query matched", () => {
    expect([...matchIndices("tdo", "Inbox/Todo.md")]).toEqual([6, 8, 9]);
    expect([...matchIndices("T O", "Todo")]).toEqual([0, 1]);
    expect(matchIndices("zz", "Todo").size).toBe(0);
    expect(matchIndices("", "Todo").size).toBe(0);
  });
});
