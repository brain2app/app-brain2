// Line start / end moves (Cmd+←/→ on macOS, Home/End everywhere, with Shift to select) that work
// with live preview. CodeMirror finds the visual line start from screen coordinates, which lands
// inside hidden markup ("**", "[", "# ") and drops the first character(s) of the selection.
// On the first/last visual row of a line we use the document line's own bounds instead.
import { EditorSelection, Prec, type SelectionRange } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

/** A list marker ("- ", "1. ", "- [ ] ", also after a "> " quote prefix): Home goes after it first,
 *  like the bullet widget suggests. */
export const MARKER = /^(?:[ \t]*>[ ]?)*[ \t]*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

function sameRow(view: EditorView, a: number, aSide: -1 | 1, b: number, bSide: -1 | 1): boolean | null {
  const ca = view.coordsAtPos(a, aSide);
  const cb = view.coordsAtPos(b, bSide);
  if (!ca || !cb) return null;
  // Overlapping vertical spans = the same visual row.
  return Math.min(ca.bottom, cb.bottom) - Math.max(ca.top, cb.top) > 2;
}

export function lineBoundaryTarget(view: EditorView, range: SelectionRange, forward: boolean): number {
  const { head } = range;
  const line = view.state.doc.lineAt(head);
  // Wrapped rows: CodeMirror's guess, nudged so the row's first/last character is included.
  const fallback = () => {
    let p = view.moveToLineBoundary(range, forward, true).head;
    for (let i = 0; i < 64; i++) {
      const next = forward ? p + 1 : p - 1;
      if (next < line.from || next > line.to) break;
      const same = forward ? sameRow(view, next, -1, head, 1) : sameRow(view, next, 1, head, -1);
      if (!same) break;
      p = next;
    }
    return p;
  };
  if (forward) {
    const onLast = head === line.to || sameRow(view, head, 1, line.to, -1);
    if (onLast === null) return fallback();
    return onLast ? line.to : fallback();
  }
  const onFirst = head === line.from || sameRow(view, head, -1, line.from, 1);
  if (onFirst === null) return fallback();
  if (!onFirst) return fallback();
  const marker = MARKER.exec(line.text);
  const textStart = line.from + (marker ? marker[0].length : 0);
  return head > textStart ? textStart : line.from;
}

function move(forward: boolean, extend: boolean) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const sel = EditorSelection.create(
      state.selection.ranges.map((r) => {
        const to = lineBoundaryTarget(view, r, forward);
        return extend ? EditorSelection.range(r.anchor, to) : EditorSelection.cursor(to);
      }),
      state.selection.mainIndex,
    );
    view.dispatch({ selection: sel, scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

export const lineBoundaryKeymap = Prec.high(
  keymap.of([
    { mac: "Cmd-ArrowLeft", run: move(false, false), shift: move(false, true), preventDefault: true },
    { mac: "Cmd-ArrowRight", run: move(true, false), shift: move(true, true), preventDefault: true },
    { key: "Home", run: move(false, false), shift: move(false, true), preventDefault: true },
    { key: "End", run: move(true, false), shift: move(true, true), preventDefault: true },
  ]),
);
