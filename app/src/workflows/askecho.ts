// Ask an echo (stored type agent): sends a prompt to an API or terminal echo and passes its answer on.
// The rules live in backend/brain2/workflows/askecho.py; this file reads and edits the node data.
//
// Node data: { echo_id, prompt, folder: { kind: "vault" | "repo", id } | null, timeout_min, output: "full" | "last" }.
// Nodes from before wave 4 store only echo_id, prompt and folder: they run with a 60 minute timeout and the full
// output, exactly as before, and are only saved in the new shape once the user edits them.

export type AskOutput = "full" | "last";
export type AskFolder = { kind: "vault" | "repo"; id: string };

export type AskEchoData = {
  echo_id: string;
  prompt: string;
  folder: AskFolder | null;
  timeout_min: number;
  output: AskOutput;
};

export const DEFAULT_TIMEOUT_MIN = 60;
export const MAX_TIMEOUT_MIN = 24 * 60;

export const ASKECHO_DEFAULTS: Omit<AskEchoData, "echo_id" | "folder"> = {
  prompt: "{{input}}",
  timeout_min: DEFAULT_TIMEOUT_MIN,
  output: "full",
};

export const OUTPUT_OPTIONS: { id: AskOutput; label: string; icon: string; hint: string }[] = [
  { id: "full", label: "Full output", icon: "notes", hint: "Everything the echo printed goes to the next node." },
  { id: "last", label: "Last message", icon: "chat_bubble", hint: "Only the echo's final answer goes to the next node (tool calls and logs are left out)." },
];

/** Timeout choices offered next to the number input (minutes). */
export const TIMEOUT_PRESETS = [5, 15, 30, 60, 120, 240];

const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);

/** The timeout in minutes, or null when the value isn't a valid one (1 to 1440). Mirrors timeout_of in the backend. */
export function parseTimeout(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return DEFAULT_TIMEOUT_MIN;
  if (typeof v === "boolean") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < 1 || n > MAX_TIMEOUT_MIN) return null;
  return Math.round(n);
}

/** The node data with every default filled in (older nodes read the same way they run). */
export function askEchoOf(data: Record<string, unknown>): AskEchoData {
  const f = data.folder as { kind?: unknown; id?: unknown } | null | undefined;
  const folder = f && typeof f === "object" && typeof f.id === "string" && f.id && (f.kind === "vault" || f.kind === "repo")
    ? { kind: f.kind, id: f.id } as AskFolder
    : null;
  return {
    echo_id: str(data.echo_id),
    prompt: str(data.prompt) || ASKECHO_DEFAULTS.prompt,
    folder,
    timeout_min: parseTimeout(data.timeout_min) ?? DEFAULT_TIMEOUT_MIN,
    output: data.output === "last" ? "last" : "full",
  };
}

/** The patch saved when the user changes the node: the whole new shape. */
export function askEchoPatch(v: AskEchoData): Record<string, unknown> {
  return { echo_id: v.echo_id, prompt: v.prompt, folder: v.folder, timeout_min: v.timeout_min, output: v.output };
}

/** "45 min", "1 h", "1 h 30 min". */
export function timeoutLabel(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** What is wrong with the node, or null. */
export function askEchoError(v: AskEchoData, echoExists: boolean): string | null {
  if (!v.echo_id) return "Pick the echo for this step";
  if (!echoExists) return "The echo picked for this step doesn't exist any more";
  return null;
}

/** Short description on the canvas: echo · folder · timeout when it isn't the default · last message. */
export function askEchoSummary(data: Record<string, unknown>, echo?: string, where?: string | null): string {
  const v = askEchoOf(data);
  if (!v.echo_id) return "Pick an echo";
  const parts = [echo ?? "Missing echo"];
  if (where) parts.push(`in ${where}`);
  if (v.timeout_min !== DEFAULT_TIMEOUT_MIN) parts.push(`max ${timeoutLabel(v.timeout_min)}`);
  if (v.output === "last") parts.push("last message");
  return parts.join(" · ");
}

/** The label of a finished step ("answered by Ada"). */
export function askEchoStepLabel(step: Record<string, unknown>): string | null {
  return typeof step.echo === "string" && step.echo ? `answered by ${step.echo}` : null;
}
