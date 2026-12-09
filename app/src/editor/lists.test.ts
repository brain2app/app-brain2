import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import MarkdownIt from "markdown-it";
import { insertMarkdown } from "./paste";
import { describe, expect, it } from "vitest";
import { MARKER } from "./lineBoundary";
import { backspaceMarker, continueListItem, enterOnEmptyItem, exitEmptyQuote, indentListItem, outdentListItem, parseListLine } from "./lists";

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

describe("parseListLine", () => {
  it("reads the quote prefix, indentation and marker", () => {
    expect(parseListLine("> - a")).toMatchObject({ quote: "> ", lead: "", marker: "-" });
    expect(parseListLine(">   1. a")).toMatchObject({ quote: "> ", lead: "  ", marker: "1." });
    expect(parseListLine("> > \t- [ ] a")).toMatchObject({ quote: "> > ", lead: "\t", marker: "-", task: "[ ] " });
    expect(parseListLine("\t- a")).toMatchObject({ quote: "", lead: "\t", marker: "-" });
    expect(parseListLine("> plain")).toBeNull();
  });
});

describe("lists outside quotes (unchanged)", () => {
  it("Enter, Tab, Shift-Tab with tabs", () => {
    const e = editor("- a|");
    e.enter();
    expect(e.show()).toBe("- a\n- |");
    indentListItem(e.view);
    expect(e.show()).toBe("- a\n\t- |");
    e.type("b");
    outdentListItem(e.view);
    expect(e.show()).toBe("- a\n- b|");
  });
  it("Tab with spaces aligns to the parent text and renumbers", () => {
    const e = editor("1. a\n   - x\n2. b|");
    indentListItem(e.view);
    expect(e.text()).toBe("1. a\n   - x\n   1. b");
  });
  it("Enter on an empty item ends a top-level list and outdents a nested one", () => {
    const e = editor("- a\n\t- |");
    enterOnEmptyItem(e.view);
    expect(e.show()).toBe("- a\n- |");
    enterOnEmptyItem(e.view);
    expect(e.show()).toBe("- a\n|");
  });
  it("Backspace after the marker drops it", () => {
    const e = editor("- a\n\t- |b");
    backspaceMarker(e.view);
    expect(e.show()).toBe("- a\n|b");
  });
});

