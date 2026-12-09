// SET VARIABLE operator (op.set_var): sets {{var.NAME}} for the rest of the run and exports $NAME to every later
// terminal step; with the global scope (default) also to later runs and to BRAIN2 terminals opened afterwards.
// The rules live in backend/brain2/workflows/setvar.py; this file reads and edits the node data.
//
// Node data: { name, value (a template), scope: "global" | "run" }.

export type VarScope = "global" | "run";

export type SetVarData = {
  /** Environment-variable-safe: [A-Z_][A-Z0-9_]*. Empty while the node is being set up. */
  name: string;
  value: string;
  scope: VarScope;
};

export const MAX_NAME = 64;
export const SETVAR_DEFAULTS: SetVarData = { name: "", value: "{{input}}", scope: "global" };

/** Names the shell and BRAIN2 depend on (mirrors PROTECTED in the backend). */
export const PROTECTED_NAMES = new Set([
  "PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TERM", "TERM_PROGRAM", "COLORTERM", "IFS",
  "PS1", "PS2", "PS4", "LANG", "TMPDIR", "SHLVL", "_",
]);

/** The node data with every default filled in (the backend stores the same). */
export function setVarOf(data: Record<string, unknown>): SetVarData {
  return {
    name: typeof data.name === "string" ? data.name : "",
    value: typeof data.value === "string" ? data.value : SETVAR_DEFAULTS.value,
    scope: data.scope === "run" ? "run" : "global",
  };
}

/** A name as the user types it, made valid while typing: capitals, spaces / dashes / dots become _, other
 * characters are dropped. A leading digit is kept (nameError explains it) so typing never jumps. */
export function sanitizeName(typed: string): string {
  return typed
    .toUpperCase()
    .replace(/[\s.-]/g, "_")
    .replace(/[^A-Z0-9_]/g, "")
    .slice(0, MAX_NAME);
}

/** Why a name can't be used (null when it's fine). Mirrors check_name in the backend. */
export function nameError(name: string): string | null {
  if (!name) return "Give the variable a name";
  if (name.length > MAX_NAME) return `At most ${MAX_NAME} characters`;
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return "Start with a letter or _, then use capital letters, digits and _";
  if (PROTECTED_NAMES.has(name) || name.startsWith("BRAIN2_")) return `${name} is used by the system: pick another name`;
  return null;
}

/** Short description shown on the canvas node. */
export function setVarSummary(data: Record<string, unknown>): string {
  const v = setVarOf(data);
  if (!v.name) return "Pick a variable name";
  const value = v.value.replace(/\s+/g, " ").trim();
  const shown = value.length > 40 ? `${value.slice(0, 40)}…` : value || "(empty)";
  return `${v.name} = ${shown}${v.scope === "run" ? " · this run" : ""}`;
}

/** What a finished SET VARIABLE step did, for the Inspector's "Last run" line ("set FOO for every terminal"). */
export function setVarStepLabel(step: Record<string, unknown>): string | null {
  if (typeof step.variable !== "string" || !step.variable) return null;
  return `set ${step.variable} ${step.scope === "run" ? "for this run" : "for every terminal"}`;
}
