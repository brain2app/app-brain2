import { describe, expect, it } from "vitest";
import type { TreeFolder } from "../lib/types";
import { CATALOG } from "./catalog";
import {
  IF_EXISTS_OPTIONS, WRITEDOC_DEFAULTS, fileNameOf, ifExistsOptions, needsKeepExt, folderOf, foldersOf, isLegacy, targetPreview, writeDocError, writeDocOf, writeDocPatch, writeDocStepLabel,
  writeDocSummary,
} from "./writedoc";

describe("Write a doc data", () => {
  it("new nodes get the new shape from the catalog", () => {
    const kind = CATALOG.find((k) => k.type === "vault.write")!;
    expect(kind.label).toBe("Write a doc");
    expect(kind.defaults).toEqual(WRITEDOC_DEFAULTS);
    expect(isLegacy(kind.defaults)).toBe(false);
    expect(writeDocOf(kind.defaults)).toEqual({ vault_id: "", ...WRITEDOC_DEFAULTS });
  });

  it("reads older path / mode nodes as folder + name", () => {
    const old = { vault_id: "v", path: "Inbox/Log {{date}}.md", mode: "append", content: "x" };
    expect(isLegacy(old)).toBe(true);
    expect(writeDocOf(old)).toEqual({ vault_id: "v", folder: "Inbox", name: "Log {{date}}.md", content: "x", if_exists: "append",
      older_append: true });
    expect(writeDocOf({ path: "Out.md", mode: "overwrite" })).not.toHaveProperty("older_append");
    expect(writeDocOf({ path: "Out.md", mode: "overwrite" })).toMatchObject({ folder: "", name: "Out.md", if_exists: "overwrite" });
    expect(writeDocOf({})).toMatchObject({ name: "Workflow output {{date}}.md", content: "{{input}}", if_exists: "append" });
  });

  it("saves the new shape and drops the older keys", () => {
    const patch = writeDocPatch({ ...writeDocOf({ vault_id: "v", path: "A/B.md", mode: "overwrite" }), if_exists: "fail" });
    expect(patch).toMatchObject({ vault_id: "v", folder: "A", name: "B.md", if_exists: "fail" });
    expect(JSON.parse(JSON.stringify(patch))).not.toHaveProperty("path");
    expect(JSON.parse(JSON.stringify(patch))).not.toHaveProperty("mode");
    expect(isLegacy(JSON.parse(JSON.stringify(patch)))).toBe(false);
  });

  it("an older append node keeps Append offered whatever mode is picked (arrow keys can't lose it)", () => {
    const old = { vault_id: "v", path: "Inbox/Log2.md", mode: "append", content: "{{input}}" };
    const v = writeDocOf(old);
    expect(ifExistsOptions(v).map((o) => o.id)).toEqual(["new_copy", "overwrite", "fail", "append"]);
    // Move to Stop (as ArrowLeft does) and save: the stored data remembers it started as an append node.
    const saved = JSON.parse(JSON.stringify(writeDocPatch({ ...v, if_exists: "fail" })));
    expect(saved).toEqual({ vault_id: "v", folder: "Inbox", name: "Log2.md", content: "{{input}}", if_exists: "fail", older_append: true });
    const again = writeDocOf(saved);
    expect(ifExistsOptions(again).map((o) => o.id)).toContain("append");
    // ...and back to Append.
    expect(JSON.parse(JSON.stringify(writeDocPatch({ ...again, if_exists: "append" })))).toMatchObject({ if_exists: "append", older_append: true });
    // New nodes never get Append.
    expect(ifExistsOptions(writeDocOf(WRITEDOC_DEFAULTS))).toBe(IF_EXISTS_OPTIONS);
    expect(JSON.parse(JSON.stringify(writeDocPatch(writeDocOf({ name: "x", if_exists: "fail" }))))).not.toHaveProperty("older_append");
  });

  it("an older name with a non-text extension keeps it once saved in the new form", () => {
    expect(needsKeepExt("data.csv")).toBe(true);
    expect(needsKeepExt("Log.md")).toBe(false);
    expect(needsKeepExt("Log")).toBe(false);
    const v = writeDocOf({ vault_id: "v", path: "Inbox/data.csv", mode: "overwrite" });
    expect(v.keep_ext).toBe(true);
    expect(targetPreview(v)).toBe("Inbox/data.csv");
    const saved = JSON.parse(JSON.stringify(writeDocPatch({ ...v, content: "edited" })));
    expect(saved.keep_ext).toBe(true);
    expect(targetPreview(writeDocOf(saved))).toBe("Inbox/data.csv");
    expect(writeDocOf({ path: "Log.md" })).not.toHaveProperty("keep_ext");
    expect(fileNameOf("data.csv", true)).toBe("data.csv");
    expect(fileNameOf("Log", true)).toBe("Log.md");
  });

  it("unknown if_exists falls back to a new copy", () => {
    expect(writeDocOf({ name: "x", if_exists: "boom" }).if_exists).toBe("new_copy");
  });
});

