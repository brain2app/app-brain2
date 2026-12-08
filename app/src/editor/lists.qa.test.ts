import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import MarkdownIt from "markdown-it";
import { insertMarkdown } from "./paste";
import { describe, expect, it } from "vitest";
import { backspaceMarker, continueListItem, enterOnEmptyItem, indentListItem, outdentListItem } from "./lists";

// The list commands only use view.state and view.dispatch, so a tiny stand-in view is enough.
// "|" in the document marks the cursor.
function editor(text: string) {
  const at = text.indexOf("|");
  const doc = text.replace("|", "");
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(at < 0 ? doc.length : at),
    extensions: [markdown({ base: markdownLanguage })],
  });
  const view = {
    get state() {
      return state;
    },
    dispatch(...specs: TransactionSpec[]) {
      state = state.update(...specs).state;
    },
  } as unknown as EditorView;
  const show = () => {
    const head = state.selection.main.head;
    return state.doc.sliceString(0, head) + "|" + state.doc.sliceString(head);
  };
  const enter = () => enterOnEmptyItem(view) || continueListItem(view);
  const type = (s: string) => view.dispatch(state.replaceSelection(s));
  return { view, show, enter, type, text: () => state.doc.toString() };
}


const html = (md: string) => new MarkdownIt().render(md).replace(/\n/g, "");
const nested = (md: string) => /<li>[^<]*<(ul|ol)>/.test(html(md));

describe("W4-41 QA: quoted lists edge cases", () => {
  it("second Tab on the '>- a' child indents it further", () => {
    const e = editor(">- a|");
    e.enter(); e.type("b");
    indentListItem(e.view);
    indentListItem(e.view);
    expect(e.text()).toBe(">- a\n>     - b");
    expect(nested(e.text())).toBe(true);
  });
  it("grandchild: Tab on a sibling of a quoted child nests under the child", () => {
    const e = editor("> - a\n> \t- b|");
    e.enter(); e.type("c");
    indentListItem(e.view);
    expect(e.text()).toBe("> - a\n> \t- b\n> \t\t- c");
    expect(html(e.text())).toBe("<blockquote><ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul></blockquote>");
    outdentListItem(e.view);
    expect(e.text()).toBe("> - a\n> \t- b\n> \t- c");
  });
  it("grandchild with spaces and no space after '>'", () => {
    const e = editor("- x\n  - y\n\n>- a\n>   - b|");
    e.enter(); e.type("c");
    indentListItem(e.view);
    const q = e.text().slice(11);
    expect(html(q)).toBe("<blockquote><ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul></blockquote>");
    outdentListItem(e.view);
    expect(html(e.text().slice(11))).toBe("<blockquote><ul><li>a<ul><li>b</li><li>c</li></ul></li></ul></blockquote>");
    outdentListItem(e.view);
    expect(e.text().slice(11)).toBe(">- a\n>   - b\n>- c");
  });
  it("multi-item selection Tab inside a quote", () => {
    const doc = "> - a\n> - b\n> - c";
    let state = EditorState.create({ doc, selection: EditorSelection.range(7, doc.length), extensions: [markdown({ base: markdownLanguage })] });
    const view = { get state() { return state; }, dispatch(...s: TransactionSpec[]) { state = state.update(...s).state; } } as unknown as EditorView;
    indentListItem(view);
    expect(html(state.doc.toString())).toBe("<blockquote><ul><li>a<ul><li>b</li><li>c</li></ul></li></ul></blockquote>");
  });
  it("empty quoted item with no space ends the list but keeps the quote", () => {
    const e = editor(">- a\n>- |");
    e.enter();
    expect(e.show()).toBe(">- a\n> |");
  });
  it("Backspace on '>- |b' keeps '>'", () => {
    const e = editor(">- a\n>- |b");
    backspaceMarker(e.view);
    expect(e.show()).toBe(">- a\n>|b");
  });
  it("callout header is not a list line; list inside callout nests", () => {
    const e = editor("> [!tip]|\n> - a");
    expect(indentListItem(e.view)).toBe(false);
    expect(continueListItem(e.view)).toBe(false);
    const c = editor("> [!tip] T\n>- a|");
    c.enter(); c.type("b"); indentListItem(c.view);
    expect(c.text().startsWith("> [!tip] T\n>- a\n>")).toBe(true);
    expect(nested(c.text())).toBe(true);
  });
  it("renumbering inside '>' (no space) quotes", () => {
    const e = editor(">1. a\n>2. b|\n>3. c");
    indentListItem(e.view);
    expect(html(e.text())).toBe("<blockquote><ol><li>a<ol><li>b</li></ol></li><li>c</li></ol></blockquote>");
    expect(e.text().split("\n")[2]).toBe(">2. c");
  });
  // Known gap (reported): a tab straight after ">" is not handled, b ends up a sibling in markdown-it.
  it.fails("'>\\t- a' (tab right after '>') Enter Tab nests", () => {
    const e = editor(">\t- a|");
    e.enter(); e.type("b"); indentListItem(e.view);
    expect(nested(e.text()), JSON.stringify(e.text())).toBe(true);
  });
  it("Shift-Tab on a top-level quoted '>' item is a no-op", () => {
    const e = editor(">- a|");
    outdentListItem(e.view);
    expect(e.text()).toBe(">- a");
  });
  it("text with '>' mid-line and unquoted lists are unaffected", () => {
    const e = editor("- a > b|");
    e.enter();
    expect(e.show()).toBe("- a > b\n- |");
    const s = editor("- x\n  - y\n- a|");
    s.enter(); s.type("b"); indentListItem(s.view);
    expect(s.text()).toBe("- x\n  - y\n- a\n  - b");
  });
  it("paste a list on empty '>- |' item keeps '>' on later lines", () => {
    const e = editor(">- |");
    insertMarkdown(e.view, "- x\n- y");
    expect(e.text()).toBe(">- x\n>- y");
  });
});
