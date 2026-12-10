// List editing that behaves like Obsidian and produces markdown that renders the same in Obsidian,
// GitHub and BRAIN2 (CommonMark):
// - Tab / Shift-Tab indent or outdent the list item(s) under the cursor together with their sub-items.
//   A child is indented to its parent's text column (spaces) or by one tab when the note uses tabs,
//   so numbered lists nest correctly (2 spaces under "1. " is NOT a child in CommonMark).
// - Enter on an empty item outdents it, or ends the list at the top level (no stray blank lines).
// - Numbered lists are renumbered after items move between levels.
// - Enter on an empty "> " line at the end of a quote leaves the quote (one level per Enter), like Obsidian.
// - All of this also works inside "> " blockquotes (nested quotes too): the quote prefix is kept on
//   every line and indentation is added/removed after it ("> - a" -> ">   - a" or "> \t- a").
import { ensureSyntaxTree } from "@codemirror/language";
import { acceptCompletion, completionStatus } from "@codemirror/autocomplete";
import { type ChangeSpec, type EditorState, Facet, Prec } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/** quote prefix ("> ", "> > "), lead whitespace, marker, spacing after the marker, optional task box. */
export const LIST_LINE_RE = /^((?:[ \t]*>[ ]?)*)([ \t]*)([-*+]|\d+[.)])([ \t]+|$)(\[[ xX\-/]\][ \t]+)?/;

export interface ListLine {
  quote: string;
  lead: string;
  marker: string;
  space: string;
  task: string;
  /** Length of the whole prefix (quote + lead + marker + spacing + task box). */
  length: number;
}

export function parseListLine(text: string): ListLine | null {
  const m = LIST_LINE_RE.exec(text);
  if (!m) return null;
  return { quote: m[1], lead: m[2], marker: m[3], space: m[4], task: m[5] ?? "", length: m[0].length };
}

const leadOf = (text: string) => /^[ \t]*/.exec(text)![0];
const quoteDepth = (quote: string) => quote.split(">").length - 1;

/** Offset just after (at most) ``depth`` quote markers at the start of ``text``. */
export function quoteEnd(text: string, depth: number): number {
  let off = 0;
  for (let i = 0; i < depth; i++) {
    const m = /^[ \t]*>[ ]?/.exec(text.slice(off));
    if (!m) break;
    off += m[0].length;
  }
  return off;
}

/** Visual column (tab stops of 4) after ``s``. */
function column(s: string): number {
  let c = 0;
  for (const ch of s) c = ch === "\t" ? c + 4 - (c % 4) : c + 1;
  return c;
}

/** CommonMark indentation (columns) of ``lead`` inside ``quote``: the optional space after ">" may
 *  come out of a tab, so "> \t" is only 2 columns deep. */
function indentCols(quote: string, lead: string): number {
  if (!quote) return column(lead);
  const base = column(quote) + (quote.endsWith(">") ? 1 : 0);
  return Math.max(0, column(quote + lead) - base);
}

function tree(state: EditorState, upTo: number) {
  return ensureSyntaxTree(state, Math.min(state.doc.length, upTo), 200);
}

