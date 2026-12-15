// "Live preview" for CodeMirror 6: renders markdown inline and reveals the raw
// syntax only on the lines the cursor is on — the way Obsidian's editor works.
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, type Range, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import emojiData from "markdown-it-emoji/lib/data/full.mjs";
import { IMAGE_EXTS, type LinkResolver, displayName, extOf, parseLinkText } from "../lib/links";
import { CUSTOM_CALLOUT_RE, TAG_CHARS } from "../markdown/render";
import {
  type Align,
  CELLS_MIME,
  type CellPos,
  type CellRange,
  type TableModel,
  addColumn,
  addRow,
  cellRange,
  clampRange,
  cleanCell,
  clearRange,
  deleteColumn,
  deleteRow,
  editableCell,
  gridToHtml,
  gridToTsv,
  inRange,
  moveColumn,
  moveRow,
  parseClipboardGrid,
  parseTable,
  pasteGrid,
  serializeTable,
  setAlign,
  sliceRange,
} from "./table";

export interface EditorMenuItem {
  label?: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  action?: () => void;
}

export interface LivePreviewOptions {
  resolver: () => LinkResolver;
  path: () => string;
  imageUrl: (vaultPath: string) => string;
  openLink: (target: string, newTab: boolean) => void;
  openTag: (tag: string) => void;
  openExternal: (url: string) => void;
  /** Markdown -> sanitized HTML for block widgets. */
  render: (markdown: string) => string;
  propertiesMode: () => "visible" | "hidden" | "source";
  drawingSvg: (vaultPath: string) => Promise<Element>;
  /** Shows a context menu (used by tables). */
  menu: (e: MouseEvent, items: EditorMenuItem[]) => void;
}

/** Dispatch this to force decorations to be rebuilt (e.g. file list changed). */
export const refreshLivePreview = StateEffect.define<null>();

// ------------------------------------------------------------------ widgets
class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked && other.pos === this.pos;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "task-checkbox cm-task-checkbox";
    box.checked = this.checked;
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-bullet";
    s.textContent = "•";
    return s;
  }
}

class TextWidget extends WidgetType {
  constructor(readonly text: string, readonly cls: string) {
    super();
  }
  eq(o: TextWidget) {
    return o.text === this.text && o.cls === this.cls;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = this.cls;
    s.textContent = this.text;
    return s;
  }
}

class LinkWidget extends WidgetType {
  constructor(readonly text: string, readonly cls: string, readonly target: string) {
    super();
  }
  eq(o: LinkWidget) {
    return o.text === this.text && o.cls === this.cls && o.target === this.target;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = this.cls;
    s.textContent = this.text;
    s.dataset.target = this.target;
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly width: string) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.width === this.width;
  }
  toDOM() {
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.className = "cm-embed-image";
    if (this.width) img.style.width = `${this.width}px`;
    return img;
  }
}

class DrawingWidget extends WidgetType {
  constructor(readonly path: string, readonly opts: LivePreviewOptions) {
    super();
  }
  eq(o: DrawingWidget) {
    return o.path === this.path;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-drawing-embed";
    el.textContent = "Loading drawing…";
    this.opts
      .drawingSvg(this.path)
      .then((svg) => el.replaceChildren(svg))
      .catch(() => (el.textContent = `Could not render ${this.path}`));
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.opts.openLink(this.path, e.metaKey || e.ctrlKey);
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const hr = document.createElement("span");
    hr.className = "cm-hr-widget";
    return hr;
  }
}

const hide = Decoration.replace({});
const WIKI_RE = /(!?)\[\[([^\[\]\n]+?)\]\]/g;
const TAG_RE = new RegExp(String.raw`(^|\s)#(${TAG_CHARS}+)`, "g");
const MI_RE = /:(?:material\(([a-z0-9_]+)\)|mi-([a-z0-9_]+)):/g;
const EMOJI_RE = /:([a-z0-9_+-]+):/g;
const HIGHLIGHT_RE = /==([^=\n]+)==/g;

/** quote prefix ("> "), lead whitespace, marker, spacing, optional task box. */
const LIST_PREFIX_RE = /^((?:[ \t]*>[ ]?)*)([ \t]*)([-*+]|\d+[.)])([ \t]+|$)(\[[ xX\-/]\][ \t]+)?/;

/** Width (em) of a list item's marker box (bullet, number, or bullet + checkbox), without indentation. */
function markerWidth(m: RegExpExecArray): number {
  if (m[5]) return 1.75;
  return /\d/.test(m[3]) ? Math.round((0.55 * m[3].length + 0.75) * 100) / 100 : 1.35;
}

/** Offset just after (at most) ``depth`` quote markers ("> ") at the start of ``text``. */
function quotePrefixEnd(text: string, depth: number): number {
  let off = 0;
  for (let i = 0; i < depth; i++) {
    const m = /^[ \t]*>[ ]?/.exec(text.slice(off));
    if (!m) break;
    off += m[0].length;
  }
  return off;
}

function activeLines(state: EditorState, focused: boolean): Set<number> {
  const set = new Set<number>();
  if (!focused) return set;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let l = a; l <= b; l++) set.add(l);
  }
  return set;
}