describe("file names and folders", () => {
  it("adds .md unless a text extension is there, and cleans bad characters", () => {
    expect(fileNameOf("Daily {{date}}")).toBe("Daily {{date}}.md");
    expect(fileNameOf("Meeting 16:45")).toBe("Meeting 16-45.md");
    expect(fileNameOf("a/b")).toBe("a-b.md");
    expect(fileNameOf("notes.TXT")).toBe("notes.txt");
    expect(fileNameOf("photo.png")).toBe("photo.png.md");
    expect(fileNameOf("v1.2")).toBe("v1.2.md");
    expect(fileNameOf("  ")).toBe("Untitled.md");
  });

  it("previews the target path", () => {
    expect(folderOf(" /Reports//2026/ ")).toBe("Reports/2026");
    expect(targetPreview({ folder: "Reports/{{date}}", name: "Daily" })).toBe("Reports/{{date}}/Daily.md");
    expect(targetPreview({ folder: "", name: "" })).toBe("Workflow output {{date}}.md");
  });

  it("explains what is missing", () => {
    expect(writeDocError({ ...writeDocOf({ name: "x" }) })).toMatch(/vault/);
    expect(writeDocError({ ...writeDocOf({ name: "x", vault_id: "v", folder: "a/../.." }) })).toMatch(/above the vault/);
    expect(writeDocError({ ...writeDocOf({ name: "x", vault_id: "v" }) })).toBeNull();
  });

  it("lists every folder of a vault tree, root first, hidden ones left out", () => {
    const tree: TreeFolder = { type: "folder", path: "", name: "", children: [
      { type: "folder", path: "A", name: "A", children: [{ type: "folder", path: "A/B", name: "B", children: [] }] },
      { type: "folder", path: ".brain2", name: ".brain2", children: [] },
      { type: "file", path: "n.md", name: "n.md", kind: "markdown", ext: "md", size: 1, mtime: 0, title: null },
    ] } as TreeFolder;
    expect(foldersOf(tree)).toEqual(["", "A", "A/B"]);
    expect(foldersOf(null)).toEqual([""]);
  });
});

describe("summaries", () => {
  it("summarises the node and the step", () => {
    expect(writeDocSummary({ name: "x" }, undefined)).toBe("Pick a vault");
    expect(writeDocSummary({ vault_id: "v", folder: "R", name: "Daily", if_exists: "new_copy" }, "Notes")).toBe("Write Notes / R/Daily.md");
    expect(writeDocSummary({ vault_id: "v", path: "Log.md", mode: "append" }, "Notes")).toBe("Append to Notes / Log.md");
    expect(writeDocStepLabel({ path: "A.md", written: "copy" })).toBe("wrote a new copy A.md");
    expect(writeDocStepLabel({ path: "A.md", written: "created" })).toBe("created A.md");
    expect(writeDocStepLabel({ output: "x" })).toBeNull();
  });
});
