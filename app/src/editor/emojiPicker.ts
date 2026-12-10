// ":" emoji / icon picker. Typing ":" + a letter (at the start of a word) opens a popup with a search
// bar and two tabs — standard emoji (inserted as :name:) and Material icons (:material(name):).
// ↑↓←→ move, Enter inserts, Tab switches tab, Esc closes. The search bar can also be typed in directly.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type Tooltip, type TooltipView, type ViewUpdate } from "@codemirror/view";
import emojiData from "markdown-it-emoji/lib/data/full.mjs";
import { MATERIAL_ICONS } from "../lib/icons";
import { listKeysYield } from "./lists";

const EMOJI = Object.entries(emojiData as Record<string, string>);
const COLS = 8;
const LIMIT = 240;

type Tab = "emoji" | "icons";
interface Trigger {
  from: number;
  query: string;
}
interface PickerState {
  trigger: Trigger | null;
  tooltip: Tooltip | null;
  dismissed: number | null;
}

const dismiss = StateEffect.define<number>();
const pickers = new WeakMap<EditorView, Picker>();

/** ":" (after a space, bracket or line start) + letters, optionally "material(" for icons. */
const TRIGGER = /(?:^|[\s([{>"'*_~])(:((?:material\()?[a-z0-9_+-]*))$/i;
const CODE = /^(FencedCode|CodeBlock|InlineCode|CodeText|CodeMark|HTMLBlock|Comment)$/;

function findTrigger(state: EditorState): Trigger | null {
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const line = state.doc.lineAt(sel.head);
  const m = TRIGGER.exec(line.text.slice(0, sel.head - line.from));
  if (!m || !m[2]) return null;
  const from = sel.head - m[1].length;
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(from, 1); n; n = n.parent) {
    if (CODE.test(n.name)) return null;
  }
  return { from, query: m[2] };
}

const field = StateField.define<PickerState>({
  create: () => ({ trigger: null, tooltip: null, dismissed: null }),
  update(v, tr) {
    let dismissed = v.dismissed === null ? null : tr.changes.mapPos(v.dismissed);
    for (const e of tr.effects) if (e.is(dismiss)) dismissed = e.value;
    if (!tr.docChanged && !tr.selection && dismissed === v.dismissed) return v;
    const trigger = findTrigger(tr.state);
    if (!trigger) return { trigger: null, tooltip: null, dismissed: null };
    if (dismissed === trigger.from) return { trigger: null, tooltip: null, dismissed };
    // Keep the same tooltip while the ":" stays put, so the popup (tab, search) isn't rebuilt.
    const tooltip =
      v.tooltip && v.trigger?.from === trigger.from
        ? v.tooltip
        : { pos: trigger.from, above: false, clip: false, create: (view: EditorView) => new Picker(view) };
    return { trigger, tooltip, dismissed };
  },
  provide: (f) => showTooltip.from(f, (v) => v.tooltip),
});

interface Item {
  name: string;
  /** What goes in the note. */
  insert: string;
  html: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function rank<T>(list: T[], name: (t: T) => string, q: string): T[] {
  if (!q) return list.slice(0, LIMIT);
  const starts: T[] = [];
  const has: T[] = [];
  for (const t of list) {
    const n = name(t);
    if (n.startsWith(q)) starts.push(t);
    else if (n.includes(q)) has.push(t);
    if (starts.length >= LIMIT) break;
  }
  // Shortest names first among prefix matches ("smile" before "smiley").
  starts.sort((a, b) => name(a).length - name(b).length || name(a).localeCompare(name(b)));
  return [...starts, ...has].slice(0, LIMIT);
}

class Picker implements TooltipView {
  dom: HTMLElement;
  private input: HTMLInputElement;
  private grid: HTMLElement;
  private footer: HTMLElement;
  private tabs: Record<Tab, HTMLButtonElement>;
  private tab: Tab = "emoji";
  private tabChosen = false;
  private own: string | null = null; // query typed in the search bar
  private items: Item[] = [];
  private index = 0;
  private lastQuery = "";

  constructor(private view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-emoji-picker";
    dom.innerHTML =
      `<div class="emoji-picker-top"><span class="material-symbols-outlined">search</span><input class="emoji-picker-search" placeholder="Search emoji and icons" spellcheck="false" /></div>` +
      `<div class="segmented small"><button data-tab="emoji">Emoji</button><button data-tab="icons">Material icons</button></div>` +
      `<div class="emoji-picker-grid" role="listbox"></div><div class="emoji-picker-footer muted tiny"></div>`;
    this.dom = dom;
    this.input = dom.querySelector("input")!;
    this.grid = dom.querySelector(".emoji-picker-grid")!;
    this.footer = dom.querySelector(".emoji-picker-footer")!;
    this.tabs = {
      emoji: dom.querySelector('[data-tab="emoji"]')!,
      icons: dom.querySelector('[data-tab="icons"]')!,
    };
    // Keep the editor focused unless the search bar is clicked.
    dom.addEventListener("mousedown", (e) => {
      if (e.target !== this.input) e.preventDefault();
    });
    dom.addEventListener("click", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-tab],[data-i]");
      if (!t) return;
      if (t.dataset.tab) this.setTab(t.dataset.tab as Tab, true);
      else this.choose(Number(t.dataset.i));
    });
    this.grid.addEventListener("mousemove", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (t && Number(t.dataset.i) !== this.index) this.select(Number(t.dataset.i));
    });
    this.input.addEventListener("input", () => {
      this.own = this.input.value;
      this.render();
    });
    this.input.addEventListener("keydown", (e) => {
      if (this.key(e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    pickers.set(view, this);
    this.render();
  }

  private triggerQuery(): string {
    return this.view.state.field(field).trigger?.query ?? "";
  }

  private query(): string {
    let q = (this.own ?? this.triggerQuery()).toLowerCase().trim();
    if (q.startsWith(":")) q = q.slice(1);
    if (q.startsWith("material(")) q = q.slice(9);
    return q.replace(/[):]+$/, "");
  }

  private setTab(tab: Tab, chosen = false) {
    this.tab = tab;
    if (chosen) this.tabChosen = true;
    this.index = 0;
    this.render();
  }

  private render() {
    const raw = (this.own ?? this.triggerQuery()).toLowerCase();
    if (!this.tabChosen) this.tab = /^:?material\(/.test(raw) ? "icons" : this.tab;
    const q = this.query();
    if (q !== this.lastQuery) this.index = 0;
    this.lastQuery = q;
    if (this.own === null && this.input.value !== q) this.input.value = q;
    this.tabs.emoji.classList.toggle("active", this.tab === "emoji");
    this.tabs.icons.classList.toggle("active", this.tab === "icons");
    if (this.tab === "emoji") {
      this.items = rank(EMOJI, ([n]) => n, q).map(([n, ch]) => ({
        name: n,
        insert: `:${n}:`,
        html: `<span class="emoji-icon">${ch}</span>`,
      }));
    } else {
      const names = rank(MATERIAL_ICONS, (n) => n, q);
      // Any Google Material Symbols name works, even outside the built-in list.
      // (offered last, so a half-typed name never beats the real matches).
      if (/^[a-z0-9_]{2,}$/.test(q) && !names.includes(q)) names.push(q);
      this.items = names.map((n) => ({
        name: n,
        insert: `:material(${n}):`,
        html: `<span class="material-symbols-outlined">${esc(n)}</span>`,
      }));
    }
    this.index = Math.min(this.index, Math.max(0, this.items.length - 1));
    this.grid.innerHTML = this.items.length
      ? this.items
          .map((it, i) => `<button data-i="${i}" title="${esc(it.name)}" role="option"${i === this.index ? ' class="active" aria-selected="true"' : ""}>${it.html}</button>`)
          .join("")
      : `<div class="muted small emoji-picker-empty">No match — try the other tab.</div>`;
    this.footer.textContent = this.items.length ? `${this.items[this.index].insert}   ·   Enter to insert · Tab: ${this.tab === "emoji" ? "icons" : "emoji"}` : "";
  }

  private select(i: number) {
    if (!this.items.length) return;
    this.index = Math.max(0, Math.min(i, this.items.length - 1));
    this.grid.querySelector(".active")?.classList.remove("active");
    const btn = this.grid.querySelector<HTMLElement>(`[data-i="${this.index}"]`);
    btn?.classList.add("active");
    btn?.scrollIntoView({ block: "nearest" });
    this.footer.textContent = `${this.items[this.index].insert}   ·   Enter to insert · Tab: ${this.tab === "emoji" ? "icons" : "emoji"}`;
  }

  choose(i = this.index) {
    const it = this.items[i];
    const trigger = this.view.state.field(field).trigger;
    if (!it || !trigger) return;
    let to = this.view.state.selection.main.head;
    // Swallow the ")" / ":" auto-inserted or already typed after the cursor.
    const after = this.view.state.sliceDoc(to, to + 2);
    if (trigger.query.startsWith("material(") && after.startsWith(")")) to += after.startsWith("):") ? 2 : 1;
    else if (after.startsWith(":")) to += 1;
    this.view.dispatch({
      changes: { from: trigger.from, to, insert: it.insert },
      selection: { anchor: trigger.from + it.insert.length },
      userEvent: "input.complete",
    });
    this.view.focus();
  }

  close() {
    const trigger = this.view.state.field(field).trigger;
    if (trigger) this.view.dispatch({ effects: dismiss.of(trigger.from) });
    this.view.focus();
  }

  /** Handles a navigation key; true when consumed. */
  key(key: string): boolean {
    switch (key) {
      case "ArrowRight":
        this.select(this.index + 1);
        return true;
      case "ArrowLeft":
        this.select(this.index - 1);
        return true;
      case "ArrowDown":
        this.select(this.index + COLS);
        return true;
      case "ArrowUp":
        this.select(this.index - COLS);
        return true;
      case "Enter":
        if (!this.items.length) return false;
        this.choose();
        return true;
      case "Tab":
        this.setTab(this.tab === "emoji" ? "icons" : "emoji", true);
        return true;
      case "Escape":
        this.close();
        return true;
    }
    return false;
  }

  update(u: ViewUpdate) {
    if (u.docChanged || u.selectionSet) {
      this.own = null; // typing in the note drives the search again
      this.render();
    }
  }

  destroy() {
    if (pickers.get(this.view) === this) pickers.delete(this.view);
  }
}

function withPicker(key: string) {
  return (view: EditorView) => {
    if (!view.state.field(field).trigger) return false;
    const p = pickers.get(view);
    return p ? p.key(key) : false;
  };
}

/** Is the emoji / icon picker open in this state? */
export function emojiPickerOpen(state: EditorState): boolean {
  return !!state.field(field, false)?.trigger;
}

export function emojiPicker(): Extension {
  return [
    field,
    // The list keymap (Enter/Tab on list lines) steps aside while the picker is open.
    listKeysYield.of(emojiPickerOpen),
    Prec.highest(
      keymap.of(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].map((key) => ({ key, run: withPicker(key) }))),
    ),
  ];
}