/** The ListItem whose marker starts on ``line`` (null if the line isn't a list item line). */
function itemOnLine(state: EditorState, lineNo: number): SyntaxNode | null {
  const line = state.doc.line(lineNo);
  const m = parseListLine(line.text);
  if (!m) return null;
  const t = tree(state, line.to + 1);
  if (!t) return null;
  for (let n: SyntaxNode | null = t.resolveInner(line.from + m.quote.length + m.lead.length, 1); n; n = n.parent) {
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
  let spaces = false;
  for (const iter = state.doc.iterLines(); !iter.next().done; ) {
    const m = parseListLine(iter.value);
    if (!m || !m.space) continue;
    if (/^\t+$/.test(m.lead)) return true;
    if (/^ +$/.test(m.lead)) spaces = true;
  }
  return !spaces;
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
      const lm = parseListLine(line.text);
      const num = lm ? /^(\d+)[.)]$/.exec(lm.marker) : null;
      if (!lm || !num) continue;
      // A list that now starts with a moved item (e.g. the first child created by Tab) counts from 1.
      if (n === null) n = moved.includes(it.from) ? 1 : Number(num[1]);
      const want = String(n);
      const at = line.from + lm.quote.length + lm.lead.length;
      if (num[1] !== want) changes.push({ from: at, to: at + num[1].length, insert: want });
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
    const own = parseListLine(line.text);
    const quote = own?.quote ?? "";
    const lead = own?.lead ?? leadOf(line.text);
    const depth = quoteDepth(quote);
    moved.push(item.from);
    const prev = item.prevSibling?.name === "ListItem" ? item.prevSibling : null;
    const ref = parseListLine(state.doc.lineAt(prev ? prev.from : item.from).text);
    const refText = ref ? ref.marker.length + Math.max(1, ref.space.length) : 2;
    let delta = tabs ? "\t" : "  ";
    if (!tabs && ref) delta = " ".repeat(refText);
    if (tabs && lead.includes(" ") && !lead.includes("\t")) delta = "    ";
    if (quote) {
      // Inside a quote CommonMark measures indentation after ">" and its optional space, so the
      // columns an insert gains depend on what is already there: a tab after "> " is only 2 columns,
      // and with no space after ">" (">- a") the first inserted space is eaten as that optional
      // space. Keep the tab when it reaches the parent's text column, otherwise insert just enough
      // spaces to reach it (">- a" -> ">   - b", "> - a" -> ">   - b", "> 1. a" -> ">    1. b").
      const need = ref ? indentCols(ref.quote, ref.lead) + refText : 2;
      const keepTab = delta === "\t" && quote.endsWith(" ") && indentCols(quote, lead + "\t") >= need;
      if (!keepTab) {
        let n = 1;
        while (indentCols(quote, lead + " ".repeat(n)) < need && n < 64) n++;
        delta = " ".repeat(n);
      }
    }
    for (const l of linesOf(state, item)) {
      const ln = state.doc.line(l);
      const off = quoteEnd(ln.text, depth);
      if (ln.text.slice(off).trim()) changes.push({ from: ln.from + off, insert: delta });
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
    const own = parseListLine(state.doc.lineAt(item.from).text);
    const quote = own?.quote ?? "";
    const lead = own?.lead ?? leadOf(state.doc.lineAt(item.from).text);
    const parentLine = parent ? parseListLine(state.doc.lineAt(parent.from).text) : null;
    const parentLead = parentLine?.lead ?? "";
    if (!parent && !lead) continue; // already at the top level
    let remove = lead.length - (lead.startsWith(parentLead) ? parentLead.length : 0);
    // Parent written without the space after ">" (">- a" / ">   - b"): the child's optional space
    // goes too, so the item comes back exactly as ">- b".
    const back = parent && !parentLead && parentLine?.quote.endsWith(">") && quote.endsWith("> ") ? 1 : 0;
    remove += back;
    const depth = quoteDepth(quote);
    for (const l of linesOf(state, item)) {
      const ln = state.doc.line(l);
      let off = quoteEnd(ln.text, depth);
      if (back && ln.text[off - 1] === " ") off--;
      const n = Math.min(remove, leadOf(ln.text.slice(off)).length);
      if (n) changes.push({ from: ln.from + off, to: ln.from + off + n });
    }
    touched.push(...siblingsOf(item), parent?.from ?? -1);
  }
  if (changes.length) commit(view, changes, touched, "indent");
  return true;
}

/** Enter on an empty list item: outdent it (nested) or end the list (top level), like Obsidian.
 *  Inside a quote the list ends but the quote goes on ("> - " -> "> "). */
export function enterOnEmptyItem(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const line = state.doc.lineAt(sel.main.head);
  const m = parseListLine(line.text);
  if (!m || line.text.slice(m.length).trim() || sel.main.head !== line.to) return false;
  const item = itemOnLine(state, line.number);
  if (m.lead && item && parentItem(item)) return outdentListItem(view);
  const keep = m.quote.endsWith(">") ? `${m.quote} ` : m.quote;
  view.dispatch({ changes: { from: line.from, to: line.to, insert: keep }, selection: { anchor: line.from + keep.length }, userEvent: "delete" });
  return true;
}

/** A line made only of quote markers ("> ", ">", "> > "): its depth, else 0. */
export function emptyQuoteDepth(text: string): number {
  return /^(?:[ \t]*>)+[ \t]*$/.test(text) ? quoteDepth(text) : 0;
}

/** Depth of the quote a line belongs to (0 when it isn't quoted). */
const lineQuoteDepth = (text: string) => quoteDepth(/^(?:[ \t]*>[ ]?)*/.exec(text)![0]);

