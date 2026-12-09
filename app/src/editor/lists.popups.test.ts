// Enter/Tab in list items must accept an open autocomplete suggestion (#tags, [[links]]) or leave the
// key to the ":" emoji picker, and only continue/indent the list when no popup is open.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import { type EditorView, runScopeHandlers } from "@codemirror/view";
import { beforeEach, describe, expect, it, vi } from "vitest";

// No DOM in the unit tests, so the autocomplete plugin can't fetch results; stand in for its popup.
const popup = vi.hoisted(() => ({ open: false, accepted: 0, insert: "" }));
vi.mock("@codemirror/autocomplete", async (orig) => {
  const real = await orig<typeof import("@codemirror/autocomplete")>();
  return {
    ...real,
    completionStatus: () => (popup.open ? "active" : null),
    acceptCompletion: (view: EditorView) => {
      if (!popup.open || !popup.insert) return false;
      const head = view.state.selection.main.head;
      const word = /[^\s#[]*$/.exec(view.state.doc.sliceString(view.state.doc.lineAt(head).from, head))![0];
      view.dispatch({ changes: { from: head - word.length, to: head, insert: popup.insert }, selection: { anchor: head - word.length + popup.insert.length } });
      popup.accepted++;
      popup.open = false;
      return true;
    },
  };
});

const { listKeymap, popupOwnsKeys } = await import("./lists");
const { emojiPicker, emojiPickerOpen } = await import("./emojiPicker");

function editor(text: string, extra: Extension[] = []) {
  const at = text.indexOf("|");
  const doc = text.replace("|", "");
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(at < 0 ? doc.length : at),
    // addKeymap off: only the list keymap (and the picker) answer keys here.
    extensions: [markdown({ base: markdownLanguage, addKeymap: false }), listKeymap, ...extra],
  });
  const view = {
    get state() {
      return state;
    },
    dispatch(...specs: TransactionSpec[]) {
      state = state.update(...specs).state;
    },
  } as unknown as EditorView;
  const key = (key: string, shiftKey = false) =>
    runScopeHandlers(view, { key, keyCode: key === "Enter" ? 13 : 9, shiftKey, altKey: false, ctrlKey: false, metaKey: false } as KeyboardEvent, "editor");
  const type = (s: string) => view.dispatch(state.replaceSelection(s));
  const show = () => {
    const head = state.selection.main.head;
    return state.doc.sliceString(0, head) + "|" + state.doc.sliceString(head);
  };
  return { view, key, type, show, state: () => state };
}

beforeEach(() => {
  popup.open = false;
  popup.accepted = 0;
  popup.insert = "";
});

describe("list keys and the autocomplete popup", () => {
  it("Enter on '- foo #ta' with the popup open inserts the selected tag", () => {
    const e = editor("- foo #ta|");
    popup.open = true;
    popup.insert = "task";
    expect(e.key("Enter")).toBe(true);
    expect(e.show()).toBe("- foo #task|");
    expect(popup.accepted).toBe(1);
  });

  it("Enter without the popup still continues the list", () => {
    const e = editor("- foo #task|");
    expect(e.key("Enter")).toBe(true);
    expect(e.show()).toBe("- foo #task\n- |");
  });

  it("works in task and numbered items too", () => {
    const e = editor("1. [ ] call #pro|\n2. next");
    popup.open = true;
    popup.insert = "project";
    e.key("Enter");
    expect(e.show()).toBe("1. [ ] call #project|\n2. next");
    e.key("Enter");
    expect(e.show()).toBe("1. [ ] call #project\n2. [ ] |\n3. next");
  });

  it("accepts a [[wikilink]] suggestion inside a list item", () => {
    const e = editor("\t- see [[Mee|");
    popup.open = true;
    popup.insert = "Meeting notes]]";
    e.key("Enter");
    expect(e.show()).toBe("\t- see [[Meeting notes]]|");
  });

  it("falls back to the list when the popup can't accept (nothing selected yet)", () => {
    const e = editor("- foo #ta|");
    popup.open = true;
    popup.insert = "";
    e.key("Enter");
    expect(e.show()).toBe("- foo #ta\n- |");
  });

  it("Enter on an empty item with no popup still ends the list", () => {
    const e = editor("- a\n- |");
    e.key("Enter");
    expect(e.show()).toBe("- a\n|");
  });

  it("Tab accepts the suggestion instead of indenting; without a popup it indents", () => {
    const e = editor("- a\n- b #ta|");
    popup.open = true;
    popup.insert = "tag";
    e.key("Tab");
    expect(e.show()).toBe("- a\n- b #tag|");
    e.key("Tab");
    expect(e.show()).toBe("- a\n\t- b #tag|");
  });
});

describe("list keys and the emoji picker", () => {
  it("tracks the picker as open after ':' + a letter", () => {
    const e = editor("- hello |", [emojiPicker()]);
    expect(emojiPickerOpen(e.state())).toBe(false);
    e.type(":sm");
    expect(emojiPickerOpen(e.state())).toBe(true);
    expect(popupOwnsKeys(e.state())).toBe(true);
  });

  it("list Enter/Tab step aside while the picker is open", () => {
    const e = editor("- hello |", [emojiPicker()]);
    e.type(":sm");
    // No picker view without a DOM, so nobody handles the key: the list must not have run.
    expect(e.key("Enter")).toBe(false);
    expect(e.key("Tab")).toBe(false);
    expect(e.show()).toBe("- hello :sm|");
  });

  it("list Enter works again once the picker closes", () => {
    const e = editor("- hello |", [emojiPicker()]);
    e.type(":sm");
    e.type(" ");
    expect(popupOwnsKeys(e.state())).toBe(false);
    e.key("Enter");
    expect(e.show()).toBe("- hello :sm \n- |");
  });
});
