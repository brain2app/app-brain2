// List editing that behaves like Obsidian and produces markdown that renders the same in Obsidian,
// GitHub and BRAIN2 (CommonMark):
// - Tab / Shift-Tab indent or outdent the list item(s) under the cursor together with their sub-items.
//   A child is indented to its parent's text column (spaces) or by one tab when the note uses tabs,
//   so numbered lists nest correctly (2 spaces under "1. " is NOT a child in CommonMark).
// - Enter on an empty item outdents it, or ends the list at the top level (no stray blank lines).
// - Numbered lists are renumbered after items move between levels.
import { ensureSyntaxTree } from "@codemirror/language";
import { type ChangeSpec, type EditorState, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/** lead whitespace, marker, spacing after the marker, optional task box. */
export const LIST_LINE_RE = /^([ \t]*)([-*+]|\d+[.)])([ \t]+|$)(\[[ xX\-/]\][ \t]+)?/;

const leadOf = (text: string) => /^[ \t]*/.exec(text)![0];

function tree(state: EditorState, upTo: number) {
  return ensureSyntaxTree(state, Math.min(state.doc.length, upTo), 200);
}

/** The ListItem whose marker starts on ``line`` (null if the line isn't a list item line). */
function itemOnLine(state: EditorState, lineNo: number): SyntaxNode | null {
  const line = state.doc.line(lineNo);
  const m = LIST_LINE_RE.exec(line.text);
  if (!m) return null;
  const t = tree(state, line.to + 1);
  if (!t) return null;
  for (let n: SyntaxNode | null = t.resolveInner(line.from + m[1].length, 1); n; n = n.parent) {
    if (n.name === "ListItem") return state.doc.lineAt(n.from).number === lineNo ? n : null;
  }
  return null;
}

const parentItem = (item: SyntaxNode) => {
  const p = item.parent?.parent;
  return p?.name === "ListItem" ? p : null;
};

/** Does this note indent its lists with tabs (Obsidian's default) or spaces? */
function usesTabs(state: EditorState): boolean {
  const text = state.doc.toString();
  if (/^\t+(?:[-*+]|\d+[.)])[ \t]/m.test(text)) return true;
  if (/^ +(?:[-*+]|\d+[.)])[ \t]/m.test(text)) return false;
  return true;
}

/** Top-most list items touched by the selection (sub-items move with their parent). */
function selectedItems(state: EditorState): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let l = a; l <= b; l++) {
      const item = itemOnLine(state, l);
      if (item && !out.some((o) => o.from <= item.from && o.to >= item.to)) out.push(item);
    }
  }
  return out.filter((i) => !out.some((o) => o !== i && o.from <= i.from && o.to >= i.to));
}

function linesOf(state: EditorState, node: SyntaxNode): number[] {
  const out: number[] = [];
  const a = state.doc.lineAt(node.from).number;
  const b = state.doc.lineAt(node.to).number;
  for (let l = a; l <= b; l++) out.push(l);
  return out;
}

/** Renumber the numbered lists that contain these positions (start number kept). */
function renumber(state: EditorState, positions: number[], moved: number[] = []): ChangeSpec[] {
  const t = tree(state, state.doc.length);
  if (!t) return [];
  const lists = new Map<number, SyntaxNode>();
  for (const pos of positions) {
    if (pos < 0 || pos > state.doc.length) continue;
    const line = state.doc.lineAt(pos);
    const item = itemOnLine(state, line.number);
    const list = item?.parent;
    if (list?.name === "OrderedList") lists.set(list.from, list);
  }
  const changes: ChangeSpec[] = [];
  for (const list of lists.values()) {
    let n: number | null = null;
    for (let it = list.firstChild; it; it = it.nextSibling) {
      if (it.name !== "ListItem") continue;
      const line = state.doc.lineAt(it.from);
      const m = /^([ \t]*)(\d+)([.)])/.exec(line.text);
      if (!m) continue;
      // A list that now starts with a moved item (e.g. the first child created by Tab) counts from 1.
      if (n === null) n = moved.includes(it.from) ? 1 : Number(m[2]);
      const want = String(n);
      if (m[2] !== want) changes.push({ from: line.from + m[1].length, to: line.from + m[1].length + m[2].length, insert: want });
      n++;
    }
  }
  return changes;
}

/** Apply ``changes``, then renumber the affected numbered lists, as ONE undo step. */
function commit(view: EditorView, changes: ChangeSpec[], touched: number[], userEvent: string, moved: number[] = [], selection?: number) {
  const first = view.state.update({ changes, userEvent, ...(selection !== undefined ? { selection: { anchor: selection } } : {}) });
  const map = (p: number) => first.changes.mapPos(p, 1);
  const fix = renumber(first.state, touched.map(map), moved.map(map));
  if (!fix.length) return view.dispatch(first);
  const second = first.state.update({ changes: fix });
  const all = first.changes.compose(second.changes);
  view.dispatch({ changes: all, selection: first.state.selection.map(second.changes, 1), userEvent, scrollIntoView: true });
}

