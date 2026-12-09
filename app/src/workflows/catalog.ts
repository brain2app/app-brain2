// The node registry: every kind of workflow node, its category (WHEN / OPERATORS / DO), how it looks, its
// defaults, its palette slot and its one-line summary on the canvas. Mirrors NODE_TYPES in
// backend/brain2/workflows/service.py (a backend test checks both lists agree).
import type { NodeCategory, WfNode, WfNodeType } from "../lib/workflowTypes";
import { AGGREGATE_DEFAULTS, aggregateSummary } from "./aggregate";
import { alwaysSummary } from "./always";
import { ASKECHO_DEFAULTS, askEchoSummary } from "./askecho";
import { beepSummary } from "./beep";
import { CALENDAR_DEFAULTS, calendarSummary } from "./calevent";
import { CASE_DEFAULTS, caseSummary } from "./cases";
import { IF_DEFAULTS, ifSummary } from "./conditions";
import { scheduleSummary } from "./cron";
import { SETVAR_DEFAULTS, setVarSummary } from "./setvar";
import { fileSummary } from "./filewatch";
import { openSummary } from "./openfile";
import { repoSummary } from "./repowatch";
import { RUNTERM_DEFAULTS, runTermSummary } from "./runterm";
import { UPDATEDOC_DEFAULTS, updateDocSummary } from "./updatedoc";
import { WRITEDOC_DEFAULTS, writeDocSummary } from "./writedoc";

export interface NodeKind {
  type: WfNodeType;
  label: string;
  icon: string;
  group: NodeCategory;
  /** Small description, shown in the palette and the inspector. */
  hint: string;
  /** Position inside its palette section (see SPEC_ORDER). */
  order: number;
  /** Older node kinds that have no place in the palette any more: they still open, render and run. */
  legacy?: boolean;
  defaults: Record<string, unknown>;
}

/** A palette slot for a node that isn't available yet: shown disabled. */
export interface ComingSoon {
  key: string;
  label: string;
  icon: string;
  group: NodeCategory;
  hint: string;
  order: number;
}

export const CATEGORIES: { id: NodeCategory; label: string; nodeLabel: string }[] = [
  { id: "when", label: "When", nodeLabel: "When" },
  { id: "operator", label: "Operators", nodeLabel: "Operator" },
  { id: "do", label: "Do", nodeLabel: "Do" },
];

/** The palette order of each section, as the spec lists it. Each node takes its slot when it is implemented. */
export const SPEC_ORDER: Record<NodeCategory, string[]> = {
  when: ["Run manually", "On schedule", "Always on", "File changed", "Repo changed", "Calendar event", "Message"],
  operator: ["IF", "CASE", "AGGREGATE TEXT", "SET VARIABLE"],
  do: ["Write a doc", "Update a doc", "Ask an echo", "Run in terminal", "Beep a sound", "Open a file"],
};

/** Palette slot of a spec label: 10, 20, 30… so a later node can always be placed between two others. */
const slot = (group: NodeCategory, label: string) => (SPEC_ORDER[group].indexOf(label) + 1) * 10;

