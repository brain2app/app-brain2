// AGGREGATE TEXT operator (op.aggregate): waits for every incoming branch and combines the messages into one
// text. The rules live in backend/brain2/workflows/aggregate.py; this file reads and edits the node data.
//
// Node data: { separator, include_headers, order: "connection" | "arrival", template }.

export type AggregateOrder = "connection" | "arrival";

export type AggregateData = {
  separator: string;
  include_headers: boolean;
  order: AggregateOrder;
  /** Optional final text: {{inputs}} = the combined parts, {{count}} = how many. Empty = {{inputs}}. */
  template: string;
};

export const DEFAULT_SEPARATOR = "\n\n---\n\n";
export const MAX_SEPARATOR = 200;

export const AGGREGATE_DEFAULTS: AggregateData = { separator: DEFAULT_SEPARATOR, include_headers: false, order: "connection", template: "" };

/** Separators offered in the inspector; anything else is "custom". */
export const SEPARATOR_PRESETS: { id: string; label: string; value: string }[] = [
  { id: "rule", label: "Horizontal rule (---)", value: DEFAULT_SEPARATOR },
  { id: "blank", label: "Blank line", value: "\n\n" },
  { id: "line", label: "New line", value: "\n" },
  { id: "space", label: "Space", value: " " },
  { id: "none", label: "Nothing", value: "" },
];

export const presetOf = (sep: string): string => SEPARATOR_PRESETS.find((p) => p.value === sep)?.id ?? "custom";

/** The node data with every default filled in (the backend stores the same). */
export function aggregateOf(data: Record<string, unknown>): AggregateData {
  const sep = data.separator;
  return {
    separator: typeof sep === "string" ? sep : DEFAULT_SEPARATOR,
    include_headers: data.include_headers === true,
    order: data.order === "arrival" ? "arrival" : "connection",
    template: typeof data.template === "string" ? data.template : "",
  };
}

/** A separator as typed in a one-line input: line breaks and tabs shown as \n and \t (and a backslash as \\). */
export const escapeSeparator = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t");

/** The reverse of escapeSeparator: \n, \t and \\ typed as text become the real characters. */
export const unescapeSeparator = (s: string): string =>
  s.replace(/\\(\\|n|t)/g, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : "\\"));

/** Short description shown on the canvas node. */
export function aggregateSummary(data: Record<string, unknown>): string {
  const a = aggregateOf(data);
  const preset = SEPARATOR_PRESETS.find((p) => p.value === a.separator);
  const sep = preset ? preset.label.replace(/ \(---\)$/, "").toLowerCase() : `“${escapeSeparator(a.separator)}”`;
  const parts = [`By ${a.order === "arrival" ? "arrival" : "connection"}`, `separated by ${sep}`];
  if (a.include_headers) parts.push("with headers");
  if (a.template.trim()) parts.push("template");
  return parts.join(" · ");
}