describe("lists inside > quotes", () => {
  it("typing '> - a', Enter, Tab makes a child bullet (tabs)", () => {
    const e = editor("> - a|");
    e.enter();
    expect(e.show()).toBe("> - a\n> - |");
    indentListItem(e.view);
    expect(e.show()).toBe("> - a\n> \t- |");
    e.type("b");
    expect(html(e.text())).toBe("<blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote>");
  });
  it("typing '> - a', Enter, Tab makes a child bullet (spaces)", () => {
    const e = editor("- x\n  - y\n\n> - a|");
    e.enter();
    indentListItem(e.view);
    e.type("b");
    expect(e.text()).toBe("- x\n  - y\n\n> - a\n>   - b");
    expect(html("> - a\n>   - b")).toBe("<blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote>");
  });
  it("numbered lists in quotes nest under the number text and renumber", () => {
    const e = editor("> 1. a\n> 2. b|\n> 3. c");
    indentListItem(e.view);
    // a tab after "> " is only 2 columns: spaces are used to reach the "1. " text column
    expect(e.text()).toBe("> 1. a\n>    1. b\n> 2. c");
    expect(html(e.text())).toBe("<blockquote><ol><li>a<ol><li>b</li></ol></li><li>c</li></ol></blockquote>");
    outdentListItem(e.view);
    expect(e.text()).toBe("> 1. a\n> 2. b\n> 3. c");
  });
  it("Shift-Tab outdents a quoted child, keeping the quote", () => {
    const e = editor("> - a\n> \t- b|\n> \t\t- c");
    outdentListItem(e.view);
    expect(e.text()).toBe("> - a\n> - b\n> \t- c");
    const top = editor("> - a|");
    outdentListItem(top.view);
    expect(top.text()).toBe("> - a");
  });
  it("Tab moves sub-items and continuation lines along, after the prefix", () => {
    const e = editor("> - a\n> - b|\n>   more\n>   - c\n> - d");
    indentListItem(e.view);
    expect(e.text()).toBe("> - a\n>   - b\n>     more\n>     - c\n> - d");
  });
  it("Enter on an empty quoted item outdents it, then ends the list inside the quote", () => {
    const e = editor("> - a\n> \t- b|");
    e.enter();
    expect(e.show()).toBe("> - a\n> \t- b\n> \t- |");
    e.enter();
    expect(e.show()).toBe("> - a\n> \t- b\n> - |");
    e.enter();
    expect(e.show()).toBe("> - a\n> \t- b\n> |");
  });
  it("Enter continues numbered and task items in quotes", () => {
    const e = editor("> 1. a|\n> 2. b");
    e.enter();
    expect(e.show()).toBe("> 1. a\n> 2. |\n> 3. b");
    const t = editor("> - [x] done|");
    t.enter();
    expect(t.show()).toBe("> - [x] done\n> - [ ] |");
  });
  it("Backspace after a quoted marker keeps the quote prefix", () => {
    const e = editor("> - a\n>   - |b");
    backspaceMarker(e.view);
    expect(e.show()).toBe("> - a\n> |b");
  });
  it("nested quotes keep both markers", () => {
    const e = editor("> > - a|");
    e.enter();
    indentListItem(e.view);
    e.type("b");
    expect(e.text()).toBe("> > - a\n> > \t- b");
    expect(html(e.text())).toBe("<blockquote><blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote></blockquote>");
  });
  it("callouts keep working as quotes with lists", () => {
    const e = editor("> [!note] Title\n> - a|");
    e.enter();
    indentListItem(e.view);
    e.type("b");
    expect(e.text()).toBe("> [!note] Title\n> - a\n> \t- b");
  });
  it("no space after '>': '>- a', Enter, 'b', Tab nests in markdown-it too", () => {
    const e = editor(">- a|");
    e.enter();
    e.type("b");
    expect(e.text()).toBe(">- a\n>- b");
    indentListItem(e.view);
    expect(e.show()).toBe(">- a\n>   - b|");
    expect(html(e.text())).toBe("<blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote>");
    outdentListItem(e.view);
    expect(e.show()).toBe(">- a\n>- b|");
    expect(html(e.text())).toBe("<blockquote><ul><li>a</li><li>b</li></ul></blockquote>");
  });
  it("no space after '>' with a space-indented note and numbered lists", () => {
    const e = editor("- x\n  - y\n\n>1. a|");
    e.enter();
    e.type("b");
    indentListItem(e.view);
    expect(e.text()).toBe("- x\n  - y\n\n>1. a\n>    1. b");
    expect(html(">1. a\n>    1. b")).toBe("<blockquote><ol><li>a<ol><li>b</li></ol></li></ol></blockquote>");
  });
  it("one Tab always nests in Reading view, whatever the quote form", () => {
    const quotes = ["> ", ">", "> > ", ">>", ">> ", " > "];
    const firsts = ["- a", "1. a", "- [ ] a", "* a"];
    const notes = ["", "- x\n  - y\n\n"]; // tabs (default) and spaces
    for (const q of quotes) {
      for (const first of firsts) {
        for (const note of notes) {
          const e = editor(`${note}${q}${first}|`);
          e.enter();
          e.type("b");
          indentListItem(e.view);
          const quoted = e.text().slice(note.length);
          const out = html(quoted);
          const tag = first.startsWith("1.") ? "ol" : "ul";
          // b is a child list inside a's item, not a sibling.
          expect(out, JSON.stringify(quoted)).toMatch(new RegExp(`<li>(?:<input[^>]*>)?\\s*\\[?[ ]?\\]?\\s*a<${tag}>`));
          expect(out, JSON.stringify(quoted)).not.toMatch(/<\/li><li>/);
          // ...and the editor's parser agrees: Shift-Tab brings it back.
          outdentListItem(e.view);
          expect(html(e.text().slice(note.length)), JSON.stringify(e.text())).toMatch(/<\/li><li>/);
        }
      }
    }
  });
  it("plain quote lines are not list lines", () => {
    const e = editor("> just text|");
    expect(continueListItem(e.view)).toBe(false);
    expect(indentListItem(e.view)).toBe(false);
    expect(backspaceMarker(e.view)).toBe(false);
  });
});

