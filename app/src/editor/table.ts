// Markdown (GFM) table model: parse a table block into cells and serialize it back,
// so the live-preview table widget can be edited cell by cell.

export type Align = "left" | "center" | "right" | null;

export interface TableModel {
  indent: string;
  header: string[];
  align: Align[];
  rows: string[][];
}

/** Splits one table row into trimmed cells, honouring escaped pipes (`\|`) and inline code. */
export function parseRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let code = 0; // length of the open backtick run, 0 = outside code
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      cur += s.slice(i, i + n);
      i += n - 1;
      code = code === 0 ? n : code === n ? 0 : code;
    } else if (c === "|" && code === 0) {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function parseAlign(cell: string): Align {
  const c = cell.trim();
  const l = c.startsWith(":");
  const r = c.endsWith(":");
  return l && r ? "center" : r ? "right" : l ? "left" : null;
}

export function parseTable(src: string): TableModel {
  const lines = src.split("\n").filter((l) => l.trim());
  const indent = /^\s*/.exec(lines[0] ?? "")![0];
  const header = parseRow(lines[0] ?? "");
  const align = parseRow(lines[1] ?? "").map(parseAlign);
  const rows = lines.slice(2).map(parseRow);
  const cols = Math.max(header.length, ...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(Math.max(0, cols - r.length)).fill("")];
  return {
    indent,
    header: pad(header),
    align: [...align, ...Array(Math.max(0, cols - align.length)).fill(null)].slice(0, cols),
    rows: rows.map(pad),
  };
}

/** Escapes characters that would break the table structure. Line breaks inside a cell become `<br>`
 *  (markdown tables can't hold real newlines; Obsidian and GitHub both render `<br>`). */
export function cleanCell(text: string): string {
  return text.replace(/\r?\n/g, "<br>").replace(/(^|[^\\])\|/g, "$1\\|").replace(/(^|[^\\])\|/g, "$1\\|");
}

/** Cell markdown as shown while editing: `<br>` shown as a real line break. */
export function editableCell(text: string): string {
  return text.replace(/<br\s*\/?>/gi, "\n");
}

export function setAlign(m: TableModel, col: number, align: Align): TableModel {
  return { ...m, align: m.align.map((a, i) => (i === col ? align : a)) };
}

export function moveRow(m: TableModel, from: number, to: number): TableModel {
  if (to < 0 || to >= m.rows.length) return m;
  const rows = [...m.rows];
  const [r] = rows.splice(from, 1);
  rows.splice(to, 0, r);
  return { ...m, rows };
}

export function moveColumn(m: TableModel, from: number, to: number): TableModel {
  if (to < 0 || to >= m.header.length) return m;
  const mv = <T,>(arr: T[]) => {
    const a = [...arr];
    const [x] = a.splice(from, 1);
    a.splice(to, 0, x);
    return a;
  };
  return { ...m, header: mv(m.header), align: mv(m.align), rows: m.rows.map(mv) };
}

export function serializeTable(m: TableModel): string {
  const cols = m.header.length;
  const width = Array.from({ length: cols }, (_, c) =>
    Math.max(3, m.header[c].length, ...m.rows.map((r) => (r[c] ?? "").length)),
  );
  const line = (cells: string[]) =>
    `${m.indent}| ${cells.map((cell, c) => {
      const pad = width[c] - cell.length;
      if (m.align[c] === "right") return " ".repeat(pad) + cell;
      if (m.align[c] === "center") return " ".repeat(Math.floor(pad / 2)) + cell + " ".repeat(Math.ceil(pad / 2));
      return cell + " ".repeat(pad);
    }).join(" | ")} |`;
  const delim = `${m.indent}| ${m.align
    .map((a, c) => {
      const w = width[c];
      if (a === "center") return `:${"-".repeat(w - 2)}:`;
      if (a === "right") return `${"-".repeat(w - 1)}:`;
      if (a === "left") return `:${"-".repeat(w - 1)}`;
      return "-".repeat(w);
    })
    .join(" | ")} |`;
  return [line(m.header), delim, ...m.rows.map((r) => line(r))].join("\n");
}

export function addRow(m: TableModel, at = m.rows.length): TableModel {
  const rows = [...m.rows];
  rows.splice(at, 0, Array(m.header.length).fill(""));
  return { ...m, rows };
}

export function addColumn(m: TableModel, at = m.header.length): TableModel {
  const ins = <T,>(arr: T[], v: T) => [...arr.slice(0, at), v, ...arr.slice(at)];
  return {
    ...m,
    header: ins(m.header, ""),
    align: ins<Align>(m.align, null),
    rows: m.rows.map((r) => ins(r, "")),
  };
}

export function deleteRow(m: TableModel, at: number): TableModel {
  return { ...m, rows: m.rows.filter((_, i) => i !== at) };
}

export function deleteColumn(m: TableModel, at: number): TableModel {
  if (m.header.length <= 1) return m;
  const del = <T,>(arr: T[]) => arr.filter((_, i) => i !== at);
  return { ...m, header: del(m.header), align: del(m.align), rows: m.rows.map(del) };
}

// ------------------------------------------------------------------ cell ranges, copy & paste
// Cells are addressed as { r, c } with r = -1 for the header row (same as the table widget).

export interface CellPos {
  r: number;
  c: number;
}

/** Normalised rectangle of cells (inclusive), r0 may be -1 (header). */
export interface CellRange {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export function cellRange(a: CellPos, b: CellPos): CellRange {
  return { r0: Math.min(a.r, b.r), c0: Math.min(a.c, b.c), r1: Math.max(a.r, b.r), c1: Math.max(a.c, b.c) };
}

export function inRange(rg: CellRange, r: number, c: number): boolean {
  return r >= rg.r0 && r <= rg.r1 && c >= rg.c0 && c <= rg.c1;
}

/** Keeps a range inside the table (after rows/columns were removed, e.g. by undo). */
export function clampRange(m: TableModel, rg: CellRange): CellRange {
  const maxR = m.rows.length - 1;
  const maxC = m.header.length - 1;
  const cl = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  return { r0: cl(rg.r0, -1, maxR), c0: cl(rg.c0, 0, maxC), r1: cl(rg.r1, -1, maxR), c1: cl(rg.c1, 0, maxC) };
}

function getCell(m: TableModel, r: number, c: number): string {
  return (r < 0 ? m.header[c] : m.rows[r]?.[c]) ?? "";
}

/** Cell markdown in the range, row by row. */
export function sliceRange(m: TableModel, rg: CellRange): string[][] {
  const out: string[][] = [];
  for (let r = rg.r0; r <= rg.r1; r++) {
    const row: string[] = [];
    for (let c = rg.c0; c <= rg.c1; c++) row.push(getCell(m, r, c));
    out.push(row);
  }
  return out;
}

function mapCells(m: TableModel, fn: (r: number, c: number, v: string) => string): TableModel {
  return {
    ...m,
    header: m.header.map((v, c) => fn(-1, c, v)),
    rows: m.rows.map((row, r) => row.map((v, c) => fn(r, c, v))),
  };
}

/** Empties every cell in the range. */
export function clearRange(m: TableModel, rg: CellRange): TableModel {
  return mapCells(m, (r, c, v) => (inRange(rg, r, c) ? "" : v));
}

/** Writes a grid of plain cell texts starting at `at`, growing the table with rows/columns as
 *  needed. A single value pasted over a larger `fill` range fills the whole range (spreadsheet
 *  style). Values are escaped with cleanCell. Returns the new model and the range written. */
export function pasteGrid(
  m: TableModel,
  at: CellPos,
  grid: string[][],
  fill?: CellRange,
): { model: TableModel; range: CellRange } {
  if (!grid.length || !grid[0]?.length) return { model: m, range: cellRange(at, at) };
  let h = grid.length;
  let w = Math.max(...grid.map((r) => r.length));
  const single = h === 1 && w === 1;
  if (single && fill) {
    at = { r: fill.r0, c: fill.c0 };
    h = fill.r1 - fill.r0 + 1;
    w = fill.c1 - fill.c0 + 1;
  }
  const value = (dr: number, dc: number) => cleanCell(single ? grid[0][0] : grid[dr]?.[dc] ?? "");
  let next = m;
  while (next.header.length < at.c + w) next = addColumn(next);
  while (next.rows.length - 1 < at.r + h - 1) next = addRow(next);
  const range: CellRange = { r0: at.r, c0: at.c, r1: at.r + h - 1, c1: at.c + w - 1 };
  next = mapCells(next, (r, c, v) => (inRange(range, r, c) ? value(r - at.r, c - at.c) : v));
  return { model: next, range };
}

// ---- clipboard formats

/** Cell markdown -> plain text for other apps: escaped pipes unescaped, `<br>` as line breaks. */
export function cellToPlain(cell: string): string {
  return editableCell(cell).replace(/\\\|/g, "|");
}

/** Tab-separated values (Excel / Google Sheets style quoting for tabs, newlines and quotes). */
export function gridToTsv(grid: string[][]): string {
  const q = (v: string) => (/[\t\n"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return grid.map((row) => row.map((v) => q(cellToPlain(v))).join("\t")).join("\n");
}

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A plain HTML <table> (what spreadsheets and rich editors understand). */
export function gridToHtml(grid: string[][]): string {
  const rows = grid
    .map((row) => `<tr>${row.map((v) => `<td>${escHtml(cellToPlain(v)).replace(/\n/g, "<br>")}</td>`).join("")}</tr>`)
    .join("");
  return `<table><tbody>${rows}</tbody></table>`;
}

/** Parses TSV (with quoted fields) into rows of cells. A trailing newline is ignored. */
export function parseTsv(text: string): string[][] {
  const s = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let i = 0;
  let quoted = false;
  let fieldStart = true;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') (cur += '"'), (i += 2);
      else if (ch === '"') (quoted = false), i++;
      else (cur += ch), i++;
      continue;
    }
    if (ch === '"' && fieldStart && /"(\t|\n|$)/.test(closingQuote(s, i))) {
      quoted = true;
      fieldStart = false;
      i++;
      continue;
    }
    fieldStart = false;
    if (ch === "\t") row.push(cur), (cur = ""), (fieldStart = true);
    else if (ch === "\n") row.push(cur), rows.push(row), (row = []), (cur = ""), (fieldStart = true);
    else cur += ch;
    i++;
  }
  row.push(cur);
  rows.push(row);
  return rows;
}

/** Text right after the quoted field starting at `i` (used to tell a real quoted field from a stray quote). */
function closingQuote(s: string, i: number): string {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] !== '"') continue;
    if (s[j + 1] === '"') {
      j++;
      continue;
    }
    return s.slice(j, j + 2);
  }
  return "";
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/** Cells of the first HTML <table> (spreadsheets, web pages), or null when there is none. */
export function parseHtmlTable(html: string): string[][] | null {
  const t = /<table[\s>][\s\S]*?<\/table>/i.exec(html);
  if (!t) return null;
  const rows: string[][] = [];
  for (const tr of t[0].matchAll(/<tr[\s>]([\s\S]*?)<\/tr>/gi)) {
    const row: string[] = [];
    for (const td of tr[1].matchAll(/<t([dh])(\s[^>]*)?>([\s\S]*?)<\/t\1>/gi)) {
      const text = decodeEntities(
        td[3]
          .replace(/<br\s*\/?>/gi, "\u0000")
          .replace(/<\/(p|div)>\s*(?=\S)/gi, "\u0000")
          .replace(/<[^>]*>/g, "")
          .replace(/\s+/g, " "),
      )
        .replace(/\u00a0/g, " ")
        .split("\u0000")
        .map((l) => l.trim())
        .join("\n")
        .trim();
      row.push(text);
      const span = Number(/colspan\s*=\s*"?(\d+)/i.exec(td[2] ?? "")?.[1] ?? 1);
      for (let k = 1; k < Math.min(span, 50); k++) row.push("");
    }
    if (row.length) rows.push(row);
  }
  return rows.length ? rows : null;
}

/** Is `text` a markdown table (header row + delimiter row)? Returns its cells (header first). */
export function parseMarkdownGrid(text: string): string[][] | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim());
  if (lines.length < 2 || !lines.every((l) => l.includes("|"))) return null;
  if (!/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[1])) return null;
  const m = parseTable(lines.join("\n"));
  return [m.header, ...m.rows];
}