function siblingsOf(item: SyntaxNode): number[] {
  return [item.prevSibling?.from ?? -1, item.nextSibling?.from ?? -1, item.from];
}

export function indentListItem(view: EditorView): boolean {
  const { state } = view;
  const items = selectedItems(state);
  if (!items.length) return false;
  const tabs = usesTabs(state);
  const changes: ChangeSpec[] = [];
  const touched: number[] = [];
  const moved: number[] = [];
  for (const item of items) {
    const line = state.doc.lineAt(item.from);
    const lead = leadOf(line.text);
    moved.push(item.from);
    const prev = item.prevSibling?.name === "ListItem" ? item.prevSibling : null;
    let delta = tabs ? "\t" : "  ";
    if (!tabs) {
      const ref = LIST_LINE_RE.exec(state.doc.lineAt(prev ? prev.from : item.from).text);
      if (ref) delta = " ".repeat(ref[2].length + Math.max(1, ref[3].length));
    }
    if (tabs && lead.includes(" ") && !lead.includes("\t")) delta = "    ";
    for (const l of linesOf(state, item)) {
      const ln = state.doc.line(l);
      if (ln.text.trim()) changes.push({ from: ln.from, insert: delta });
    }
    touched.push(...siblingsOf(item));
  }
  commit(view, changes, touched, "indent", moved);
  return true;
}

export function outdentListItem(view: EditorView): boolean {
  const { state } = view;
  const items = selectedItems(state);
  if (!items.length) return false;
  const changes: ChangeSpec[] = [];
  const touched: number[] = [];
  for (const item of items) {
    const parent = parentItem(item);
    const lead = leadOf(state.doc.lineAt(item.from).text);
    const parentLead = parent ? leadOf(state.doc.lineAt(parent.from).text) : "";
    if (!parent && !lead) continue; // already at the top level
    const remove = lead.length - (lead.startsWith(parentLead) ? parentLead.length : 0);
    for (const l of linesOf(state, item)) {
      const ln = state.doc.line(l);
      const n = Math.min(remove, leadOf(ln.text).length);
      if (n) changes.push({ from: ln.from, to: ln.from + n });
    }
    touched.push(...siblingsOf(item), parent?.from ?? -1);
  }
  if (changes.length) commit(view, changes, touched, "indent");
  return true;
}

/** Enter on an empty list item: outdent it (nested) or end the list (top level), like Obsidian. */
export function enterOnEmptyItem(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const line = state.doc.lineAt(sel.main.head);
  const m = LIST_LINE_RE.exec(line.text);
  if (!m || line.text.trim() !== m[0].trim() || sel.main.head !== line.to) return false;
  const item = itemOnLine(state, line.number);
  if (m[1] && item && parentItem(item)) return outdentListItem(view);
  view.dispatch({ changes: { from: line.from, to: line.to, insert: "" }, selection: { anchor: line.from }, userEvent: "delete" });
  return true;
}

/**
 * Enter inside a list item: a new item with exactly the same indentation (tabs stay tabs) and marker,
 * the next number for numbered lists (later items renumbered) and an empty box for tasks.
 */
export function continueListItem(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const head = sel.main.head;
  const line = state.doc.lineAt(head);
  const m = LIST_LINE_RE.exec(line.text);
  if (!m || head < line.from + m[0].length) return false;
  const item = itemOnLine(state, line.number);
  if (!item) return false;
  const num = /^(\d+)([.)])$/.exec(m[2]);
  const marker = num ? `${Number(num[1]) + 1}${num[2]}` : m[2];
  const insert = `\n${m[1]}${marker}${m[3] || " "}${m[4] ? "[ ] " : ""}`;
  commit(view, [{ from: head, insert }], num ? [item.from] : [], "input", [], head + insert.length);
  return true;
}

/** Backspace right after a list marker ("\t- |text"): drop the marker and its indentation, leaving
 *  a normal line (the text stays), instead of an invisible indent. */
export function backspaceMarker(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const line = state.doc.lineAt(sel.main.head);
  const m = LIST_LINE_RE.exec(line.text);
  if (!m || sel.main.head !== line.from + m[0].length) return false;
  const item = itemOnLine(state, line.number);
  const siblings = item ? siblingsOf(item) : [];
  commit(view, [{ from: line.from, to: line.from + m[0].length, insert: "" }], siblings, "delete.backward", [], line.from);
  return true;
}

const enterInList = (view: EditorView) => enterOnEmptyItem(view) || continueListItem(view);

/** Highest precedence so it runs before the markdown language's own Enter and the generic Tab indent. */
export const listKeymap = Prec.highest(
  keymap.of([
    { key: "Tab", run: indentListItem, shift: outdentListItem },
    { key: "Enter", run: enterInList },
    { key: "Backspace", run: backspaceMarker },
  ]),
);