export const CATALOG: NodeKind[] = [
  // WHEN
  { type: "trigger.manual", label: "Run manually", icon: "play_circle", group: "when", order: slot("when", "Run manually"), hint: "Runs when you press Run", defaults: {} },
  { type: "trigger.schedule", label: "On schedule", icon: "schedule", group: "when", order: slot("when", "On schedule"), hint: "Runs on a schedule", defaults: { cron: "0 9 * * *", clock_id: "os" } },
  { type: "trigger.always", label: "Always on", icon: "all_inclusive", group: "when", order: slot("when", "Always on"), hint: "Keeps this workflow running", defaults: { pause_seconds: 60, clock_id: "os" } },
  { type: "trigger.file", label: "File changed", icon: "edit_document", group: "when", order: slot("when", "File changed"), hint: "Watch for a file change", defaults: { vault_id: "", path: "", watch_seconds: 60 } },
  { type: "trigger.repo", label: "Repo changed", icon: "account_tree", group: "when", order: slot("when", "Repo changed"), hint: "Watch a repo for new commits", defaults: { source: "local", repo_id: "", branch: "", watch_seconds: 60 } },
  { type: "trigger.calendar", label: "Calendar event", icon: "event", group: "when", order: slot("when", "Calendar event"), hint: "React to a calendar event", defaults: { ...CALENDAR_DEFAULTS } },
  { type: "trigger.vault", label: "Note changed", icon: "inventory_2", group: "when", order: 900, legacy: true, hint: "When notes change in a vault folder", defaults: { folder: "", pattern: "*.md" } },
  // OPERATORS
  { type: "op.if", label: "IF", icon: "call_split", group: "operator", order: slot("operator", "IF"), hint: "Test a condition", defaults: IF_DEFAULTS },
  { type: "op.case", label: "CASE", icon: "alt_route", group: "operator", order: slot("operator", "CASE"), hint: "Test multiple conditions", defaults: CASE_DEFAULTS },
  { type: "op.aggregate", label: "AGGREGATE TEXT", icon: "merge", group: "operator", order: slot("operator", "AGGREGATE TEXT"), hint: "Aggregate multiple messages", defaults: AGGREGATE_DEFAULTS },
  { type: "op.set_var", label: "SET VARIABLE", icon: "variables", group: "operator", order: slot("operator", "SET VARIABLE"), hint: "Set a sys variable", defaults: SETVAR_DEFAULTS },
  { type: "filter", label: "Only if…", icon: "filter_alt", group: "operator", order: 900, legacy: true, hint: "Continue only when the input contains some text", defaults: { contains: "", negate: false } },
  // DO
  { type: "vault.write", label: "Write a doc", icon: "edit_note", group: "do", order: slot("do", "Write a doc"), hint: "Write a new note in a vault", defaults: { ...WRITEDOC_DEFAULTS } },
  { type: "doc.update", label: "Update a doc", icon: "edit_square", group: "do", order: slot("do", "Update a doc"), hint: "Change a note: append, prepend, replace a section", defaults: { ...UPDATEDOC_DEFAULTS } },
  { type: "agent", label: "Ask an echo", icon: "graphic_eq", group: "do", order: slot("do", "Ask an echo"), hint: "An echo does a task with your prompt", defaults: { ...ASKECHO_DEFAULTS } },
  { type: "terminal.run", label: "Run in terminal", icon: "terminal", group: "do", order: slot("do", "Run in terminal"), hint: "Run a command in a vault, a repo or a folder", defaults: { ...RUNTERM_DEFAULTS } },
  { type: "do.beep", label: "Beep a sound", icon: "volume_up", group: "do", order: slot("do", "Beep a sound"), hint: "Play a sound, with an optional message", defaults: { sound: "chime", repeat: 1, message: "" } },
  { type: "do.open_file", label: "Open a file", icon: "file_open", group: "do", order: slot("do", "Open a file"), hint: "Open a note, a file or a link", defaults: { target: "vault_file", open_in: "brain2", vault_id: "", path: "" } },
  { type: "repo.command", label: "Run in terminal", icon: "terminal", group: "do", order: 900, legacy: true, hint: "Run a command in a repo's terminal", defaults: { command: "git status" } },
];

export const COMING_SOON: ComingSoon[] = [
  { key: "trigger.message", label: "Message", icon: "forum", group: "when", order: slot("when", "Message"), hint: "Coming soon" },
];

export const KIND = Object.fromEntries(CATALOG.map((k) => [k.type, k])) as Record<WfNodeType, NodeKind>;

/** The registry entry of a type; an unknown type (e.g. from a newer BRAIN2) gets a neutral stand-in. */
export function kindOf(t: WfNodeType | string): NodeKind {
  return KIND[t as WfNodeType] ?? { type: t as WfNodeType, label: t, icon: "help", group: t.startsWith("trigger.") ? "when" : "do", hint: "", order: 999, legacy: true, defaults: {} };
}

/** The exit every node has unless its type declares others. */
export const DEFAULT_EXIT = "out";

/** Node types with more than the default exit, top to bottom on the canvas. Mirrors NODE_EXITS in the backend. */
export const NODE_EXITS: Record<string, string[]> = {
  "op.if": ["true", "false"],
  "op.case": ["true", "false"],
};

/** The exits a node of this type connects from: one or more, each can connect to several nodes. */
export const exitsOf = (t: WfNodeType | string): string[] => NODE_EXITS[t] ?? [DEFAULT_EXIT];

/** Label shown next to an exit (and on its edges); the default exit has none. */
export const exitLabel = (exit: string | null | undefined): string | undefined =>
  !exit || exit === DEFAULT_EXIT ? undefined : exit.toUpperCase();

export const categoryOf = (t: WfNodeType | string): NodeCategory => kindOf(t).group;
/** WHEN nodes start a run: nothing may connect into them. */
export const isWhen = (t: WfNodeType | string) => categoryOf(t) === "when";

export type PaletteItem = { kind: NodeKind; soon?: undefined } | { kind?: undefined; soon: ComingSoon };

