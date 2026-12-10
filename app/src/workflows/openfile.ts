// Open a file (do.open_file): the inspector's options, the canvas summary and the handler of `workflow.notify`
// events of kind "open". Mirrors backend/brain2/workflows/openfile.py: data {target: vault_file|path|url,
// open_in: brain2|os_default, vault_id + path (a vault file), file_path (a full path) or url (http/https)}.
// The backend checks that the file exists and publishes the event; a window opens it: "brain2" -> a vault file tab
// (the window comes to the front), "os_default" -> the computer's default app, links -> the default browser.
// Several windows claim the event first, so it opens once. When no window is open, Electron main opens it.

export type OpenTarget = "vault_file" | "path" | "url";
export type OpenIn = "brain2" | "os_default";

export const TARGETS: { id: OpenTarget; label: string; icon: string; hint: string }[] = [
  { id: "vault_file", label: "Vault file", icon: "description", hint: "A note or file from one of your vaults" },
  { id: "path", label: "File path", icon: "folder_open", hint: "Any file on this computer, by its full path" },
  { id: "url", label: "Link", icon: "link", hint: "A web page (HTTP or HTTPS), opened in your browser" },
];

export const OPEN_INS: { id: OpenIn; label: string; icon: string; hint: string }[] = [
  { id: "brain2", label: "BRAIN2", icon: "tab", hint: "In a BRAIN2 tab; the window comes to the front" },
  { id: "os_default", label: "Default app", icon: "open_in_new", hint: "With the app your computer uses for this kind of file" },
];

export const targetOf = (d: Record<string, unknown>): OpenTarget =>
  TARGETS.some((t) => t.id === d.target) ? (d.target as OpenTarget) : "vault_file";

/** Links always open in the browser; vault files default to BRAIN2, file paths to the default app. */
export function openInOf(d: Record<string, unknown>): OpenIn {
  const target = targetOf(d);
  if (target === "url") return "os_default";
  if (d.open_in === "brain2" || d.open_in === "os_default") return d.open_in;
  return target === "vault_file" ? "brain2" : "os_default";
}

export const isWebUrl = (v: string) => /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(v.trim());
export const isTemplated = (v: string) => v.includes("{{");
/** A full path: /…, ~/…, C:\… or \\server\…. */
export const isFullPath = (v: string) => /^(\/|~(\/|$)|[a-zA-Z]:[\\/]|\\\\)/.test(v.trim());

const str = (v: unknown) => (typeof v === "string" ? v : "");
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** What is wrong with the node's data, for the inspector ("" when it can run). */
export function openProblem(d: Record<string, unknown>): string {
  const target = targetOf(d);
  if (target === "vault_file") return d.vault_id && str(d.path).trim() ? "" : "Pick the file to open.";
  if (target === "path") {
    const p = str(d.file_path).trim();
    if (!p) return "Type the full path of the file to open.";
    if (!isTemplated(p) && !isFullPath(p)) return "Use a full path: it starts with / or ~/ (C:\\ on Windows).";
    return "";
  }
  const u = str(d.url).trim();
  if (!u) return "Type the link to open.";
  if (!isTemplated(u) && !isWebUrl(u)) return "Only web links (http:// or https://) can be opened.";
  return "";
}

/** Canvas summary: "Today.md in BRAIN2", "report.pdf · default app", "example.com", "Pick a file". */
export function openSummary(d: Record<string, unknown>, vaultName?: (id?: string) => string | undefined): string {
  const target = targetOf(d);
  const where = openInOf(d) === "brain2" ? "in BRAIN2" : "· default app";
  if (target === "url") {
    const u = str(d.url).trim();
    if (!u) return "Type a link";
    try {
      return isTemplated(u) ? u : new URL(u).host + new URL(u).pathname.replace(/\/$/, "");
    } catch {
      return u;
    }
  }
  if (target === "path") {
    const p = str(d.file_path).trim();
    return p ? `${baseName(p)} ${where}` : "Type a file path";
  }
  const path = str(d.path);
  if (!d.vault_id || !path) return "Pick a file";
  const vault = vaultName?.(d.vault_id as string);
  return `${baseName(path)}${vault ? ` (${vault})` : ""} ${where}`;
}

// ------------------------------------------------------------------ workflow.notify (kind "open")
export interface OpenEvent {
  type: "workflow.notify";
  kind: "open";
  id?: string;
  workflow_id?: string;
  workflow_name?: string;
  node_id?: string;
  run_id?: string | null;
  target?: OpenTarget;
  open_in?: OpenIn;
  vault_id?: string;
  path?: string;
  full_path?: string;
  url?: string;
  name?: string;
}

/** What opening needs from the app (injected, so the dispatch is testable). */
export interface OpenDeps {
  /** First claim of an event id wins (desktop app: across windows and main). */
  claim: (id: string) => Promise<boolean>;
  /** Brings this window to the front (shows it from the tray, restores it when minimized). */
  focus: () => Promise<unknown> | unknown;
  /** Opens a vault file in a BRAIN2 tab. */
  openInApp: (vaultId: string, path: string) => Promise<unknown> | unknown;
  /** Opens a file with the OS default app; undefined outside the desktop app. */
  openPath?: (fullPath: string) => Promise<unknown> | unknown;
  /** Opens a vault file's raw content in a browser tab (browser fallback for the default app). */
  openRaw: (vaultId: string, path: string) => Promise<unknown> | unknown;
  openExternal: (url: string) => Promise<unknown> | unknown;
}

export type OpenResult = "app" | "os" | "browser" | "external" | null;

/** Opens one `workflow.notify` event of kind "open": how it was opened, or null (another window did, or bad data). */
export async function handleOpen(ev: OpenEvent, deps: OpenDeps): Promise<OpenResult> {
  if (ev.type !== "workflow.notify" || ev.kind !== "open") return null;
  if (ev.id && !(await deps.claim(ev.id).catch(() => true))) return null;
  if (ev.target === "url") {
    if (!ev.url || !isWebUrl(ev.url)) return null;
    await deps.openExternal(ev.url);
    return "external";
  }
  if (ev.open_in === "brain2" && ev.vault_id && ev.path) {
    await deps.focus();
    await deps.openInApp(ev.vault_id, ev.path);
    return "app";
  }
  if (ev.full_path && deps.openPath) {
    await deps.openPath(ev.full_path);
    return "os";
  }
  if (ev.vault_id && ev.path) {
    await deps.openRaw(ev.vault_id, ev.path);
    return "browser";
  }
  return null;
}
