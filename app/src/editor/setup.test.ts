import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { gutters } from "./setup";

const rules = (state: EditorState) => state.facet(EditorView.styleModule).map((m) => m.getRules()).join("\n");

describe("line number gutter", () => {
  it("the active line's number has no background block (CodeMirror's base theme paints it near-white)", () => {
    const css = rules(EditorState.create({ extensions: gutters(true, false) }));
    expect(css).toMatch(/\.cm-activeLineGutter\s*\{[^}]*background-color:\s*transparent/);
  });
  it("is only added with line numbers", () => {
    expect(rules(EditorState.create({ extensions: gutters(false, false) }))).not.toContain("cm-activeLineGutter");
  });
});
