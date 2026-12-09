// Run in terminal (stored type terminal.run; older nodes repo.command): a command typed into a visible BRAIN2 terminal.
// The rules live in backend/brain2/workflows/runterm.py; this file reads and edits the node data.
//
// Node data: { command, folder: { kind: "vault" | "repo", id } | { kind: "path", path } | null,
//              terminal: "shared" | "new" | "repo", timeout_min, fail_on_nonzero }.
// Older repo.command nodes store only { repo_id, command }: they open with their repo as the folder and the repo's
// terminal, run exactly as before, and are only saved in the new shape once the user edits them.

export type TermMode = "shared" | "new" | "repo";
export type TermFolder = { kind: "vault" | "repo"; id: string } | { kind: "path"; path: string };

export type RunTermData = {
  command: string;
  folder: TermFolder | null;
  terminal: TermMode;
  timeout_min: number;
  fail_on_nonzero: boolean;
};

export const DEFAULT_TIMEOUT_MIN = 10;
export const MAX_TIMEOUT_MIN = 24 * 60;
export const TIMEOUT_PRESETS = [1, 5, 10, 30, 60, 120];

export const RUNTERM_DEFAULTS: Omit<RunTermData, "folder"> & { folder: null } = {
  command: "",
  folder: null,
  terminal: "shared",
  timeout_min: DEFAULT_TIMEOUT_MIN,
  fail_on_nonzero: true,
};

export const TERMINAL_OPTIONS: { id: TermMode; label: string; icon: string; hint: string }[] = [
  { id: "shared", label: "Workflow tab", icon: "terminal", hint: "Runs in this workflow's own terminal tab, one command after the other." },
  { id: "new", label: "New tab", icon: "add_box", hint: "Each run opens a new terminal tab for this step." },
  { id: "repo", label: "Repo tab", icon: "account_tree", hint: "Runs in the repo's own terminal tab, where its sync, pull and push run." },
];

const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

/** True for an older repo.command node that hasn't been edited in the new inspector (it runs as before). */
export const isLegacyRunTerm = (type: string, data: Record<string, unknown>) => type === "repo.command" && !("folder" in data);

/** The timeout in minutes, or null when the value isn't a valid one (1 to 1440). Mirrors timeout_of in the backend. */
export function parseTimeout(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return DEFAULT_TIMEOUT_MIN;
  if (typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < 1 || n > MAX_TIMEOUT_MIN) return null;
  return Math.round(n);
}

function folderOf(f: unknown): TermFolder | null {
  if (!f || typeof f !== "object") return null;
  const o = f as { kind?: unknown; id?: unknown; path?: unknown };
  if (o.kind === "path") return typeof o.path === "string" && o.path.trim() ? { kind: "path", path: o.path } : null;
  if ((o.kind === "vault" || o.kind === "repo") && typeof o.id === "string" && o.id) return { kind: o.kind, id: o.id };
  return null;
}

/** The node data with every default filled in (older repo.command nodes read the way they run). */
export function runTermOf(data: Record<string, unknown>, type = "terminal.run"): RunTermData {
  if (isLegacyRunTerm(type, data)) {
    const repo = str(data.repo_id);
    return { command: str(data.command), folder: repo ? { kind: "repo", id: repo } : null, terminal: repo ? "repo" : "shared",
      timeout_min: DEFAULT_TIMEOUT_MIN, fail_on_nonzero: true };
  }
  const folder = folderOf(data.folder);
  const t = data.terminal;
  let terminal: TermMode = t === "new" || t === "repo" ? t : "shared";
  if (terminal === "repo" && folder?.kind !== "repo") terminal = "shared";
  return {
    command: str(data.command),
    folder,
    terminal,
    timeout_min: parseTimeout(data.timeout_min) ?? DEFAULT_TIMEOUT_MIN,
    fail_on_nonzero: data.fail_on_nonzero !== false,
  };
}

/** The patch saved when the user changes the node: the whole new shape (repo.command keeps repo_id in step). */
export function runTermPatch(v: RunTermData, type = "terminal.run"): Record<string, unknown> {
  const terminal = v.terminal === "repo" && v.folder?.kind !== "repo" ? "shared" : v.terminal;
  const patch: Record<string, unknown> = { command: v.command, folder: v.folder, terminal, timeout_min: v.timeout_min, fail_on_nonzero: v.fail_on_nonzero };
  if (type === "repo.command" && v.folder?.kind === "repo") patch.repo_id = v.folder.id;
  return patch;
}

/** "45 min", "1 h", "1 h 30 min". */
export function timeoutLabel(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Last part of a path ("~/code/site" -> "site"). */
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** What is wrong with the node, or null. `exists` tells whether the picked vault / repo is still there. */
export function runTermError(v: RunTermData, exists: boolean): string | null {
  if (!v.command.trim()) return "Type the command to run";
  if (v.folder && v.folder.kind !== "path" && !exists) return `The ${v.folder.kind} picked as the folder doesn't exist any more`;
  if (v.folder?.kind === "path" && !/^(~|\/|[A-Za-z]:[\\/]|\\\\|\{\{)/.test(v.folder.path.trim())) return "Type a full folder path (start it with / or ~)";
  return null;
}

/** Short description on the canvas: `command` · folder · new terminal / max timeout / exit codes allowed. */
export function runTermSummary(data: Record<string, unknown>, type: string, where?: string | null): string {
  const v = runTermOf(data, type);
  if (!v.command.trim()) return "Type a command";
  const first = v.command.trim().split("\n")[0];
  const parts = [first.length > 48 ? `${first.slice(0, 47)}…` : first];
  if (v.folder) parts.push(`in ${v.folder.kind === "path" ? baseName(v.folder.path) : where ?? `missing ${v.folder.kind}`}`);
  if (v.terminal === "new") parts.push("new terminal");
  if (v.timeout_min !== DEFAULT_TIMEOUT_MIN && !isLegacyRunTerm(type, data)) parts.push(`max ${timeoutLabel(v.timeout_min)}`);
  if (!v.fail_on_nonzero) parts.push("any exit code");
  return parts.join(" · ");
}

/** The label of a finished step ("exit code 0"). */
export function runTermStepLabel(step: Record<string, unknown>): string | null {
  return typeof step.code === "string" && step.code !== "" ? `exit code ${step.code}` : null;
}