/** The palette: WHEN, OPERATORS, DO, each in its fixed order; legacy kinds are left out. */
export function paletteSections(): { id: NodeCategory; label: string; items: PaletteItem[] }[] {
  return CATEGORIES.map((c) => {
    const items: (PaletteItem & { order: number })[] = [
      ...CATALOG.filter((k) => k.group === c.id && !k.legacy).map((kind) => ({ kind, order: kind.order })),
      ...COMING_SOON.filter((s) => s.group === c.id).map((soon) => ({ soon, order: soon.order })),
    ];
    items.sort((a, b) => a.order - b.order);
    return { id: c.id, label: c.label, items: items.map(({ order: _o, ...it }) => it as PaletteItem) };
  });
}

/** The name shown on the canvas: the node name the user gave, else the kind's label. */
export function nodeTitle(n: { type: WfNodeType | string; data?: Record<string, unknown> }): string {
  const t = n.data?.title;
  return (typeof t === "string" && t.trim()) || kindOf(n.type).label;
}

export interface Names {
  vault: (id?: string) => string | undefined;
  repo: (id?: string) => string | undefined;
  echo: (id?: string) => string | undefined;
  calendar: (id?: string) => string | undefined;
  /** A user clock's name (undefined for the OS clock or an unknown id). */
  clock?: (id?: string) => string | undefined;
}

/** Short description shown on the node. */
export function summary(n: WfNode, names: Names): string {
  const d = n.data as Record<string, string | number | boolean | { kind?: string; id?: string } | undefined>;
  switch (n.type) {
    case "trigger.manual":
      return "Press Run to start";
    case "trigger.schedule": {
      const cid = (d.clock_id ?? d.clock) as string | undefined;
      const clock = cid && cid !== "os" ? names.clock?.(cid) : undefined;
      return `${scheduleSummary(n.data as Record<string, unknown>)}${clock ? ` · ${clock}` : ""}`;
    }
    case "trigger.always": {
      const cid = d.clock_id as string | undefined;
      return alwaysSummary(n.data as Record<string, unknown>, cid && cid !== "os" ? names.clock?.(cid) : undefined);
    }
    case "trigger.file":
      return fileSummary(n.data as Record<string, unknown>, d.vault_id ? names.vault(d.vault_id as string) : undefined);
    case "trigger.vault":
      return names.vault(d.vault_id as string) ? `${names.vault(d.vault_id as string)}${d.folder ? ` / ${d.folder}` : ""} · ${d.pattern || "*.md"}` : "Pick a vault";
    case "trigger.repo":
      return repoSummary(n.data as Record<string, unknown>, d.repo_id ? names.repo(d.repo_id as string) : undefined);
    case "trigger.calendar":
      return calendarSummary(n.data as Record<string, unknown>, d.calendar_id ? names.calendar(d.calendar_id as string) : undefined);
    case "agent": {
      const f = d.folder as { kind?: string; id?: string } | undefined;
      const where = f?.id ? (f.kind === "vault" ? names.vault(f.id) : names.repo(f.id)) : null;
      return askEchoSummary(n.data as Record<string, unknown>, names.echo(d.echo_id as string), where);
    }
    case "vault.write":
      return writeDocSummary(n.data as Record<string, unknown>, d.vault_id ? names.vault(d.vault_id as string) : undefined);
    case "doc.update":
      return updateDocSummary(n.data as Record<string, unknown>, d.vault_id ? names.vault(d.vault_id as string) : undefined);
    case "terminal.run":
    case "repo.command": {
      const f = (d.folder ?? (n.type === "repo.command" && d.repo_id ? { kind: "repo", id: d.repo_id } : undefined)) as { kind?: string; id?: string } | undefined;
      const where = f?.id ? (f.kind === "vault" ? names.vault(f.id) : f.kind === "repo" ? names.repo(f.id) : undefined) : null;
      return runTermSummary(n.data as Record<string, unknown>, n.type, where);
    }
    case "op.if":
      return ifSummary(n.data as Record<string, unknown>);
    case "op.case":
      return caseSummary(n.data as Record<string, unknown>);
    case "op.aggregate":
      return aggregateSummary(n.data as Record<string, unknown>);
    case "op.set_var":
      return setVarSummary(n.data as Record<string, unknown>);
    case "do.beep":
      return beepSummary(n.data as Record<string, unknown>);
    case "do.open_file":
      return openSummary(n.data as Record<string, unknown>, names.vault);
    case "filter":
      return d.contains ? `${d.negate ? "Unless" : "If"} input contains “${d.contains}”` : "If the input isn't empty";
    default:
      return "";
  }
}