/** Enter on an empty quote line ("> |") at the end of a quote leaves the quote, like Obsidian: the line becomes the
 *  blank separator after the quote (one level up in nested quotes: "> > |" -> ">" + "> |") and the cursor goes to a
 *  new line below it, so the text typed next is no longer quoted, nor a lazy continuation of the quote. An empty
 *  line in the middle of a quote, or inside a quoted code block, keeps CodeMirror's own Enter. */
export function exitEmptyQuote(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const line = state.doc.lineAt(sel.main.head);
  const depth = emptyQuoteDepth(line.text);
  if (!depth) return false;
  if (line.number < state.doc.lines && lineQuoteDepth(state.doc.line(line.number + 1).text) >= depth) return false;
  for (let n: SyntaxNode | null = ensureSyntaxTree(state, line.to, 50)?.resolveInner(line.from, 1) ?? null; n; n = n.parent) {
    if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
  }
  const outer = line.text.slice(0, quoteEnd(line.text, depth - 1));
  const prev = line.number > 1 ? state.doc.line(line.number - 1).text : "";
  // A separator is needed only after quoted text (it would otherwise run on lazily into the next line); after an
  // empty quote line, or on a lone "> " line, the line just loses a level.
  const separate = line.number > 1 && lineQuoteDepth(prev) >= depth && !emptyQuoteDepth(prev);
  const insert = separate ? `${outer.trimEnd()}\n${outer}` : outer;
  view.dispatch({ changes: { from: line.from, to: line.to, insert }, selection: { anchor: line.from + insert.length }, userEvent: "input" });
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
  const m = parseListLine(line.text);
  if (!m || head < line.from + m.length) return false;
  const item = itemOnLine(state, line.number);
  if (!item) return false;
  const num = /^(\d+)([.)])$/.exec(m.marker);
  const marker = num ? `${Number(num[1]) + 1}${num[2]}` : m.marker;
  const insert = `\n${m.quote}${m.lead}${marker}${m.space || " "}${m.task ? "[ ] " : ""}`;
  commit(view, [{ from: head, insert }], num ? [item.from] : [], "input", [], head + insert.length);
  return true;
}

/** Backspace right after a list marker ("\t- |text"): drop the marker and its indentation, leaving
 *  a normal line (the text stays), instead of an invisible indent. A quote prefix ("> ") stays. */
export function backspaceMarker(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return false;
  const line = state.doc.lineAt(sel.main.head);
  const m = parseListLine(line.text);
  if (!m || sel.main.head !== line.from + m.length) return false;
  const item = itemOnLine(state, line.number);
  const siblings = item ? siblingsOf(item) : [];
  const from = line.from + m.quote.length;
  commit(view, [{ from, to: line.from + m.length, insert: "" }], siblings, "delete.backward", [], from);
  return true;
}

/**
 * Other popups that own Enter/Tab while they are open (e.g. the ":" emoji picker) register a check
 * here, so the list keys step aside for them whatever the extension order is.
 */
export const listKeysYield = Facet.define<(state: EditorState) => boolean>();

/** Is a popup open that should get Enter/Tab instead of the list commands? */
export function popupOwnsKeys(state: EditorState): boolean {
  return state.facet(listKeysYield).some((open) => open(state));
}

/**
 * Run ``cmd`` unless a popup owns the key. With the autocomplete popup open (#tags, [[links]]) the
 * key accepts the highlighted suggestion; if it can't (nothing selected, or the popup has just
 * changed and CodeMirror's interaction delay hasn't passed) the list command runs as usual.
 */
export function yieldingToPopups(cmd: (view: EditorView) => boolean) {
  return (view: EditorView): boolean => {
    if (popupOwnsKeys(view.state)) return false;
    if (completionStatus(view.state) === "active" && acceptCompletion(view)) return true;
    return cmd(view);
  };
}

const enterInList = (view: EditorView) => enterOnEmptyItem(view) || exitEmptyQuote(view) || continueListItem(view);

/** Highest precedence so it runs before the markdown language's own Enter and the generic Tab indent.
 *  Enter/Tab defer to an open completion or emoji popup (see ``yieldingToPopups``). */
export const listKeymap = Prec.highest(
  keymap.of([
    { key: "Tab", run: yieldingToPopups(indentListItem), shift: outdentListItem },
    { key: "Enter", run: yieldingToPopups(enterInList) },
    { key: "Backspace", run: backspaceMarker },
  ]),
);