describe("Home and paste keep the quote prefix", () => {
  it("Home stops after a quoted list marker", () => {
    expect(MARKER.exec("> - a")?.[0]).toBe("> - ");
    expect(MARKER.exec(">   - [ ] a")?.[0]).toBe(">   - [ ] ");
    expect(MARKER.exec("\t1. a")?.[0]).toBe("\t1. ");
    expect(MARKER.exec("> text")).toBeNull();
  });
  it("pasting a list on an empty quoted item stays in the quote", () => {
    const e = editor("> - a\n>   - |");
    insertMarkdown(e.view, "- x\n- y");
    expect(e.text()).toBe("> - a\n>   - x\n>   - y");
  });
  it("pasting plain text on a quoted item doesn't add quote prefixes", () => {
    const e = editor("> - |");
    insertMarkdown(e.view, "x\ny");
    expect(e.text()).toBe("> - x\ny");
    const q = editor("> |");
    insertMarkdown(q.view, "x\ny");
    expect(q.text()).toBe("> x\ny");
  });
  it("pasting outside quotes is unchanged", () => {
    const e = editor("\t- |");
    insertMarkdown(e.view, "- x\n- y");
    expect(e.text()).toBe("\t- x\n\t- y");
  });
});

describe("Enter on an empty quote line leaves the quote (like Obsidian)", () => {
  // The editor's Enter: the list/quote keymap first, then CodeMirror markdown's own continuation (here: a quoted
  // line that isn't empty continues with "> ", which is what insertNewlineContinueMarkup does).
  function quoteEditor(text: string) {
    const e = editor(text);
    const enter = () => {
      if (e.enter() || exitEmptyQuote(e.view)) return;
      const line = e.view.state.doc.lineAt(e.view.state.selection.main.head);
      const q = /^(?:[ \t]*>[ ]?)*/.exec(line.text)![0];
      e.type(`\n${q}`);
    };
    return { ...e, enter };
  }
  it("'> plain quote', Enter, Enter, type: the text is after the quote", () => {
    const e = quoteEditor("> plain quote|");
    e.enter();
    expect(e.show()).toBe("> plain quote\n> |");
    e.enter();
    expect(e.show()).toBe("> plain quote\n\n|");
    e.type("after plain");
    expect(html(e.text())).toBe("<blockquote><p>plain quote</p></blockquote><p>after plain</p>");
  });
  it("ending a quoted list leaves no stray '>' lines", () => {
    const e = quoteEditor("> - a\n> \t- b\n> - back to parent level|");
    e.enter();
    e.enter();
    e.enter();
    e.type("after list");
    expect(e.text()).toBe("> - a\n> \t- b\n> - back to parent level\n\nafter list");
    expect(html(e.text())).toBe("<blockquote><ul><li>a<ul><li>b</li></ul></li><li>back to parent level</li></ul></blockquote><p>after list</p>");
  });
  it("nested quotes leave one level per Enter", () => {
    const e = quoteEditor("> > inner|");
    e.enter();
    e.enter();
    expect(e.show()).toBe("> > inner\n>\n> |");
    e.type("outer");
    expect(html(e.text())).toBe("<blockquote><blockquote><p>inner</p></blockquote><p>outer</p></blockquote>");
    e.enter();
    e.enter();
    e.type("out");
    expect(html(e.text())).toBe("<blockquote><blockquote><p>inner</p></blockquote><p>outer</p></blockquote><p>out</p>");
  });
  it("a lone '> ' line just loses its marker", () => {
    const e = quoteEditor("> |");
    expect(exitEmptyQuote(e.view)).toBe(true);
    expect(e.show()).toBe("|");
  });
  it("after an empty '>' line no extra separator is added", () => {
    const e = quoteEditor("> a\n>\n> |");
    expect(exitEmptyQuote(e.view)).toBe(true);
    expect(e.show()).toBe("> a\n>\n|");
  });
  it("an empty line in the middle of a quote, or in a quoted code block, is left to CodeMirror", () => {
    expect(exitEmptyQuote(editor("> a\n> |\n> b").view)).toBe(false);
    expect(exitEmptyQuote(editor("> ```\n> code\n> |").view)).toBe(false);
    expect(exitEmptyQuote(editor("> a|").view)).toBe(false);
    expect(exitEmptyQuote(editor("plain|").view)).toBe(false);
  });
  it("callouts end the same way", () => {
    const e = quoteEditor("> [!note] Title\n> body|");
    e.enter();
    e.enter();
    e.type("after");
    expect(e.text()).toBe("> [!note] Title\n> body\n\nafter");
  });
});
