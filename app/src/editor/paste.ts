// Smart paste for markdown notes.
//   Mod-V        rich text (web pages, Slack, Docs, Word…) becomes markdown: lists, bold, links, headings, tables.
//   Mod-Shift-V  plain text, but bullets ("•", "◦"…) still become markdown lists and any markdown is kept.
// Mod = Cmd on macOS, Ctrl on Windows/Linux.
import { syntaxTree } from "@codemirror/language";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s/;

// ------------------------------------------------------------------ HTML -> markdown
/** Slack (and some editors) flatten nested lists and store the level in an attribute. */
function flatIndent(li: HTMLElement): number {
  const own = li.getAttribute("data-stringify-indent");
  const parent = li.parentElement?.getAttribute("data-indent") ?? li.parentElement?.getAttribute("data-stringify-indent");
  return Number(own ?? parent ?? 0) || 0;
}

const styleOf = (n: Node) => ((n as HTMLElement).getAttribute?.("style") ?? "").toLowerCase();

let service: TurndownService | null = null;
function turndown(): TurndownService {
  if (service) return service;
  const td = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
  });
  td.use(gfm);
  td.remove(["script", "style", "meta", "title", "head", "noscript"]);
  td.addRule("listItem", {
    filter: "li",
    replacement(content, node) {
      const li = node as HTMLElement;
      const parent = li.parentElement;
      let prefix = "- ";
      if (parent?.nodeName === "OL") {
        const start = Number(parent.getAttribute("start")) || 1;
        prefix = `${start + Array.prototype.indexOf.call(parent.children, li)}. `;
      }
      const body = content
        .replace(/^\n+/, "")
        .replace(/\n+$/, "\n")
        .replace(/\n(?!$)/g, `\n${" ".repeat(prefix.length)}`);
      return `${"    ".repeat(flatIndent(li))}${prefix}${body}${li.nextSibling && !body.endsWith("\n") ? "\n" : ""}`;
    },
  });
  // Google Docs wraps the whole selection in <b style="font-weight:normal">.
  td.addRule("notBold", {
    filter: (n) => n.nodeName === "B" && /font-weight:\s*(normal|400)/.test(styleOf(n)),
    replacement: (content) => content,
  });
  // …and marks bold/italic with inline styles on spans.
  td.addRule("styledSpan", {
    filter: (n) => n.nodeName === "SPAN" && /font-weight:\s*(bold|[6-9]00)|font-style:\s*italic/.test(styleOf(n)),
    replacement(content, n) {
      if (!content.trim()) return content;
      const s = styleOf(n);
      const mark = (/font-weight:\s*(bold|[6-9]00)/.test(s) ? "**" : "") + (/font-style:\s*italic/.test(s) ? "*" : "");
      const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(content)!;
      return `${lead}${mark}${core}${[...mark].reverse().join("")}${trail}`;
    },
  });
  service = td;
  return td;
}

/** Is this clipboard HTML worth converting (it has structure or formatting), or just styled text? */
export function isRichHtml(html: string): boolean {
  return /<(ul|ol|li|h[1-6]|strong|b|em|i|a\s[^>]*href|table|blockquote|pre|img|s|del|strike|hr)\b/i.test(html) ||
    /font-weight:\s*(bold|[6-9]00)|font-style:\s*italic/i.test(html);
}

export function htmlToMarkdown(html: string): string {
  const md = turndown()
    .turndown(html)
    .replace(/ /g, " ")
    // Lists split into sibling <ul>s (Slack) come out as separate blocks: join them back.
    .replace(/^(\s*- .*)\n\n+(?=\s*- )/gm, "$1\n")
    .replace(/^(\s*\d+\. .*)\n\n+(?=\s*\d+\. )/gm, "$1\n")
    .replace(/^(\s*- \[[ xX]\]) +/gm, "$1 ");
  return md.replace(/^\n+|\s+$/g, "");
}

// ------------------------------------------------------------------ plain text -> markdown
const BULLET = /^([ \t]*)([•◦▪▫·‣⁃●○■□–])[ \t]+/;
const SYMBOL_LEVEL: Record<string, number> = { "◦": 1, "○": 1, "▪": 2, "▫": 2, "■": 2, "□": 2 };

/** Plain text with markdown kept as-is; unicode bullets ("•", "◦", "▪"…) become "- " list items. */
export function plainToMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/ /g, " ")
    .split("\n")
    .map((line) => {
      const m = BULLET.exec(line);
      if (!m) return line;
      const ws = m[1].replace(/\t/g, "    ");
      const indent = ws || "    ".repeat(SYMBOL_LEVEL[m[2]] ?? 0);
      return `${indent}- ${line.slice(m[0].length)}`;
    })
    .join("\n");
}

// ------------------------------------------------------------------ inserting
function inCode(view: EditorView, pos: number): boolean {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(pos, -1); n; n = n.parent) {
    if (/^(FencedCode|CodeBlock|InlineCode|CodeText)$/.test(n.name)) return true;
  }
  return false;
}

/** Insert markdown at the selection. On an empty list item ("- |") a pasted list doesn't repeat the
 *  marker, and later lines follow the item's indentation (and, for a pasted list, its "> " quote prefix). */
export function insertMarkdown(view: EditorView, md: string) {
  const { state } = view;
  const { from } = state.selection.main;
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(line.from, from);
  let text = md;
  const item = /^((?:[ \t]*>[ ]?)*)([ \t]*)(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?$/.exec(before);
  const list = !!item && LIST_LINE.test(text);
  if (list) text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
  // A list pasted on an empty quoted item stays in the quote; anything else keeps plain indentation.
  const indent = list ? item[1] + item[2] : /^\s*/.exec(before)![0];
  if (indent) text = text.replace(/\n(?=.)/g, `\n${indent}`);
  view.dispatch(state.replaceSelection(text), { scrollIntoView: true, userEvent: "input.paste" });
}

/** Mod-Shift-V: plain text (lists kept). */
export function pastePlain(view: EditorView): boolean {
  navigator.clipboard
    .readText()
    .then((t) => {
      if (!t) return;
      const pos = view.state.selection.main.from;
      insertMarkdown(view, inCode(view, pos) ? t : plainToMarkdown(t));
      view.focus();
    })
    .catch(() => undefined);
  return true;
}

export function smartPaste(): Extension {
  return [
    Prec.high(keymap.of([{ key: "Mod-Shift-v", run: pastePlain, preventDefault: true }])),
    EditorView.domEventHandlers({
      paste(e, view) {
        const data = e.clipboardData;
        if (!data || inCode(view, view.state.selection.main.from)) return false;
        const html = data.getData("text/html");
        // Code editors (VS Code…) put styled HTML on the clipboard: their plain text is what you want.
        const fromCodeEditor = data.types.includes("vscode-editor-data");
        if (html && !fromCodeEditor && isRichHtml(html)) {
          const md = htmlToMarkdown(html);
          if (md) {
            e.preventDefault();
            insertMarkdown(view, md);
            return true;
          }
        }
        if (data.files?.length) return false; // attachments: handled by the file view
        const text = data.getData("text/plain");
        const md = plainToMarkdown(text);
        if (!text || md === text) return false;
        e.preventDefault();
        insertMarkdown(view, md);
        return true;
      },
    }),
  ];
}