function build(view: EditorView, opts: LivePreviewOptions): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = activeLines(state, view.hasFocus);
  const lineActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const rangeActive = (from: number, to: number) => {
    const a = doc.lineAt(from).number;
    const b = doc.lineAt(to).number;
    for (let l = a; l <= b; l++) if (active.has(l)) return true;
    return false;
  };
  // Inline syntax (emphasis, code, links…) is revealed only for the span the cursor/selection touches,
  // like Obsidian; block syntax (headings, quotes) still reveals per line.
  const focused = view.hasFocus;
  const spanActive = (from: number, to: number) => focused && state.selection.ranges.some((r) => r.from <= to && r.to >= from);
  const decos: Range<Decoration>[] = [];
  const code: [number, number][] = [];
  const lineClass = (pos: number, cls: string) => decos.push(Decoration.line({ class: cls }).range(doc.lineAt(pos).from));
  const tree = syntaxTree(state);

  // List layout (Obsidian style). The raw indentation is hidden and every level is laid out from the
  // syntax tree: a child's marker sits exactly under its parent's text, and wrapped or continuation
  // lines line up with the item's text (hanging indent). Tabs, 2 or 4 spaces all look the same.
  const markerAt = (item: SyntaxNode) => LIST_PREFIX_RE.exec(doc.lineAt(item.from).text);
  const listIndent = (item: SyntaxNode) => {
    const first = doc.lineAt(item.from);
    const m = LIST_PREFIX_RE.exec(first.text);
    if (!m) return;
    const widths: number[] = [];
    for (let p = item.parent?.parent; p && p.name === "ListItem"; p = p.parent?.parent) {
      const pm = markerAt(p);
      widths.unshift(pm ? markerWidth(pm) : 0);
    }
    // Indent guides: a thin vertical line under every ancestor's marker.
    let offset = 0;
    const xs: number[] = [];
    for (const pw of widths) {
      xs.push(Math.round((offset + pw / 2 - 0.03) * 100) / 100);
      offset += pw;
    }
    const w = markerWidth(m);
    const pad = Math.round((offset + w) * 100) / 100;
    // Inside a blockquote the quote's own padding (--quote-pad, see editor.css) comes first.
    const guides = xs.length
      ? ` background-image: ${xs.map(() => "linear-gradient(var(--list-guide), var(--list-guide))").join(", ")}; background-position: ${xs.map((x) => `calc(var(--quote-pad, 0px) + var(--line-pad) + ${x}em) 0`).join(", ")}; background-size: ${xs.map(() => "1px 100%").join(", ")}; background-repeat: no-repeat;`
      : "";
    // --line-pad keeps the editor's own line padding, so markers start where the selection highlight
    // starts (the selection layer measures from a plain line's padding).
    const padStyle = `--list-pad: ${pad}em; padding-left: calc(var(--line-pad) + ${pad}em);`;
    decos.push(Decoration.line({ class: "cm-list-line", attributes: { style: `${padStyle} text-indent: -${w}em;${guides}` } }).range(first.from));
    // Raw indentation after the quote prefix ("> ") is hidden; the quote mark itself is handled by QuoteMark.
    const quoteLen = m[1].length;
    const depth = m[1].split(">").length - 1;
    if (m[2]) decos.push(hide.range(first.from + quoteLen, first.from + quoteLen + m[2].length));
    decos.push(
      Decoration.mark({ class: "cm-list-prefix", inclusive: true, attributes: { style: `min-width: ${w}em` } }).range(
        first.from + quoteLen + m[2].length,
        first.from + m[0].length,
      ),
    );
    // Continuation lines of the same item (not nested lists or code blocks).
    const last = doc.lineAt(item.to).number;
    if (last === first.number) return;
    const skip: [number, number][] = [];
    for (let c = item.firstChild; c; c = c.nextSibling)
      if (/^(BulletList|OrderedList|FencedCode|CodeBlock|Blockquote|Table|HTMLBlock)$/.test(c.name)) skip.push([doc.lineAt(c.from).number, doc.lineAt(c.to).number]);
    for (let l = first.number + 1; l <= last; l++) {
      if (skip.some(([a, b]) => l >= a && l <= b)) continue;
      const line = doc.line(l);
      const off = quotePrefixEnd(line.text, depth);
      const rest = line.text.slice(off);
      if (!rest.trim()) continue;
      const lead = /^[ \t]*/.exec(rest)![0].length;
      // An unindented line right after an item is a plain line visually (Obsidian), even though
      // markdown reads it as a "lazy" continuation of the item.
      if (!lead) continue;
      decos.push(Decoration.line({ class: "cm-list-line cm-list-cont", attributes: { style: `${padStyle}${guides}` } }).range(line.from));
      decos.push(hide.range(line.from + off, line.from + off + lead));
    }
  };

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const parent = node.node.parent;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          lineClass(node.from, `cm-heading cm-h${heading[1]}`);
          return;
        }
        switch (name) {
          case "HeaderMark": {
            if (parent && /^ATXHeading/.test(parent.name) && !lineActive(node.from)) {
              const next = doc.sliceString(node.to, node.to + 1);
              decos.push(hide.range(node.from, next === " " ? node.to + 1 : node.to));
            }
            break;
          }
          case "Emphasis":
            decos.push(Decoration.mark({ class: "cm-em" }).range(node.from, node.to));
            break;
          case "StrongEmphasis":
            decos.push(Decoration.mark({ class: "cm-strong" }).range(node.from, node.to));
            break;
          case "Strikethrough":
            decos.push(Decoration.mark({ class: "cm-strike" }).range(node.from, node.to));
            break;
          case "EmphasisMark":
          case "StrikethroughMark":
            if (parent && !spanActive(parent.from, parent.to)) decos.push(hide.range(node.from, node.to));
            break;
          case "InlineCode":
            code.push([node.from, node.to]);
            decos.push(Decoration.mark({ class: "cm-inline-code" }).range(node.from, node.to));
            break;
          case "CodeMark":
            if (parent?.name === "InlineCode" && !spanActive(parent.from, parent.to))
              decos.push(hide.range(node.from, node.to));
            break;
          case "FencedCode":
          case "CodeBlock": {
            code.push([node.from, node.to]);
            const first = doc.lineAt(node.from).number;
            const last = doc.lineAt(node.to).number;
            const fenced = name === "FencedCode";
            const editing = rangeActive(node.from, node.to);
            const closed = fenced && last > first && /^\s*(`{3,}|~{3,})\s*$/.test(doc.line(last).text);
            for (let l = first; l <= last; l++) {
              const fence = fenced && !editing && (l === first || (l === last && closed));
              const cls = `cm-codeblock${l === first ? " cm-codeblock-begin" : ""}${l === last ? " cm-codeblock-end" : ""}${fence ? " cm-fence-hidden" : ""}`;
              lineClass(doc.line(l).from, cls);
            }
            if (fenced && !editing) {
              // Hide the ``` fences (Obsidian style); show the language as a small label.
              const open = doc.line(first);
              const lang = open.text.replace(/^\s*(`{3,}|~{3,})/, "").trim();
              if (open.length) decos.push(Decoration.replace({ widget: new TextWidget(lang, "cm-code-lang") }).range(open.from, open.to));
              const close = doc.line(last);
              if (closed && close.length) decos.push(hide.range(close.from, close.to));
            }
            return false;
          }
          case "Blockquote": {
            const first = doc.lineAt(node.from).number;
            const last = doc.lineAt(node.to).number;
            for (let l = first; l <= last; l++) lineClass(doc.line(l).from, "cm-blockquote");
            break;
          }
          case "QuoteMark":
            if (!lineActive(node.from)) {
              const next = doc.sliceString(node.to, node.to + 1);
              decos.push(hide.range(node.from, next === " " ? node.to + 1 : node.to));
            }
            break;
          case "HorizontalRule":
            if (!lineActive(node.from)) decos.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
            break;
          case "ListItem":
            listIndent(node.node);
            break;
          case "ListMark": {
            const item = parent;
            const list = item?.parent;
            const after = doc.sliceString(node.to, node.to + 4);
            const isTask = /^ \[[ xX\-/]\]/.test(after);
            if (isTask) {
              if (!spanActive(node.from, node.to)) decos.push(hide.range(node.from, node.to + 1));
            } else if (list?.name === "BulletList" && !spanActive(node.from, node.to)) {
              decos.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
            }
            break;
          }
          case "TaskMarker": {
            const checked = /\[[xX\-/]\]/.test(doc.sliceString(node.from, node.to));
            const sel = state.selection.main;
            const inside = view.hasFocus && sel.from >= node.from && sel.to <= node.to && sel.empty && sel.from > node.from;
            if (!inside) {
              decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, node.from) }).range(node.from, node.to));
              if (checked) {
                const line = doc.lineAt(node.from);
                if (node.to + 1 < line.to)
                  decos.push(Decoration.mark({ class: "cm-task-done" }).range(node.to + 1, line.to));
              }
            }
            break;
          }
          case "Link": {
            if (spanActive(node.from, node.to)) break;
            const marks = node.node.getChildren("LinkMark");
            const url = node.node.getChild("URL");
            if (marks.length >= 2 && url) {
              const href = doc.sliceString(url.from, url.to);
              decos.push(hide.range(marks[0].from, marks[0].to));
              decos.push(hide.range(marks[1].from, node.to));
              const external = /^[a-z][a-z0-9+.-]*:/i.test(href);
              decos.push(
                Decoration.mark({
                  class: external ? "cm-link cm-external-link" : "cm-wikilink cm-link-rendered",
                  attributes: external ? { "data-url": href } : { "data-target": decodeURIComponent(href.split("#")[0]) },
                }).range(marks[0].to, marks[1].from),
              );
            }
            return false;
          }
          case "Image": {
            if (spanActive(node.from, node.to)) break;
            const url = node.node.getChild("URL");
            if (!url) break;
            const href = doc.sliceString(url.from, url.to);
            const src = /^(https?:|data:)/.test(href)
              ? href
              : (() => {
                  const resolved = opts.resolver().resolve(decodeURIComponent(href), opts.path());
                  return resolved ? opts.imageUrl(resolved) : "";
                })();
            if (src) decos.push(Decoration.replace({ widget: new ImageWidget(src, "", "") }).range(node.from, node.to));
            return false;
          }
          case "URL":
            if (parent?.name === "Autolink" || parent?.name === "Document" || parent?.name === "Paragraph") {
              decos.push(
                Decoration.mark({ class: "cm-link cm-external-link", attributes: { "data-url": doc.sliceString(node.from, node.to) } }).range(
                  node.from,
                  node.to,
                ),
              );
            }
            break;
        }
      },
    });
  }

  const inCode = (a: number, b: number) => code.some(([f, t]) => a < t && b > f);
  const resolver = opts.resolver();
  const path = opts.path();

  for (const { from, to } of view.visibleRanges) {
    const text = doc.sliceString(from, to);
    let m: RegExpExecArray | null;

    WIKI_RE.lastIndex = 0;
    while ((m = WIKI_RE.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (inCode(start, end)) continue;
      const embed = m[1] === "!";
      const { target, fragment, alias } = parseLinkText(m[2]);
      const resolved = target ? resolver.resolve(target, path) : path;
      const cls = `cm-wikilink${resolved ? "" : " is-unresolved"}`;
      const attrs = { "data-target": target + (fragment ? `#${fragment}` : "") };
      if (spanActive(start, end)) {
        decos.push(Decoration.mark({ class: `${cls} cm-wikilink-source`, attributes: attrs }).range(start, end));
        continue;
      }
      if (embed && resolved && /\.excalidraw(\.md)?$/i.test(resolved)) {
        decos.push(Decoration.replace({ widget: new DrawingWidget(resolved, opts) }).range(start, end));
        continue;
      }
      if (embed && resolved && IMAGE_EXTS.has(extOf(resolved))) {
        const width = /^\d+(x\d+)?$/.test(alias) ? alias.split("x")[0] : "";
        decos.push(Decoration.replace({ widget: new ImageWidget(opts.imageUrl(resolved), target, width) }).range(start, end));
        continue;
      }
      const label = alias || (target ? displayName(target) : "") + (fragment ? (target ? " > " : "") + fragment : "");
      decos.push(
        Decoration.replace({
          widget: new LinkWidget(embed ? `⧉ ${label}` : label, `${cls} cm-link-rendered`, attrs["data-target"]),
        }).range(start, end),
      );
    }

    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(text))) {
      const start = from + m.index + m[1].length;
      const end = start + 1 + m[2].length;
      if (inCode(start, end) || /^[\d/]+$/.test(m[2])) continue;
      const line = doc.lineAt(start);
      if (start === line.from && /^#+\s/.test(line.text)) continue;
      decos.push(Decoration.mark({ class: "cm-tag", attributes: { "data-tag": m[2] } }).range(start, end));
    }

    MI_RE.lastIndex = 0;
    while ((m = MI_RE.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (inCode(start, end) || spanActive(start, end)) continue;
      decos.push(Decoration.replace({ widget: new TextWidget(m[1] ?? m[2], "material-symbols-outlined mi-inline") }).range(start, end));
    }

    EMOJI_RE.lastIndex = 0;
    while ((m = EMOJI_RE.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      const emoji = emojiData[m[1]];
      if (!emoji || inCode(start, end) || spanActive(start, end)) continue;
      decos.push(Decoration.replace({ widget: new TextWidget(emoji, "cm-emoji") }).range(start, end));
    }

    HIGHLIGHT_RE.lastIndex = 0;
    while ((m = HIGHLIGHT_RE.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (inCode(start, end)) continue;
      decos.push(Decoration.mark({ class: "cm-highlight" }).range(start, end));
      if (!spanActive(start, end)) {
        decos.push(hide.range(start, start + 2));
        decos.push(hide.range(end - 2, end));
      }
    }
  }

  // Frontmatter block styling (when shown as source).
  const fm = frontmatterRange(state);
  if (fm) {
    const last = doc.lineAt(fm.to).number;
    for (let l = 1; l <= last; l++) lineClass(doc.line(l).from, "cm-frontmatter");
  }

  return Decoration.set(dedupeReplacements(decos), true);
}

/** Drop replace decorations nested inside other replace decorations (CodeMirror rejects overlaps). */
function dedupeReplacements(decos: Range<Decoration>[]): Range<Decoration>[] {
  const isReplace = (d: Range<Decoration>) =>
    d.from < d.to && (d.value as unknown as { isReplace?: boolean }).isReplace === true;
  const replaces = decos.filter(isReplace).sort((a, b) => a.from - b.from || b.to - a.to);
  const keep = new Set<Range<Decoration>>();
  let coveredTo = -1;
  for (const r of replaces) {
    if (r.from >= coveredTo) {
      keep.add(r);
      coveredTo = r.to;
    }
  }
  return decos.filter((d) => !isReplace(d) || keep.has(d));
}

export function livePreview(opts: LivePreviewOptions) {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view, opts);
      }
      update(u: ViewUpdate) {
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          u.focusChanged ||
          syntaxTree(u.startState) !== syntaxTree(u.state) ||
          u.transactions.some((t) => t.effects.some((e) => e.is(refreshLivePreview)))
        ) {
          this.decorations = build(u.view, opts);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  const clicks = EditorView.domEventHandlers({
    mousedown(e) {
      const el = e.target as HTMLElement;
      const mod = e.metaKey || e.ctrlKey;
      const tag = el.closest<HTMLElement>(".cm-tag");
      if (tag && mod) {
        e.preventDefault();
        opts.openTag(tag.dataset.tag ?? "");
        return true;
      }
      const ext = el.closest<HTMLElement>(".cm-external-link");
      if (ext?.dataset.url && (mod || !ext.closest(".cm-line")?.classList.contains("cm-activeLine"))) {
        e.preventDefault();
        opts.openExternal(ext.dataset.url);
        return true;
      }
      const rendered = el.closest<HTMLElement>(".cm-link-rendered");
      if (rendered) {
        e.preventDefault();
        opts.openLink(rendered.dataset.target ?? "", mod);
        return true;
      }
      const source = el.closest<HTMLElement>(".cm-wikilink-source");
      if (source && mod) {
        e.preventDefault();
        opts.openLink(source.dataset.target ?? "", true);
        return true;
      }
      return false;
    },
  });

  return [plugin, clicks, blockWidgets(opts)];
}

// ------------------------------------------------------------------ block widgets
const isCalloutLine = (line: string) => {
  const rest = line.replace(/^\s*>\s*/, "");
  return rest.startsWith("[!") || CUSTOM_CALLOUT_RE.test(rest);
};

// Whole-block renderings (tables, callouts, properties). Block replacements must come
// from a StateField; they reveal their markdown when the cursor enters the block.

function frontmatterRange(state: EditorState): { from: number; to: number } | null {
  const head = state.doc.sliceString(0, Math.min(state.doc.length, 20000));
  const m = /^---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(head);
  if (!m) return null;
  return { from: 0, to: state.doc.lineAt(Math.max(0, m[0].replace(/\n$/, "").length)).to };
}

class BlockWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly cls: string,
    readonly from: number,
    readonly opts: LivePreviewOptions,
  ) {
    super();
  }
  eq(o: BlockWidget) {
    return o.html === this.html && o.cls === this.cls && o.from === this.from;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = `cm-block-widget markdown-rendered ${this.cls}`;
    el.innerHTML = this.html;
    el.addEventListener("mousedown", (e) => {
      const t = e.target as HTMLElement;
      const link = t.closest<HTMLElement>("a.internal-link");
      const tag = t.closest<HTMLElement>("a.tag");
      const ext = t.closest<HTMLAnchorElement>("a.external-link");
      e.preventDefault();
      if (link) return this.opts.openLink((link.dataset.href ?? "") + (link.dataset.fragment ? `#${link.dataset.fragment}` : ""), e.metaKey || e.ctrlKey);
      if (tag) return this.opts.openTag(tag.dataset.tag ?? "");
      if (ext) return this.opts.openExternal(ext.getAttribute("href") ?? "");
      if (t.closest(".callout-fold")) return el.querySelector(".callout")?.classList.toggle("is-collapsed");
      // Anywhere else: reveal the markdown for editing.
      view.dispatch({ selection: { anchor: this.from } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

// ------------------------------------------------------------------ editable tables
// Tables stay rendered while you edit them: every cell is editable in place and edits are
// written back to the markdown. Rows and columns are added, moved, aligned and deleted from the
// right-click menu, which also offers "Edit as Markdown" (the only way to see the raw table).

/** Line range of the table block containing `pos` (contiguous non-blank lines with a pipe). */
function tableBounds(state: EditorState, pos: number): { from: number; to: number } {
  const doc = state.doc;
  const isRow = (n: number) => {
    const t = doc.line(n).text;
    return t.trim() !== "" && t.includes("|");
  };
  let a = doc.lineAt(Math.min(pos, doc.length)).number;
  let b = a;
  while (a > 1 && isRow(a - 1)) a--;
  while (b < doc.lines && isRow(b + 1)) b++;
  return { from: doc.line(a).from, to: doc.line(b).to };
}

const revealTable = StateEffect.define<number | null>();

/** Start of the table currently shown as markdown source (after a header double-click). */
const revealedTable = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(revealTable)) return e.value;
    if (value === null) return null;
    const pos = tr.changes.mapPos(value);
    if (tr.selection || tr.docChanged) {
      const b = tableBounds(tr.state, pos);
      const inside = tr.state.selection.ranges.some((r) => r.head >= b.from && r.head <= b.to);
      if (!inside) return null;
    }
    return pos;
  },
});

interface TableDomState {
  source: string;
  model: TableModel;
  /** Multi-cell selection (Obsidian style): keyboard focus stays in the anchor cell. */
  sel: { anchor: CellPos; focus: CellPos } | null;
  /** Removes the document listener that drops the selection on a click outside the table. */
  disarm?: () => void;
}
const tableStates = new WeakMap<HTMLElement, TableDomState>();

function inlineHtml(opts: LivePreviewOptions, text: string): string {
  if (!text.trim()) return "";
  return opts.render(text).trim().replace(/^<p[^>]*>/, "").replace(/<\/p>$/, "");
}

class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly opts: LivePreviewOptions,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-block-widget markdown-rendered cm-table-widget cm-table-editable";
    tableStates.set(el, { source: this.source, model: parseTable(this.source), sel: null });
    this.build(el, view);
    return el;
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const st = tableStates.get(dom);
    if (!st) return false;
    if (st.source === this.source) return true; // our own edit: DOM already up to date
    st.source = this.source;
    st.model = parseTable(this.source);
    this.build(dom, view);
    return true;
  }
  ignoreEvent() {
    return true;
  }
  destroy(dom: HTMLElement) {
    tableStates.get(dom)?.disarm?.();
  }

  /** (Re)renders the table, keeping keyboard focus on the same cell. */
  private build(el: HTMLElement, view: EditorView, focusAt?: { r: number; c: number; caret?: "end" | "start" }) {
    const st = tableStates.get(el)!;
    const active = document.activeElement as HTMLElement | null;
    const focus =
      focusAt ??
      (active && el.contains(active) && active.dataset.r !== undefined
        ? { r: Number(active.dataset.r), c: Number(active.dataset.c), caret: "end" as const }
        : undefined);
    const m = st.model;
    const opts = this.opts;
    el.replaceChildren();
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    const table = document.createElement("table");
    // Grid semantics so assistive tech announces the multi-cell selection (aria-selected).
    table.setAttribute("role", "grid");
    table.setAttribute("aria-multiselectable", "true");
    const cellAt = (r: number, c: number) => table.querySelector<HTMLElement>(`[data-r="${r}"][data-c="${c}"]`);

    /** Writes the model back to the document. `block` edits (paste, cut, clear) are their own undo step. */
    const commit = (next: TableModel, focusNext?: { r: number; c: number; caret?: "end" | "start" }, block?: "input.paste" | "delete.cut" | "delete" | "move.table") => {
      const from = view.posAtDOM(el);
      const text = serializeTable(next);
      if (view.state.doc.sliceString(from, from + st.source.length) !== st.source) return;
      const old = st.source;
      st.source = text;
      st.model = next;
      if (focusNext) this.build(el, view, focusNext);
      view.dispatch({
        changes: { from, to: from + old.length, insert: text },
        userEvent: block ?? "input.table",
        annotations: block ? isolateHistory.of("full") : undefined,
      });
    };
    const focusCell = (r: number, c: number, caret: "end" | "start" | "all" = "end") => {
      const cell = cellAt(r, c);
      if (!cell) return;
      cell.focus();
      const range = document.createRange();
      range.selectNodeContents(cell);
      if (caret !== "all") range.collapse(caret === "start");
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    };
    // ---- multi-cell selection
    const lastRow = () => st.model.rows.length - 1;
    const lastCol = () => st.model.header.length - 1;
    /** The selected cell range, only when it spans more than one cell. */
    const multiRange = (): CellRange | null => {
      if (!st.sel) return null;
      const rg = clampRange(st.model, cellRange(st.sel.anchor, st.sel.focus));
      return rg.r0 === rg.r1 && rg.c0 === rg.c1 ? null : rg;
    };
    // One accent frame around the whole range (spreadsheet style) on top of the per-cell tint,
    // so the selection stays readable even in skins whose accent is close to the stripe colour.
    const rangeBox = document.createElement("div");
    rangeBox.className = "table-range-box";
    rangeBox.hidden = true;
    const placeRangeBox = () => {
      const rg = multiRange();
      const a = rg && cellAt(rg.r0, rg.c0);
      const b = rg && cellAt(rg.r1, rg.c1);
      if (!a || !b || !wrap.isConnected) {
        rangeBox.hidden = true;
        return;
      }
      const box = wrap.getBoundingClientRect();
      const ab = a.getBoundingClientRect();
      const bb = b.getBoundingClientRect();
      rangeBox.style.left = `${ab.left - box.left}px`;
      rangeBox.style.top = `${ab.top - box.top}px`;
      rangeBox.style.width = `${bb.right - ab.left}px`;
      rangeBox.style.height = `${bb.bottom - ab.top}px`;
      rangeBox.hidden = false;
    };
    const paintRange = () => {
      const rg = multiRange();
      el.classList.toggle("has-cell-range", !!rg);
      for (const cell of table.querySelectorAll<HTMLElement>("[data-r]")) {
        const on = !!rg && inRange(rg, Number(cell.dataset.r), Number(cell.dataset.c));
        cell.classList.toggle("is-cell-selected", on);
        if (rg) cell.setAttribute("aria-selected", String(on));
        else cell.removeAttribute("aria-selected");
      }
      placeRangeBox();
      // A click anywhere outside this table (another table, the note, the sidebar) drops the range.
      // focusout alone is not enough: Chromium skips focus events while the window is unfocused.
      st.disarm?.();
      st.disarm = undefined;
      if (rg) {
        const outside = (e: MouseEvent) => {
          const t = e.target as Element | null;
          if (!t || el.contains(t) || t.closest?.(".menu")) return;
          clearSel();
        };
        document.addEventListener("mousedown", outside, true);
        st.disarm = () => document.removeEventListener("mousedown", outside, true);
      }
    };
    const setRange = (anchor: CellPos, focusPos: CellPos) => {
      st.sel = { anchor, focus: focusPos };
      paintRange();
      if (multiRange()) {
        // Keep focus in the anchor cell (it receives keys, copy, cut and paste) without a text selection.
        const anchorCell = cellAt(anchor.r, anchor.c);
        if (anchorCell && document.activeElement !== anchorCell) focusCell(anchor.r, anchor.c);
        collapseSel();
      }
    };
    const collapseSel = () => {
      const ds = window.getSelection();
      if (ds?.rangeCount) ds.collapseToEnd();
    };
    const clearSel = () => {
      if (!st.sel) return;
      st.sel = null;
      paintRange();
    };
    /** Selects `range` after a block edit and re-renders with focus on its first cell. */
    const commitRange = (next: TableModel, range: CellRange, block: "input.paste" | "delete.cut" | "delete") => {
      const rg = clampRange(next, range);
      st.sel = { anchor: { r: rg.r0, c: rg.c0 }, focus: { r: rg.r1, c: rg.c1 } };
      commit(next, { r: rg.r0, c: rg.c0 }, block);
    };
    const writeCells = (data: DataTransfer, rg: CellRange) => {
      const grid = sliceRange(st.model, rg);
      data.setData("text/plain", gridToTsv(grid));
      data.setData("text/html", gridToHtml(grid));
      data.setData(CELLS_MIME, JSON.stringify(grid));
    };
    const copyCellsToClipboard = (rg: CellRange) => {
      const grid = sliceRange(st.model, rg);
      const tsv = gridToTsv(grid);
      const html = gridToHtml(grid);
      const fallback = () => navigator.clipboard.writeText(tsv).catch(() => undefined);
      try {
        navigator.clipboard
          .write([new ClipboardItem({ "text/plain": new Blob([tsv], { type: "text/plain" }), "text/html": new Blob([html], { type: "text/html" }) })])
          .catch(fallback);
      } catch {
        fallback();
      }
    };
    const pasteInto = (grid: string[][], at: CellPos, fill: CellRange | null) => {
      const res = pasteGrid(st.model, at, grid, fill ?? undefined);
      commitRange(res.model, res.range, "input.paste");
    };
    const cellPosOf = (node: Element | null): CellPos | null => {
      const cell = node?.closest<HTMLElement>("[data-r]");
      if (!cell || !table.contains(cell)) return null;
      return { r: Number(cell.dataset.r), c: Number(cell.dataset.c) };
    };
    /** Mouse drag from a cell: once it crosses into another cell it becomes a cell range. */
    const startDrag = (from: CellPos) => {
      const move = (e: MouseEvent) => {
        if (!(e.buttons & 1)) return up();
        const pos = cellPosOf(document.elementFromPoint(e.clientX, e.clientY));
        if (!pos) return;
        if (st.sel || pos.r !== from.r || pos.c !== from.c) {
          e.preventDefault();
          if (!st.sel || st.sel.focus.r !== pos.r || st.sel.focus.c !== pos.c) setRange(from, pos);
          else collapseSel();
        }
      };
      const up = () => {
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    };

    const leave = (after: boolean) => {
      const from = view.posAtDOM(el);
      const to = from + st.source.length;
      const doc = view.state.doc;
      const pos = after ? Math.min(doc.length, to + 1) : Math.max(0, from - 1);
      view.focus();
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    };

    const makeCell = (tag: "th" | "td", r: number, c: number, text: string) => {
      const cell = document.createElement(tag);
      cell.dataset.r = String(r);
      cell.dataset.c = String(c);
      cell.contentEditable = "plaintext-only";
      cell.spellcheck = view.contentDOM.spellcheck;
      if (m.align[c]) cell.style.textAlign = m.align[c]!;
      cell.innerHTML = inlineHtml(opts, text);
      cell.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey && active && table.contains(active) && active.dataset.r !== undefined) {
          // Shift+click: extend the selection from the anchor (the cell being edited).
          e.preventDefault();
          const anchor = multiRange() && st.sel ? st.sel.anchor : { r: Number(active.dataset.r), c: Number(active.dataset.c) };
          setRange(anchor, { r, c });
          return;
        }
        clearSel();
        startDrag({ r, c });
        if (document.activeElement === cell) return;
        const t = e.target as HTMLElement;
        const link = t.closest<HTMLElement>("a.internal-link");
        const tag = t.closest<HTMLElement>("a.tag");
        const ext = t.closest<HTMLAnchorElement>("a.external-link");
        if (link || tag || ext) {
          e.preventDefault();
          if (link) opts.openLink((link.dataset.href ?? "") + (link.dataset.fragment ? `#${link.dataset.fragment}` : ""), e.metaKey || e.ctrlKey);
          else if (tag) opts.openTag(tag.dataset.tag ?? "");
          else if (ext) opts.openExternal(ext.getAttribute("href") ?? "");
        }
      });
      cell.addEventListener("focus", () => {
        const raw = editableCell(r < 0 ? st.model.header[c] : st.model.rows[r]?.[c] ?? "");
        if (cell.textContent !== raw || cell.childElementCount) {
          cell.textContent = raw;
          focusCell(r, c);
        }
        el.classList.add("is-editing");
      });
      cell.addEventListener("blur", () => {
        const raw = r < 0 ? st.model.header[c] : st.model.rows[r]?.[c] ?? "";
        cell.innerHTML = inlineHtml(opts, raw);
        el.classList.remove("is-editing");
      });
      cell.addEventListener("input", () => {
        const value = cleanCell(cell.textContent ?? "");
        const next: TableModel = {
          ...st.model,
          header: r < 0 ? st.model.header.map((h, i) => (i === c ? value : h)) : st.model.header,
          rows: r < 0 ? st.model.rows : st.model.rows.map((row, i) => (i === r ? row.map((x, j) => (j === c ? value : x)) : row)),
        };
        commit(next);
      });
      cell.addEventListener("keydown", (e) => {
        const cols = st.model.header.length;
        const last = st.model.rows.length - 1;
        const mod = e.metaKey || e.ctrlKey;
        const rg = multiRange();
        const domSel = window.getSelection();
        const atStart = domSel?.anchorOffset === 0 && domSel.isCollapsed;
        const atEnd = domSel?.isCollapsed && domSel.anchorOffset === (domSel.anchorNode?.textContent ?? "").length;
        const arrow = /^Arrow(Up|Down|Left|Right)$/.test(e.key);
        if (arrow && e.shiftKey && !mod && !e.altKey) {
          // Shift+arrows grow the cell selection (left/right only once the caret is at the cell edge).
          const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
          if (rg || vertical || (e.key === "ArrowRight" && atEnd) || (e.key === "ArrowLeft" && atStart)) {
            e.preventDefault();
            const anchor = rg && st.sel ? st.sel.anchor : { r, c };
            const f = rg && st.sel ? st.sel.focus : { r, c };
            const dr = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
            const dc = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
            setRange(anchor, { r: Math.max(-1, Math.min(last, f.r + dr)), c: Math.max(0, Math.min(cols - 1, f.c + dc)) });
            return;
          }
        }
        if (rg) {
          if (e.key === "Escape") {
            e.preventDefault();
            return clearSel();
          }
          if ((e.key === "Delete" || e.key === "Backspace") && !mod) {
            e.preventDefault();
            return commitRange(clearRange(st.model, rg), rg, "delete");
          }
          if (mod && e.key.toLowerCase() === "a") {
            e.preventDefault();
            e.stopPropagation();
            return setRange({ r: -1, c: 0 }, { r: last, c: cols - 1 });
          }
          // Copy / cut / paste / undo keep the selection (handled by the clipboard events below);
          // any other key goes back to editing the anchor cell.
          if (!(mod && /^[cxvzy]$/i.test(e.key)) && !/^(Shift|Control|Alt|Meta)$/.test(e.key)) clearSel();
        }
        if (mod && e.key.toLowerCase() === "z") {
          e.preventDefault();
          (e.shiftKey ? redo : undo)(view);
          return;
        }
        if (mod && e.key.toLowerCase() === "y") {
          e.preventDefault();
          redo(view);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          let nr = r;
          let nc = c + (e.shiftKey ? -1 : 1);
          if (nc >= cols) (nc = 0), nr++;
          if (nc < 0) (nc = cols - 1), nr--;
          if (nr < -1) return;
          if (nr > last) return commit(addRow(st.model), { r: nr, c: nc });
          return focusCell(nr, nc, "all");
        }
        if (mod && e.key.toLowerCase() === "a") {
          // Select the cell's text only (not the whole note); a second Mod+A selects every cell.
          e.preventDefault();
          e.stopPropagation();
          const txt = cell.textContent ?? "";
          if (window.getSelection()?.toString() === txt && (txt !== "" || cols > 1 || last >= 0)) {
            return setRange({ r: -1, c: 0 }, { r: last, c: cols - 1 });
          }
          const range = document.createRange();
          range.selectNodeContents(cell);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          return;
        }
        if (e.key === "Enter" && e.shiftKey) {
          // Line break inside the cell (saved as <br>).
          e.preventDefault();
          document.execCommand("insertText", false, "\n");
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          if (r >= last) return commit(addRow(st.model), { r: r + 1, c });
          return focusCell(r + 1, c);
        }
        if (e.key === "Escape") {
          e.preventDefault();
          return leave(true);
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          return r >= last ? leave(true) : focusCell(r + 1, c);
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          return r <= -1 ? leave(false) : focusCell(r - 1, c);
        }
        if (e.key === "ArrowRight" && atEnd && c < cols - 1) {
          e.preventDefault();
          return focusCell(r, c + 1, "start");
        }
        if (e.key === "ArrowLeft" && atStart && c > 0) {
          e.preventDefault();
          return focusCell(r, c - 1, "end");
        }
      });
      // Clipboard: with several cells selected, copy/cut/paste work on the whole range
      // (TSV + HTML table for other apps, cell markdown for BRAIN2). Otherwise a tabular
      // clipboard (spreadsheet, markdown table) is pasted as cells from this one.
      cell.addEventListener("copy", (e) => {
        const rg = multiRange();
        if (!rg || !e.clipboardData) return;
        e.preventDefault();
        writeCells(e.clipboardData, rg);
      });
      cell.addEventListener("cut", (e) => {
        const rg = multiRange();
        if (!rg || !e.clipboardData) return;
        e.preventDefault();
        writeCells(e.clipboardData, rg);
        commitRange(clearRange(st.model, rg), rg, "delete.cut");
      });
      cell.addEventListener("paste", (e) => {
        const data = e.clipboardData;
        if (!data) return;
        const rg = multiRange();
        const grid = parseClipboardGrid(
          { cells: data.getData(CELLS_MIME), text: data.getData("text/plain"), html: data.getData("text/html") },
          !!rg,
        );
        if (!grid) return; // plain text (or files): normal paste into this cell
        e.preventDefault();
        pasteInto(grid, rg ? { r: rg.r0, c: rg.c0 } : { r, c }, rg);
      });
      return cell;
    };

    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    m.header.forEach((h, c) => hr.append(makeCell("th", -1, c, h)));
    thead.append(hr);
    const tbody = document.createElement("tbody");
    m.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      row.forEach((cell, c) => tr.append(makeCell("td", r, c, cell)));
      tbody.append(tr);
    });
    table.append(thead, tbody);
    const addR = document.createElement("button");
    addR.className = "table-add table-add-row";
    addR.title = "Add row";
    addR.textContent = "+";
    addR.addEventListener("mousedown", (e) => {
      e.preventDefault();
      commit(addRow(st.model), { r: st.model.rows.length, c: 0 });
    });
    const addC = document.createElement("button");
    addC.className = "table-add table-add-col";
    addC.title = "Add column";
    addC.textContent = "+";
    addC.addEventListener("mousedown", (e) => {
      e.preventDefault();
      commit(addColumn(st.model), { r: -1, c: st.model.header.length });
    });
    // Row / column handles (shown on hover): click selects the whole row or column, Shift extends;
    // dragging one moves the row or column.
    const colHandle = document.createElement("button");
    colHandle.className = "table-handle table-handle-col";
    colHandle.title = "Click to select the column (Shift+click to extend), drag to move it";
    colHandle.setAttribute("aria-label", "Select column");
    colHandle.tabIndex = -1;
    const rowHandle = document.createElement("button");
    rowHandle.className = "table-handle table-handle-row";
    rowHandle.title = "Click to select the row (Shift+click to extend), drag to move it";
    rowHandle.setAttribute("aria-label", "Select row");
    rowHandle.tabIndex = -1;
    let hover: CellPos | null = null;
    table.addEventListener("mouseover", (e) => {
      const pos = cellPosOf(e.target as Element);
      const cell = pos && cellAt(pos.r, pos.c);
      if (!pos || !cell) return;
      hover = pos;
      if (st.sel) placeRangeBox(); // keep the frame aligned if the layout moved (resize, wrap)
      const box = wrap.getBoundingClientRect();
      const head = cellAt(-1, pos.c);
      const rowFirst = cellAt(pos.r, 0);
      if (head) {
        const hb = head.getBoundingClientRect();
        colHandle.style.left = `${hb.left - box.left + hb.width / 2}px`;
        colHandle.style.top = `${hb.top - box.top}px`;
        colHandle.dataset.c = String(pos.c);
      }
      if (rowFirst && pos.r >= 0) {
        const rb = rowFirst.getBoundingClientRect();
        rowHandle.style.left = `${rb.left - box.left}px`;
        rowHandle.style.top = `${rb.top - box.top + rb.height / 2}px`;
        rowHandle.dataset.r = String(pos.r);
        rowHandle.hidden = false;
      } else rowHandle.hidden = true;
      el.classList.add("show-handles");
    });
    wrap.addEventListener("mouseleave", () => el.classList.remove("show-handles"));
    const selectLine = (e: MouseEvent, kind: "row" | "col") => {
      e.preventDefault();
      e.stopPropagation();
      if (e.button !== 0) return;
      const n = Number(kind === "row" ? rowHandle.dataset.r : colHandle.dataset.c);
      if (!Number.isFinite(n) || !hover) return;
      const prev = e.shiftKey && st.sel ? st.sel.anchor : null;
      if (kind === "col") {
        const a = { r: -1, c: prev ? prev.c : n };
        focusCell(a.r, a.c);
        setRange(a, { r: lastRow(), c: n });
      } else {
        const a = { r: prev ? prev.r : n, c: 0 };
        focusCell(a.r, a.c);
        setRange(a, { r: n, c: lastCol() });
      }
    };
    // Dragging a handle moves the row / column (Obsidian style): a line shows where it will land.
    const dropLine = document.createElement("div");
    dropLine.className = "table-drop-line";
    dropLine.hidden = true;
    const dragLine = (e: MouseEvent, kind: "row" | "col") => {
      if (e.button !== 0 || e.shiftKey) return;
      const from = Number(kind === "row" ? rowHandle.dataset.r : colHandle.dataset.c);
      if (!Number.isFinite(from)) return;
      const x0 = e.clientX;
      const y0 = e.clientY;
      let dragging = false;
      let slot = from; // insertion index: the line lands before this row / column
      const cells = () =>
        kind === "row"
          ? st.model.rows.map((_, r) => cellAt(r, 0)!.parentElement!.getBoundingClientRect())
          : st.model.header.map((_, c) => cellAt(-1, c)!.getBoundingClientRect());
      const move = (ev: MouseEvent) => {
        if (!(ev.buttons & 1)) return up();
        if (!dragging && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        dragging = true;
        el.classList.add(kind === "row" ? "is-dragging-row" : "is-dragging-col");
        const rects = cells();
        const at = kind === "row" ? ev.clientY : ev.clientX;
        slot = rects.findIndex((b) => at < (kind === "row" ? b.top + b.height / 2 : b.left + b.width / 2));
        if (slot < 0) slot = rects.length;
        const box = wrap.getBoundingClientRect();
        const tb = table.getBoundingClientRect();
        const edge = slot < rects.length ? (kind === "row" ? rects[slot].top : rects[slot].left) : kind === "row" ? rects.at(-1)!.bottom : rects.at(-1)!.right;
        if (kind === "row") Object.assign(dropLine.style, { left: `${tb.left - box.left}px`, top: `${edge - box.top - 1}px`, width: `${tb.width}px`, height: "2px" });
        else Object.assign(dropLine.style, { left: `${edge - box.left - 1}px`, top: `${tb.top - box.top}px`, width: "2px", height: `${tb.height}px` });
        dropLine.hidden = slot === from || slot === from + 1;
      };
      const up = () => {
        document.removeEventListener("mousemove", move, true);
        document.removeEventListener("mouseup", up, true);
        el.classList.remove("is-dragging-row", "is-dragging-col");
        dropLine.hidden = true;
        if (!dragging) return;
        const to = slot > from ? slot - 1 : slot;
        if (to === from) return;
        const next = kind === "row" ? moveRow(st.model, from, to) : moveColumn(st.model, from, to);
        const rg = kind === "row" ? { r0: to, c0: 0, r1: to, c1: lastCol() } : { r0: -1, c0: to, r1: lastRow(), c1: to };
        st.sel = { anchor: { r: rg.r0, c: rg.c0 }, focus: { r: rg.r1, c: rg.c1 } };
        commit(next, { r: rg.r0, c: rg.c0 }, "move.table");
      };
      document.addEventListener("mousemove", move, true);
      document.addEventListener("mouseup", up, true);
    };
    colHandle.addEventListener("mousedown", (e) => {
      selectLine(e, "col");
      dragLine(e, "col");
    });
    rowHandle.addEventListener("mousedown", (e) => {
      selectLine(e, "row");
      dragLine(e, "row");
    });
    // Leaving the table (focus elsewhere in the app) drops the cell selection.
    table.addEventListener("focusout", () => {
      setTimeout(() => {
        if (!el.contains(document.activeElement)) clearSel();
      });
    });

    wrap.append(table, addC, addR, colHandle, rowHandle, rangeBox, dropLine);
    el.append(wrap);
    paintRange();

    // Right-click: row / column / table actions (Obsidian style).
    table.addEventListener("contextmenu", (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>("[data-r]");
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      const r = Number(t.dataset.r);
      const c = Number(t.dataset.c);
      const cur = st.model;
      const rg = multiRange();
      const selRange = rg && inRange(rg, r, c) ? rg : null;
      if (!selRange) clearSel();
      const rangeItems: EditorMenuItem[] = selRange
        ? [
            { label: "Copy cells", icon: "content_copy", action: () => copyCellsToClipboard(selRange) },
            {
              label: "Cut cells",
              icon: "content_cut",
              action: () => {
                copyCellsToClipboard(selRange);
                commitRange(clearRange(st.model, selRange), selRange, "delete.cut");
              },
            },
            {
              label: "Paste cells",
              icon: "content_paste",
              action: () => {
                navigator.clipboard
                  .readText()
                  .then((text) => {
                    const grid = parseClipboardGrid({ text }, true);
                    if (grid) pasteInto(grid, { r: selRange.r0, c: selRange.c0 }, selRange);
                  })
                  .catch(() => undefined);
              },
            },
            { label: "Clear cells", icon: "backspace", action: () => commitRange(clearRange(st.model, selRange), selRange, "delete") },
            { separator: true },
          ]
        : [];
      const cols = cur.header.length;
      const header = r < 0;
      const align = (a: Align) => () => commit(setAlign(st.model, c, a), { r, c });
      opts.menu(e, [
        ...rangeItems,
        { label: "Insert row above", icon: "add_row_above", disabled: header, action: () => commit(addRow(st.model, r), { r, c }) },
        { label: "Insert row below", icon: "add_row_below", action: () => commit(addRow(st.model, r + 1), { r: r + 1, c }) },
        { label: "Move row up", icon: "arrow_upward", disabled: header || r === 0, action: () => commit(moveRow(st.model, r, r - 1), { r: r - 1, c }) },
        { label: "Move row down", icon: "arrow_downward", disabled: header || r >= cur.rows.length - 1, action: () => commit(moveRow(st.model, r, r + 1), { r: r + 1, c }) },
        { label: "Delete row", icon: "delete", danger: true, disabled: header, action: () => commit(deleteRow(st.model, r), { r: Math.min(r, st.model.rows.length - 2), c }) },
        { separator: true },
        { label: "Insert column left", icon: "add_column_left", action: () => commit(addColumn(st.model, c), { r, c }) },
        { label: "Insert column right", icon: "add_column_right", action: () => commit(addColumn(st.model, c + 1), { r, c: c + 1 }) },
        { label: "Move column left", icon: "arrow_back", disabled: c === 0, action: () => commit(moveColumn(st.model, c, c - 1), { r, c: c - 1 }) },
        { label: "Move column right", icon: "arrow_forward", disabled: c >= cols - 1, action: () => commit(moveColumn(st.model, c, c + 1), { r, c: c + 1 }) },
        { label: "Delete column", icon: "delete", danger: true, disabled: cols <= 1, action: () => commit(deleteColumn(st.model, c), { r, c: Math.min(c, cols - 2) }) },
        { separator: true },
        { label: "Align left", icon: "format_align_left", action: align("left") },
        { label: "Align center", icon: "format_align_center", action: align("center") },
        { label: "Align right", icon: "format_align_right", action: align("right") },
        { separator: true },
        {
          label: "Edit as Markdown",
          icon: "code",
          action: () => {
            const from = view.posAtDOM(el);
            (document.activeElement as HTMLElement | null)?.blur();
            view.focus();
            view.dispatch({ effects: revealTable.of(from), selection: { anchor: from } });
          },
        },
        { label: "Copy as Markdown", icon: "content_copy", action: () => navigator.clipboard.writeText(st.source).catch(() => undefined) },
        {
          label: "Delete table",
          icon: "delete_forever",
          danger: true,
          action: () => {
            const from = view.posAtDOM(el);
            const to = Math.min(view.state.doc.length, from + st.source.length + 1);
            view.focus();
            view.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete" });
          },
        },
      ]);
    });
    if (focus) {
      const r = Math.min(focus.r, st.model.rows.length - 1);
      const c = Math.min(focus.c, st.model.header.length - 1);
      // Defer so the DOM is attached when CodeMirror swaps the widget in.
      queueMicrotask(() => focusCell(r, c, focus.caret));
    }
  }
}

