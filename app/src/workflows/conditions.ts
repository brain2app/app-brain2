// IF operator (op.if): the condition model of the condition builder. The rules that decide a condition live in
// backend/brain2/workflows/conditions.py; this file reads and edits the node data, builds the "insert reference"
// list and converts legacy "Only if…" filter nodes.
//
// Node data: { match: "all" | "any", conditions: [{ left, op, right, case_sensitive }] }. left / right are
// templates: {{input}}, {{trigger}}, {{node."Name"}} / {{node.<id>}}, {{var.NAME}}, {{date}}…

export type CondOp =
  | "contains" | "not_contains" | "equals" | "not_equals" | "starts_with" | "ends_with" | "matches"
  | "is_empty" | "not_empty" | "gt" | "lt" | "gte" | "lte";

export interface Condition {
  left: string;
  op: CondOp;
  right: string;
  case_sensitive: boolean;
}

export type MatchMode = "all" | "any";

export interface OpInfo {
  op: CondOp;
  label: string;
  /** Takes a right side (is_empty / not_empty don't). */
  right: boolean;
  kind: "text" | "regex" | "empty" | "number";
}

/** Every operator, in the order the editor lists them. Mirrors OPS in conditions.py (a test checks it). */
export const OPS: OpInfo[] = [
  { op: "contains", label: "contains", right: true, kind: "text" },
  { op: "not_contains", label: "does not contain", right: true, kind: "text" },
  { op: "equals", label: "is equal to", right: true, kind: "text" },
  { op: "not_equals", label: "is not equal to", right: true, kind: "text" },
  { op: "starts_with", label: "starts with", right: true, kind: "text" },
  { op: "ends_with", label: "ends with", right: true, kind: "text" },
  { op: "matches", label: "matches the pattern", right: true, kind: "regex" },
  { op: "is_empty", label: "is empty", right: false, kind: "empty" },
  { op: "not_empty", label: "is not empty", right: false, kind: "empty" },
  { op: "gt", label: "is greater than", right: true, kind: "number" },
  { op: "lt", label: "is less than", right: true, kind: "number" },
  { op: "gte", label: "is at least", right: true, kind: "number" },
  { op: "lte", label: "is at most", right: true, kind: "number" },
];

const OP_INFO = Object.fromEntries(OPS.map((o) => [o.op, o])) as Record<CondOp, OpInfo>;
export const opInfo = (op: string): OpInfo => OP_INFO[op as CondOp] ?? OP_INFO.contains;

export const DEFAULT_LEFT = "{{input}}";
export const MAX_CONDITIONS = 20;

export const newCondition = (): Condition => ({ left: DEFAULT_LEFT, op: "contains", right: "", case_sensitive: false });

/** Data of a new IF node. */
export const IF_DEFAULTS = { match: "all" as MatchMode, conditions: [newCondition()] };

const str = (v: unknown, dflt = ""): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : dflt);

function readCondition(c: Record<string, unknown>): Condition {
  const op = OP_INFO[c.op as CondOp] ? (c.op as CondOp) : "contains";
  const left = str(c.left, DEFAULT_LEFT);
  return { left: left.trim() ? left : DEFAULT_LEFT, op, right: str(c.right), case_sensitive: !!c.case_sensitive };
}

/** The conditions of an IF node's data (a single condition stored at the top level reads as a list of one). */
export function conditionsOf(data: Record<string, unknown>): Condition[] {
  const raw = data.conditions;
  if (Array.isArray(raw)) return raw.filter((c) => c && typeof c === "object").map((c) => readCondition(c as Record<string, unknown>));
  if ("left" in data || "op" in data || "right" in data) return [readCondition(data)];
  return [];
}

export const matchOf = (data: Record<string, unknown>): MatchMode => (data.match === "any" ? "any" : "all");

/** Shortens a template for the canvas: {{input}} → input, {{node."Ask"}} → Ask, {{var.X}} → X. */
export function prettyTemplate(t: string): string {
  return t
    .replace(/\{\{\s*node\.(?:"([^"]+)"|([\w-]+))(?:\.(output|exit|name|case|path|code))?\s*\}\}/g, (_m, name, id, field) =>
      `${name ?? id}${field && field !== "output" ? `.${field}` : ""}`)
    .replace(/\{\{\s*var\.([\w-]+)\s*\}\}/g, "$1")
    .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, "$1");
}