export const CELLS_MIME = "application/x-brain2-cells";

export interface ClipboardGridInput {
  /** Our own copy (JSON array of rows of cell markdown). */
  cells?: string;
  text?: string;
  html?: string;
}

/** The grid to paste into a table, or null when the clipboard isn't tabular (then a normal
 *  in-cell paste happens). With `loose` (several cells are selected) any plain text counts as a
 *  grid: one value per line, tab-separated. Cells from markdown sources are kept as markdown;
 *  others are plain text (escaped when written by pasteGrid). */
export function parseClipboardGrid(data: ClipboardGridInput, loose = false): string[][] | null {
  if (data.cells) {
    try {
      const g = JSON.parse(data.cells) as unknown;
      if (Array.isArray(g) && g.length && g.every((r) => Array.isArray(r) && r.every((v) => typeof v === "string"))) {
        return g as string[][];
      }
    } catch {
      /* not ours */
    }
  }
  const text = data.text ?? "";
  const md = text ? parseMarkdownGrid(text) : null;
  if (md) return md;
  if (text.includes("\t")) return parseTsv(text);
  const html = data.html ? parseHtmlTable(data.html) : null;
  if (html && (html.length > 1 || html[0].length > 1 || loose)) return html;
  if (loose && text) return parseTsv(text);
  return null;
}