function blockDecorations(state: EditorState, opts: LivePreviewOptions): DecorationSet {
  const doc = state.doc;
  const sel = state.selection.ranges;
  const touched = (from: number, to: number) => sel.some((r) => r.from <= to && r.to >= from);
  const decos: Range<Decoration>[] = [];
  const render = (md: string) => opts.render(md);

  const fm = frontmatterRange(state);
  const propsMode = opts.propertiesMode();
  // A freshly opened note has its cursor at 0; that shouldn't count as editing the frontmatter.
  const atStart = sel.length === 1 && sel[0].empty && sel[0].head === 0;
  if (fm && propsMode !== "source" && (atStart || !touched(fm.from, fm.to))) {
    const html = propsMode === "hidden" ? "" : render(doc.sliceString(fm.from, fm.to) + "\n");
    decos.push(
      Decoration.replace({
        widget: new BlockWidget(html || "", propsMode === "hidden" ? "cm-props-hidden" : "cm-props", fm.from, opts),
        block: true,
      }).range(fm.from, fm.to),
    );
  }

  const revealed = state.field(revealedTable, false) ?? null;
  // Tables are only shown as markdown when explicitly revealed or when a selection lands inside them (e.g. search).
  const inside = (from: number, to: number) => sel.some((r) => (r.from > from && r.from < to) || (r.to > from && r.to < to));
  const tree = ensureSyntaxTree(state, doc.length, 40) ?? syntaxTree(state);
  tree.iterate({
    enter: (node) => {
      if (node.name === "Table") {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        if (fm && from <= fm.to) return false;
        const shown = (revealed !== null && revealed >= from && revealed <= to) || inside(from, to);
        if (!shown) decos.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(from, to), opts), block: true }).range(from, to));
        return false;
      }
      if (node.name === "Blockquote" && isCalloutLine(doc.lineAt(node.from).text)) {
        const from = doc.lineAt(node.from).from;
        const to = doc.lineAt(node.to).to;
        if (fm && from <= fm.to) return false;
        if (!touched(from, to)) {
          decos.push(Decoration.replace({ widget: new BlockWidget(render(doc.sliceString(from, to)), "cm-callout-widget", from, opts), block: true }).range(from, to));
        }
        return false;
      }
      if (node.name === "FencedCode" || node.name === "CodeBlock") return false;
      return undefined;
    },
  });
  return Decoration.set(decos, true);
}

function blockWidgets(opts: LivePreviewOptions) {
  const field = StateField.define<DecorationSet>({
    create: (state) => blockDecorations(state, opts),
    update(value, tr) {
      if (tr.docChanged || tr.selection || tr.effects.some((e) => e.is(refreshLivePreview) || e.is(revealTable))) {
        return blockDecorations(tr.state, opts);
      }
      return value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return [revealedTable, field];
}