/** One condition in words, for the canvas: input contains “x”. */
export function describeCondition(c: Condition): string {
  const info = opInfo(c.op);
  const left = prettyTemplate(c.left) || "input";
  return info.right ? `${left} ${info.label} “${prettyTemplate(c.right)}”` : `${left} ${info.label}`;
}

/** The IF node's one-line summary on the canvas. */
export function ifSummary(data: Record<string, unknown>): string {
  const cs = conditionsOf(data);
  if (!cs.length) return "Add a condition";
  if (cs.length === 1) return `If ${describeCondition(cs[0])}`;
  return `If ${matchOf(data) === "any" ? "any" : "all"} of ${cs.length} conditions`;
}

/** The IF data that behaves like a legacy "Only if…" filter (whose single exit becomes TRUE). Mirrors
 * conditions.from_filter in the backend. */
export function filterToIf(data: Record<string, unknown>): Record<string, unknown> {
  const { contains, negate, ...rest } = data;
  const needle = str(contains).trim();
  const op: CondOp = needle ? (negate ? "not_contains" : "contains") : negate ? "is_empty" : "not_empty";
  return { ...rest, match: "all", conditions: [{ left: DEFAULT_LEFT, op, right: needle, case_sensitive: false }] };
}

interface GraphNode {
  id: string;
  type?: string;
  data: { wtype?: string; config?: Record<string, unknown> } | Record<string, unknown>;
}
interface GraphEdge {
  source: string;
  target: string;
  sourceHandle?: string | null;
}

/** "Convert to IF": the filter node becomes an IF with the same behaviour; the edges that left the filter now
 * leave from TRUE (nothing leaves from FALSE, which ends the branch as the filter did). */
export function convertFilter<N extends { id: string; data: { wtype: string; config: Record<string, unknown> } }, E extends GraphEdge>(
  nodes: N[], edges: E[], id: string,
): { nodes: N[]; edges: E[] } {
  const node = nodes.find((n) => n.id === id);
  if (!node || node.data.wtype !== "filter") return { nodes, edges };
  return {
    nodes: nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, wtype: "op.if", config: filterToIf(n.data.config) } } : n)),
    edges: edges.map((e) => (e.source === id ? { ...e, sourceHandle: "true" } : e)),
  };
}

/** Nodes that can run before ``id`` (followed backwards along the edges), nearest first. */
export function upstreamOf<N extends GraphNode>(id: string, nodes: N[], edges: GraphEdge[]): N[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>([id]);
  const out: N[] = [];
  let frontier = [id];
  while (frontier.length) {
    const next: string[] = [];
    for (const t of frontier)
      for (const e of edges)
        if (e.target === t && !seen.has(e.source)) {
          seen.add(e.source);
          next.push(e.source);
          const n = byId.get(e.source);
          if (n) out.push(n);
        }
    frontier = next;
  }
  return out;
}

/** The template that reads a node's output: by name when it has a usable one, else by id. */
export function nodeRef(n: { id: string }, title: string | undefined): string {
  const t = (title ?? "").trim();
  return t && !t.includes('"') && !/[{}]/.test(t) ? `{{node."${t}"}}` : `{{node.${n.id}}}`;
}

/** Variable names a workflow mentions: {{var.X}} in any node setting, and the names SET VARIABLE nodes set. */
export function variablesIn(configs: Record<string, unknown>[]): string[] {
  const found = new Set<string>();
  const scan = (v: unknown) => {
    if (typeof v === "string") for (const m of v.matchAll(/\{\{\s*var\.([\w-]+)\s*\}\}/g)) found.add(m[1]);
    else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === "object") Object.values(v).forEach(scan);
  };
  for (const c of configs) {
    scan(c);
    for (const k of ["variable", "name", "var"]) {
      const v = c[k];
      if (typeof v === "string" && /^[\w-]+$/.test(v) && "value" in c) found.add(v);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Inserts ``text`` into ``value`` replacing [start, end); returns the new value and the caret after it. */
export function insertAt(value: string, text: string, start?: number | null, end?: number | null): { value: string; caret: number } {
  const s = Math.max(0, Math.min(value.length, start ?? value.length));
  const e = Math.max(s, Math.min(value.length, end ?? s));
  return { value: value.slice(0, s) + text + value.slice(e), caret: s + text.length };
}
