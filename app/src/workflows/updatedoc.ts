// Update a doc (stored type doc.update): changes a vault note in place. The rules live in
// backend/brain2/workflows/updatedoc.py; this file reads the node data and mirrors the text changes for the preview.
//
// Node data: { vault_id, path, action, heading, content, create_if_missing, spacing, if_heading_missing }.
// - path: the vault-relative note, a template (picked with the vault file picker or typed).
// - action: append | prepend (below the frontmatter) | replace_all (frontmatter kept unless the content has one) |
//   replace_section (the text under a heading, up to the next heading of the same or a higher level) |
//   insert_after_heading (right below a heading).
// - heading: "## Log" matches a level-2 "Log", "Log" any level. Missing: added at the end, or the run stops.
// - spacing: "paragraph" (a blank line around the content) or "line" (a line break: add an item to a list).

export type UpdateAction = "append" | "prepend" | "replace_all" | "replace_section" | "insert_after_heading";
export type Spacing = "paragraph" | "line";
export type HeadingMissing = "add" | "fail";

export type UpdateDocData = {
  vault_id: string;
  path: string;
  action: UpdateAction;
  heading: string;
  content: string;
  create_if_missing: boolean;
  spacing: Spacing;
  if_heading_missing: HeadingMissing;
};

export const UPDATEDOC_DEFAULTS: Omit<UpdateDocData, "vault_id" | "path"> & { path: string } = {
  path: "",
  action: "append",
  heading: "",
  content: "{{input}}",
  create_if_missing: true,
  spacing: "paragraph",
  if_heading_missing: "add",
};

export const ACTIONS: { id: UpdateAction; label: string; icon: string; hint: string; heading?: true }[] = [
  { id: "append", label: "Append", icon: "vertical_align_bottom", hint: "Adds the content at the end of the note." },
  { id: "prepend", label: "Prepend", icon: "vertical_align_top", hint: "Adds the content at the top, below the frontmatter (the frontmatter stays first)." },
  { id: "replace_all", label: "Replace all", icon: "find_replace", hint: "Replaces the whole text. The frontmatter is kept unless the content starts with its own." },
  { id: "replace_section", label: "Replace section", icon: "segment", heading: true,
    hint: "Replaces the text under the heading, up to the next heading of the same or a higher level (sub-headings included). The heading stays." },
  { id: "insert_after_heading", label: "Insert below heading", icon: "low_priority", heading: true,
    hint: "Adds the content right below the heading, above what the section already has." },
];

export const isHeadingAction = (a: UpdateAction) => a === "replace_section" || a === "insert_after_heading";

const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const ACTION_IDS = new Set<string>(ACTIONS.map((a) => a.id));

/** The node data with every default filled in. */
export function updateDocOf(data: Record<string, unknown>): UpdateDocData {
  return {
    vault_id: str(data.vault_id),
    path: str(data.path),
    action: ACTION_IDS.has(data.action as string) ? (data.action as UpdateAction) : "append",
    heading: str(data.heading),
    content: str(data.content, UPDATEDOC_DEFAULTS.content),
    create_if_missing: data.create_if_missing !== false,
    spacing: data.spacing === "line" ? "line" : "paragraph",
    if_heading_missing: data.if_heading_missing === "fail" ? "fail" : "add",
  };
}

/** Why the node can't run as set (null when it's fine). */
export function updateDocError(d: UpdateDocData): string | null {
  if (!d.vault_id) return "Pick the note to update";
  if (!d.path.trim().replace(/^\/+|\/+$/g, "")) return "Pick the note to update";
  if (d.path.replace(/\\/g, "/").split("/").some((p) => p.trim() === "..")) return "The note path can't go above the vault (no “..”)";
  if (isHeadingAction(d.action) && !d.heading.trim()) return "Give the heading of the section";
  if (/[\r\n]/.test(d.heading)) return "The heading must be one line";
  return null;
}

/** A path that is a template (it changes from run to run, e.g. a daily note). */
export const isTemplatePath = (path: string) => /\{\{[^{}]+\}\}/.test(path);

/** "## Log" -> [2, "Log"]; "Log" -> [null, "Log"]. Mirrors parse_heading in the backend. */
export function parseHeading(spec: string): [number | null, string] {
  const s = spec.trim();
  const m = /^(#{1,6})[ \t]+(.*)$/.exec(s);
  if (m) return [m[1].length, m[2].replace(/[ \t]+#+[ \t]*$/, "").trim()];
  return [null, s];
}

/** How the heading reads in a sentence: “## Log” or “Log” (any level). */
export function headingLabel(spec: string): string {
  const [level, text] = parseHeading(spec);
  return level ? `${"#".repeat(level)} ${text}` : text;
}

/** The headings of a markdown text (outside code fences and the frontmatter), for the heading menu. */
export function headingsOf(text: string): { level: number; text: string }[] {
  let body = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const fm = /^---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(body);
  if (fm) body = body.slice(fm[0].length);
  const out: { level: number; text: string }[] = [];
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const h = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (h) out.push({ level: h[1].length, text: h[2].trim() });
  }
  return out;
}

/** Short description shown on the canvas node. */
export function updateDocSummary(data: Record<string, unknown>, vault: string | undefined): string {
  const d = updateDocOf(data);
  if (!vault || !d.path) return "Pick a note";
  const name = d.path.split("/").pop() || d.path;
  const h = d.heading.trim() ? `“${headingLabel(d.heading)}”` : "a heading";
  switch (d.action) {
    case "prepend":
      return `Prepend to ${name}`;
    case "replace_all":
      return `Replace all of ${name}`;
    case "replace_section":
      return `Replace ${h} in ${name}`;
    case "insert_after_heading":
      return `Insert below ${h} in ${name}`;
    default:
      return `Append to ${name}`;
  }
}

/** What a finished step did, for the Inspector's "Last run" line. */
export function updateDocStepLabel(step: Record<string, unknown>): string | null {
  if (typeof step.path !== "string" || !step.path) return null;
  const w = step.written;
  const verb = w === "created" ? "created" : w === "unchanged" ? "left unchanged" : "updated";
  return `${verb} ${step.path}`;
}
