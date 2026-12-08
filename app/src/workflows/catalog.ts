// Every kind of workflow node: how it looks, its defaults and its one-line summary on the canvas.
import type { WfNode, WfNodeType } from "../lib/workflowTypes";

export interface NodeKind {
  type: WfNodeType;
  label: string;
  icon: string;
  group: "trigger" | "step";
  hint: string;
  defaults: Record<string, unknown>;
}

export const CATALOG: NodeKind[] = [
  { type: "trigger.manual", label: "Run manually", icon: "play_circle", group: "trigger", hint: "When you press Run", defaults: {} },
  { type: "trigger.schedule", label: "On a schedule", icon: "schedule", group: "trigger", hint: "Every N minutes, daily or on weekdays", defaults: { every: "daily", time: "09:00", minutes: 60 } },
  { type: "trigger.vault", label: "Note changed", icon: "inventory_2", group: "trigger", hint: "When notes change in a vault folder", defaults: { folder: "", pattern: "*.md" } },
  { type: "trigger.repo", label: "Repo changed", icon: "account_tree", group: "trigger", hint: "On checkout, commit or pull", defaults: {} },
  { type: "trigger.calendar", label: "Calendar event", icon: "event", group: "trigger", hint: "Minutes before an event starts", defaults: { minutes_before: 10 } },
  { type: "agent", label: "Echo (agent)", icon: "graphic_eq", group: "step", hint: "An agent does a task with a custom prompt", defaults: { prompt: "{{input}}" } },
  { type: "vault.write", label: "Write to a note", icon: "edit_note", group: "step", hint: "Append to or replace a note in a vault", defaults: { path: "Workflow output {{date}}.md", mode: "append", content: "{{input}}" } },
  { type: "repo.command", label: "Run in a repo", icon: "terminal", group: "step", hint: "A command in the repo's terminal", defaults: { command: "git status" } },
  { type: "filter", label: "Only if…", icon: "filter_alt", group: "step", hint: "Continue only when the input contains a text", defaults: { contains: "", negate: false } },
];

export const KIND = Object.fromEntries(CATALOG.map((k) => [k.type, k])) as Record<WfNodeType, NodeKind>;
export const isTrigger = (t: WfNodeType) => t.startsWith("trigger.");

export interface Names {
  vault: (id?: string) => string | undefined;
  repo: (id?: string) => string | undefined;
  echo: (id?: string) => string | undefined;
  calendar: (id?: string) => string | undefined;
}

/** Short description shown on the node. */
export function summary(n: WfNode, names: Names): string {
  const d = n.data as Record<string, string | number | boolean | { kind?: string; id?: string } | undefined>;
  switch (n.type) {
    case "trigger.manual":
      return "Press Run to start";
    case "trigger.schedule":
      return d.every === "minutes" ? `Every ${d.minutes || 60} minutes` : `${d.every === "weekdays" ? "Weekdays" : "Every day"} at ${d.time || "09:00"}`;
    case "trigger.vault":
      return names.vault(d.vault_id as string) ? `${names.vault(d.vault_id as string)}${d.folder ? ` / ${d.folder}` : ""} · ${d.pattern || "*.md"}` : "Pick a vault";
    case "trigger.repo":
      return names.repo(d.repo_id as string) ?? "Pick a repo";
    case "trigger.calendar":
      return `${d.minutes_before ?? 10} min before · ${names.calendar(d.calendar_id as string) ?? "any calendar"}`;
    case "agent": {
      const echo = names.echo(d.echo_id as string);
      const f = d.folder as { kind?: string; id?: string } | undefined;
      const where = f?.id ? (f.kind === "vault" ? names.vault(f.id) : names.repo(f.id)) : null;
      return echo ? `${echo}${where ? ` · in ${where}` : ""}` : "Pick an echo";
    }
    case "vault.write":
      return names.vault(d.vault_id as string) ? `${d.mode === "overwrite" ? "Replace" : "Append to"} ${d.path || "a note"}` : "Pick a vault";
    case "repo.command":
      return names.repo(d.repo_id as string) ? `${names.repo(d.repo_id as string)}: ${d.command || ""}` : "Pick a repo";
    case "filter":
      return d.contains ? `${d.negate ? "Unless" : "If"} input contains “${d.contains}”` : "If the input isn't empty";
  }
}
