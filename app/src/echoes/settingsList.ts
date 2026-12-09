// Settings → Echoes: pure helpers for the list (type badges, details, totals, order).
import type { EchoCli, EchoInfo, EchoKind } from "../lib/echoTypes";

export const TYPE_LABEL: Record<EchoKind, string> = { api: "API model", terminal: "Terminal CLI" };
export const TYPE_ICON: Record<EchoKind, string> = { api: "cloud", terminal: "terminal" };
export const CLI_LABEL: Record<EchoCli, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

export interface EchoBadge {
  kind: "api" | "terminal" | "cli";
  label: string;
  icon: string;
  title: string;
}

/** Same order as the Echoes home (sort_order, then name), without mutating the input. */
export function sortEchoes(list: EchoInfo[]): EchoInfo[] {
  return [...list].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** The CLI name of a terminal echo ("Claude Code", "Codex", "OpenCode", or the raw id of an unknown tool). */
export function cliName(e: EchoInfo): string {
  if (!e.cli) return "CLI";
  return CLI_LABEL[e.cli] ?? e.cli;
}

/** The API host ("api.openai.com"), or the raw base URL when it is not a URL. */
export function apiHost(e: EchoInfo): string {
  const url = e.base_url ?? "";
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The type badges: "API model", or "Terminal CLI" plus the CLI it runs. */
export function echoBadges(e: EchoInfo): EchoBadge[] {
  if (e.kind === "terminal") {
    return [
      { kind: "terminal", label: TYPE_LABEL.terminal, icon: TYPE_ICON.terminal, title: "Runs a command-line agent in a visible terminal tab" },
      { kind: "cli", label: cliName(e), icon: "code", title: `Runs ${cliName(e)} with your own sign-in` },
    ];
  }
  const host = apiHost(e);
  return [{ kind: "api", label: TYPE_LABEL.api, icon: TYPE_ICON.api, title: host ? `Calls an OpenAI-compatible API at ${host}` : "Calls an OpenAI-compatible API" }];
}

/** Model (and effort) plus where it runs: the API host, or the terminal agent's folder. */
export function echoDetail(e: EchoInfo): string {
  const model = !e.model || e.model === "default" ? "Default model" : e.model;
  const parts = [e.effort ? `${model} · ${e.effort} effort` : model];
  if (e.kind === "api") {
    const host = apiHost(e);
    if (host) parts.push(host);
  } else {
    parts.push(e.cwd ? e.cwd : "Home folder");
  }
  return parts.join(" · ");
}

/** "3 echoes · 2 API · 1 terminal". */
export function echoesTotalsText(list: EchoInfo[]): string {
  const api = list.filter((e) => e.kind === "api").length;
  const term = list.length - api;
  const total = `${list.length} ${list.length === 1 ? "echo" : "echoes"}`;
  const parts = [total];
  if (api) parts.push(`${api} API`);
  if (term) parts.push(`${term} terminal`);
  return parts.join(" · ");
}

/** What "Chat" does for this echo, as a tooltip. */
export function chatTitle(e: EchoInfo): string {
  return e.kind === "terminal"
    ? `Open ${e.name} ready to give it a task (it works in a terminal tab)`
    : `Open ${e.name} ready to ask it something (the answer appears on its page)`;
}
