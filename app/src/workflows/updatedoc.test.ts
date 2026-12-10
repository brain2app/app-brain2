import { describe, expect, it } from "vitest";
import { CATALOG, summary } from "./catalog";
import {
  ACTIONS, UPDATEDOC_DEFAULTS, headingLabel, headingsOf, isHeadingAction, isTemplatePath, parseHeading, updateDocError, updateDocOf,
  updateDocStepLabel, updateDocSummary,
} from "./updatedoc";

describe("Update a doc data", () => {
  it("new nodes get the defaults from the catalog", () => {
    const kind = CATALOG.find((k) => k.type === "doc.update")!;
    expect(kind.label).toBe("Update a doc");
    expect(kind.group).toBe("do");
    expect(kind.defaults).toEqual(UPDATEDOC_DEFAULTS);
    expect(updateDocOf(kind.defaults)).toEqual({ vault_id: "", ...UPDATEDOC_DEFAULTS });
  });

  it("fills defaults and ignores unknown values", () => {
    expect(updateDocOf({ action: "merge", spacing: "x", if_heading_missing: "y", create_if_missing: "no" })).toMatchObject({
      action: "append", spacing: "paragraph", if_heading_missing: "add", create_if_missing: true, content: "{{input}}",
    });
    expect(updateDocOf({ create_if_missing: false, spacing: "line", if_heading_missing: "fail" })).toMatchObject({
      create_if_missing: false, spacing: "line", if_heading_missing: "fail",
    });
  });

  it("lists the five actions; two need a heading", () => {
    expect(ACTIONS.map((a) => a.id)).toEqual(["append", "prepend", "replace_all", "replace_section", "insert_after_heading"]);
    expect(ACTIONS.filter((a) => isHeadingAction(a.id)).map((a) => a.id)).toEqual(["replace_section", "insert_after_heading"]);
  });

  it("says what is missing", () => {
    const d = updateDocOf({ vault_id: "v", path: "Daily.md" });
    expect(updateDocError(d)).toBeNull();
    expect(updateDocError({ ...d, vault_id: "" })).toMatch(/Pick the note/);
    expect(updateDocError({ ...d, path: " / " })).toMatch(/Pick the note/);
    expect(updateDocError({ ...d, path: "../x.md" })).toMatch(/above the vault/);
    expect(updateDocError({ ...d, action: "replace_section" })).toMatch(/heading/);
    expect(updateDocError({ ...d, action: "insert_after_heading", heading: "## Log" })).toBeNull();
  });

  it("reads headings like the backend", () => {
    expect(parseHeading("## Log")).toEqual([2, "Log"]);
    expect(parseHeading(" Log ")).toEqual([null, "Log"]);
    expect(parseHeading("### Done ###")).toEqual([3, "Done"]);
    expect(headingLabel("##   Log")).toBe("## Log");
    const text = "---\ntitle: x\n# not a heading\n---\n# A\n```\n## Fake\n```\n## B ##\ntext\n### C";
    expect(headingsOf(text)).toEqual([{ level: 1, text: "A" }, { level: 2, text: "B" }, { level: 3, text: "C" }]);
    expect(headingsOf("﻿## X\r\nbody\r\n")).toEqual([{ level: 2, text: "X" }]);
  });

  it("tells template paths apart", () => {
    expect(isTemplatePath("Daily/{{date}}.md")).toBe(true);
    expect(isTemplatePath("Daily/2026-12-08.md")).toBe(false);
  });

  it("summarises the node on the canvas", () => {
    expect(updateDocSummary({}, undefined)).toBe("Pick a note");
    expect(updateDocSummary({ vault_id: "v", path: "Daily/Today.md" }, "Notes")).toBe("Append to Today.md");
    expect(updateDocSummary({ vault_id: "v", path: "A.md", action: "prepend" }, "Notes")).toBe("Prepend to A.md");
    expect(updateDocSummary({ vault_id: "v", path: "A.md", action: "replace_all" }, "Notes")).toBe("Replace all of A.md");
    expect(updateDocSummary({ vault_id: "v", path: "A.md", action: "replace_section", heading: "## Log" }, "Notes")).toBe("Replace “## Log” in A.md");
    expect(updateDocSummary({ vault_id: "v", path: "A.md", action: "insert_after_heading" }, "Notes")).toBe("Insert below a heading in A.md");
    const names = { vault: (id?: string) => (id === "v" ? "Notes" : undefined), repo: () => undefined, echo: () => undefined, calendar: () => undefined };
    expect(summary({ id: "u", type: "doc.update", x: 0, y: 0, data: { vault_id: "v", path: "Daily/{{date}}.md" } }, names)).toBe("Append to {{date}}.md");
  });

  it("labels the last run", () => {
    expect(updateDocStepLabel({})).toBeNull();
    expect(updateDocStepLabel({ path: "A.md", written: "updated" })).toBe("updated A.md");
    expect(updateDocStepLabel({ path: "A.md", written: "created" })).toBe("created A.md");
    expect(updateDocStepLabel({ path: "A.md", written: "unchanged" })).toBe("left unchanged A.md");
  });
});
