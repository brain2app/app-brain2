import { config } from "./bridge";
import type {
  Backlink,
  BrainEvent,
  FileEntry,
  FileInfo,
  GraphData,
  Heading,
  OutLink,
  SearchHit,
  TreeFolder,
  Vault,
} from "./types";
import type {
  Blob, Branch, CommandResult, GitSigning, Commit, CommitDetail, PullList, PushEvent, Refs, Repo, RepoInspect, RepoTree, SyncResult,
  Tag, TerminalInfo, VaultGitStatus, VaultGitAttachResult, NotionStatus,
} from "./repoTypes";
import type { BoardInfo, BoardTemplate, GhBoard, GhProjectRef, VaultKanban } from "./boardTypes";
import type { EchoCliInfo, EchoInfo, EchoModelOptions, EchoRunResult } from "./echoTypes";
import type { AggregatePreview, AlwaysStatus, Clock, ConditionPreview, FileWatchStatus, RepoValidation, RepoWatchStatus, CronPreview, MonitorSchedule, TimezoneInfo, WfEdge, WfNode, WfRun, Workflow, WfMonitorDay, WfMonitorRange, WfPlanned, WfHistoryPage, WfHistoryQuery } from "./workflowTypes";
import type { GlobalVar } from "./workflowTypes";
import type { Account, AccountsRefresh, CalEvent, Calendar, CalendarSource, Connectors, DetectedProvider, EventInput, OAuthFlow, OAuthStatus, RemoteCalendar } from "./calTypes";

export class ApiError extends Error {
  constructor(public status: number, message: string, public command?: string[]) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T> {
  const url = new URL(config.baseUrl + path);
  if (query) {
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    let command: string[] | undefined;
    try {
      const body = await res.json();
      msg = body.detail ?? msg;
      if (Array.isArray(body.command)) command = body.command;
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, typeof msg === "string" ? msg : JSON.stringify(msg), command);
  }
  return res.json() as Promise<T>;
}

const v = (id: string) => `/api/vaults/${encodeURIComponent(id)}`;
const r = (id: string) => `/api/repos/${encodeURIComponent(id)}`;
const t = (id: string) => `/api/terminals/${encodeURIComponent(id)}`;

export const api = {
  system: () => request<Record<string, string>>("GET", "/api/system"),
  getSettings: () => request<Record<string, unknown>>("GET", "/api/settings"),
  putSettings: (values: Record<string, unknown>) => request<Record<string, unknown>>("PUT", "/api/settings", values),

  listVaults: () => request<Vault[]>("GET", "/api/vaults"),
  createVault: (body: { name: string; path?: string; icon?: string }) => request<Vault>("POST", "/api/vaults", body),
  updateVault: (id: string, body: Partial<Pick<Vault, "name" | "icon" | "sort_order">>) =>
    request<Vault>("PATCH", v(id), body),
  deleteVault: (id: string, deleteFiles = false) =>
    request<{ ok: true }>("DELETE", v(id), undefined, { delete_files: deleteFiles }),
  reindex: (id: string) => request<Record<string, number>>("POST", `${v(id)}/reindex`),

  tree: (id: string) => request<TreeFolder>("GET", `${v(id)}/tree`),
  files: (id: string) => request<FileEntry[]>("GET", `${v(id)}/files`),
  readFile: (id: string, path: string) => request<FileInfo>("GET", `${v(id)}/file`, undefined, { path }),
  writeFile: (id: string, path: string, content: string, createOnly = false) =>
    request<FileInfo>("PUT", `${v(id)}/file`, { path, content, create_only: createOnly }),
  createFile: (id: string, body: { folder?: string; name?: string; ext?: string; content?: string }) =>
    request<FileInfo>("POST", `${v(id)}/file`, body),
  createFolder: (id: string, parent: string, name?: string) =>
    request<{ path: string }>("POST", `${v(id)}/folder`, { parent, name }),
  move: (id: string, src: string, dst: string, updateLinks = true) =>
    request<{ path: string; updated_links_in: string[] }>("POST", `${v(id)}/move`, {
      src,
      dst,
      update_links: updateLinks,
    }),
  remove: (id: string, path: string, permanent = false) =>
    request<{ path: string }>("DELETE", `${v(id)}/entry`, undefined, { path, permanent }),
  attachment: (id: string, folder: string, name: string, dataBase64: string) =>
    request<{ path: string; name: string }>("POST", `${v(id)}/attachment`, { folder, name, data_base64: dataBase64 }),

  search: (id: string, q: string) => request<SearchHit[]>("GET", `${v(id)}/search`, undefined, { q }),
  backlinks: (id: string, path: string) => request<Backlink[]>("GET", `${v(id)}/backlinks`, undefined, { path }),
  links: (id: string, path: string) => request<OutLink[]>("GET", `${v(id)}/links`, undefined, { path }),
  outline: (id: string, path: string) => request<Heading[]>("GET", `${v(id)}/outline`, undefined, { path }),
  tags: (id: string) => request<{ tag: string; count: number }[]>("GET", `${v(id)}/tags`),
  graph: (id: string, opts: { attachments?: boolean; unresolved?: boolean; tags?: boolean } = {}) =>
    request<GraphData>("GET", `${v(id)}/graph`, undefined, opts),
  icons: (id: string) => request<Record<string, string>>("GET", `${v(id)}/icons`),
  setIcon: (id: string, path: string, icon: string) =>
    request<Record<string, string>>("PUT", `${v(id)}/icons`, { path, icon }),

  // vault git sync
  vaultGit: (id: string) => request<VaultGitStatus>("GET", `${v(id)}/git`),
  attachVaultGit: (id: string, url: string | null, branch?: string) =>
    request<VaultGitAttachResult>("PUT", `${v(id)}/git`, branch ? { url, branch } : { url }),
  gitSigning: () => request<GitSigning>("GET", "/api/git/signing"),
  rememberSigningPassphrase: (passphrase: string) => request<GitSigning>("PUT", "/api/git/signing/passphrase", { passphrase }),
  forgetSigningPassphrase: () => request<GitSigning>("DELETE", "/api/git/signing/passphrase"),
  // repos shown in the vault explorer
  vaultRepos: (id: string) => request<string[]>("GET", `${v(id)}/repos`),
  setVaultRepos: (id: string, repoIds: string[]) => request<string[]>("PUT", `${v(id)}/repos`, { repo_ids: repoIds }),
  vaultRepoTree: (id: string, repoId: string) =>
    request<TreeFolder & { truncated?: boolean }>("GET", `${v(id)}/repos/${encodeURIComponent(repoId)}/tree`),
  transferRepoPaths: (id: string, body: { paths: string[]; src_repo?: string | null; dst_repo?: string | null; folder?: string }) =>
    request<{ moved: { from: string; to: string }[] }>("POST", `${v(id)}/repos/transfer`, body),
  // Notion as a vault
  notionAccounts: () => request<{ id: string; nickname: string; email: string | null }[]>("GET", "/api/notion/accounts"),
  notionPages: (accountId: string) =>
    request<{ url: string; title: string; kind: string }[]>("GET", `/api/notion/${encodeURIComponent(accountId)}/pages`),
  notionStatus: (id: string) => request<NotionStatus>("GET", `${v(id)}/notion`),
  attachNotion: (id: string, accountId: string | null, root?: string | null) =>
    request<NotionStatus>("PUT", `${v(id)}/notion`, { account_id: accountId, root: root || null }),
  syncNotion: (id: string) => request<{ started: boolean }>("POST", `${v(id)}/notion/sync`),
  syncVault: (id: string) => request<SyncResult>("POST", `${v(id)}/git/sync`),
  /** Start the vault's sync terminal in the background so the first sync doesn't wait for the shell. */
  warmVaultSync: (id: string) => request<{ warm: boolean }>("POST", `${v(id)}/git/warm`),
  resolveVault: (id: string, choices: Record<string, string>) =>
    request<SyncResult>("POST", `${v(id)}/git/resolve`, { choices }),
  abortVaultSync: (id: string) => request<SyncResult>("POST", `${v(id)}/git/abort`),

  // terminals
  terminals: () => request<TerminalInfo[]>("GET", "/api/terminals"),
  createTerminal: (body: { cwd?: string; title?: string; key?: string }) =>
    request<TerminalInfo>("POST", "/api/terminals", body),
  renameTerminal: (id: string, title: string) => request<TerminalInfo>("PATCH", t(id), { title }),
  closeTerminal: (id: string) => request<{ ok: true }>("DELETE", t(id)),
  terminalRun: (id: string, command: string[] | string, cwd?: string) =>
    request<{ job_id: string }>("POST", `${t(id)}/run`, { command, cwd }),
  terminalCd: (id: string, path: string) => request<{ job_id: string }>("POST", `${t(id)}/cd`, undefined, { path }),

  // repos
  repos: () => request<Repo[]>("GET", "/api/repos"),
  repo: (id: string) => request<Repo>("GET", r(id)),
  inspectRepo: (path: string) => request<RepoInspect>("GET", "/api/repos/inspect", undefined, { path }),
  cloneRepo: (body: { url: string; parent: string; name?: string; icon?: string; terminal_id?: string }) =>
    request<Repo>("POST", "/api/repos/clone", body),
  createRepo: (body: { parent: string; folder: string; name?: string; icon?: string; terminal_id?: string }) =>
    request<Repo>("POST", "/api/repos/create", body),
  locateRepo: (body: { path: string; name?: string; icon?: string; terminal_id?: string }) =>
    request<Repo>("POST", "/api/repos/locate", body),
  updateRepo: (id: string, body: { name?: string; icon?: string }) => request<Repo>("PATCH", r(id), body),
  removeRepo: (id: string, deleteFiles = false) =>
    request<{ ok: true }>("DELETE", r(id), undefined, { delete_files: deleteFiles }),
  repoTerminal: (id: string) => request<TerminalInfo>("POST", `${r(id)}/terminal`),
  syncRepo: (id: string) =>
    request<{ ok: boolean; steps: { command: string; code: number; error?: string }[]; warnings: string[] }>(
      "POST", `${r(id)}/sync`),
  repoCommand: (id: string, action: string, args: Record<string, unknown> = {}) =>
    request<CommandResult>("POST", `${r(id)}/command`, { action, args }),
  refs: (id: string) => request<Refs>("GET", `${r(id)}/refs`),
  repoTree: (id: string, ref: string | undefined, path: string) =>
    request<RepoTree>("GET", `${r(id)}/tree`, undefined, { ref, path }),
  blob: (id: string, ref: string | undefined, path: string) =>
    request<Blob>("GET", `${r(id)}/blob`, undefined, { ref, path }),
  commits: (id: string, q: { ref?: string; path?: string; author?: string; q?: string; skip?: number; limit?: number; all?: boolean }) =>
    request<{ commits: Commit[]; more: boolean }>("GET", `${r(id)}/commits`, undefined, q),
  commit: (id: string, sha: string) => request<CommitDetail>("GET", `${r(id)}/commits/${sha}`),
  branches: (id: string) =>
    request<{ default: string; current: string; me: string; branches: Branch[] }>("GET", `${r(id)}/branches`),
  repoTags: (id: string) => request<Tag[]>("GET", `${r(id)}/tags`),
  pushes: (id: string) => request<PushEvent[]>("GET", `${r(id)}/pushes`),
  pulls: (id: string, state: string) => request<PullList>("GET", `${r(id)}/pulls`, undefined, { state }),
};

const c = (id: string) => `/api/calendars/${encodeURIComponent(id)}`;

export const accountsApi = {
  connectors: () => request<Connectors>("GET", "/api/connectors"),
  configureProvider: (provider: string, config: Record<string, string>) =>
    request<Connectors>("PUT", `/api/connectors/${provider}/config`, config),
  startOAuth: (provider: string, nickname?: string, loginHint?: string) =>
    request<OAuthFlow>("POST", "/api/accounts/oauth/start", { provider, nickname, login_hint: loginHint }),
  detect: (email: string) => request<DetectedProvider>("POST", "/api/accounts/detect", { email }),
  oauthStatus: (flowId: string) => request<OAuthStatus>("GET", `/api/accounts/oauth/${flowId}`),
  connectApple: (body: { apple_id: string; app_password: string; nickname?: string }) =>
    request<Account>("POST", "/api/accounts/apple", body),
  connectSecret: (body: { provider: string; secret: string; nickname?: string }) =>
    request<Account>("POST", "/api/accounts/secret", body),
  renameAccount: (id: string, nickname: string) => request<Account>("PATCH", `/api/accounts/${id}`, { nickname }),
  removeAccount: (id: string) => request<{ ok: true }>("DELETE", `/api/accounts/${id}`),
  remoteCalendars: (id: string) => request<RemoteCalendar[]>("GET", `/api/accounts/${id}/calendars`),
  refreshAll: (force = true) => request<AccountsRefresh>("POST", "/api/accounts/refresh", undefined, { force: String(force) }),
};

export const calendarApi = {
  list: () => request<Calendar[]>("GET", "/api/calendars"),
  create: (body: { name: string; color?: string; icon?: string }) => request<Calendar>("POST", "/api/calendars", body),
  update: (id: string, body: Partial<Pick<Calendar, "name" | "color" | "icon" | "visible" | "sort_order">>) =>
    request<Calendar>("PATCH", c(id), body),
  remove: (id: string) => request<{ ok: true }>("DELETE", c(id)),
  addSource: (id: string, body: { account_id: string; remote_id: string; remote_name: string; color?: string | null }) =>
    request<CalendarSource>("POST", `${c(id)}/sources`, body),
  updateSource: (id: string, sourceId: string, body: { enabled?: boolean; color?: string | null }) =>
    request<CalendarSource>("PATCH", `${c(id)}/sources/${sourceId}`, body),
  removeSource: (id: string, sourceId: string) => request<{ ok: true }>("DELETE", `${c(id)}/sources/${sourceId}`),
  sync: (id?: string) => request<{ synced: number; errors: string[] }>("POST", id ? `${c(id)}/sync` : "/api/calendars/sync"),
  events: (start: string, end: string, calendars?: string[]) =>
    request<CalEvent[]>("GET", "/api/events", undefined, { start, end, calendars: calendars?.join(",") }),
  createEvent: (calendarId: string, body: EventInput) => request<CalEvent>("POST", `${c(calendarId)}/events`, body),
  updateEvent: (eventId: string, body: Partial<EventInput>) => request<CalEvent>("PATCH", `/api/events/${encodeURIComponent(eventId)}`, body),
  deleteEvent: (eventId: string) => request<{ ok: true }>("DELETE", `/api/events/${encodeURIComponent(eventId)}`),
};

const w = (id: string) => `/api/workflows/${encodeURIComponent(id)}`;

export const workflowApi = {
  list: () => request<Workflow[]>("GET", "/api/workflows"),
  create: (body: { name: string; nodes?: WfNode[]; edges?: WfEdge[] }) => request<Workflow>("POST", "/api/workflows", body),
  get: (id: string) => request<Workflow>("GET", w(id)),
  update: (id: string, body: Partial<Pick<Workflow, "name" | "enabled" | "nodes" | "edges" | "viewport" | "sort_order">>) =>
    request<Workflow>("PATCH", w(id), body),
  remove: (id: string) => request<{ ok: true }>("DELETE", w(id)),
  duplicate: (id: string) => request<Workflow>("POST", `${w(id)}/duplicate`),
  run: (id: string, trigger_id?: string, input = "") => request<WfRun>("POST", `${w(id)}/run`, { trigger_id, input }),
  runs: (id: string) => request<WfRun[]>("GET", `${w(id)}/runs`),
  /** The loop state of each Always on node of a workflow. */
  always: (id: string) => request<AlwaysStatus[]>("GET", `${w(id)}/always`),
  /** The watch state of each File changed node of a workflow. */
  watch: (id: string) => request<FileWatchStatus[]>("GET", `${w(id)}/watch`),
  /** The watch state of each Repo changed node of a workflow. */
  repoWatch: (id: string) => request<RepoWatchStatus[]>("GET", `${w(id)}/repo-watch`),
  /** Repo changed: check a local repo (registered id, or a folder to register) or a remote URL and list its branches. */
  validateRepo: (body: { source: "local" | "remote"; repo_id?: string; url?: string; path?: string; branch?: string; register_repo?: boolean }) =>
    request<RepoValidation>("POST", "/api/workflows/validate/repo", body),
  /** IF condition builder: the conditions evaluated against the latest run (``input`` overrides {{input}}). */
  conditionPreview: (id: string, body: { node_id: string; data: Record<string, unknown>; input?: string }) =>
    request<ConditionPreview>("POST", `${w(id)}/conditions/preview`, body),
  /** AGGREGATE TEXT: the combined text from the latest run's outputs (nothing is stored). */
  aggregatePreview: (id: string, body: { node_id: string; data: Record<string, unknown> }) =>
    request<AggregatePreview>("POST", `${w(id)}/aggregate/preview`, body),
  /** Global variables set by SET VARIABLE nodes (exported into every later terminal). */
  vars: () => request<{ vars: GlobalVar[] }>("GET", "/api/workflows/vars"),
  clearVar: (name: string) => request<{ ok: true }>("DELETE", `/api/workflows/vars/${encodeURIComponent(name)}`),
  /** Stop a run: the running step finishes, nothing else starts; the run ends as "stopped". */
  stopRun: (id: string, runId: string) => request<WfRun>("POST", `${w(id)}/runs/${encodeURIComponent(runId)}/stop`),
  /** One local day (YYYY-MM-DD): runs that happened and runs planned. */
  monitor: (day: string) => request<WfMonitorDay>("GET", `/api/workflows/monitor?day=${encodeURIComponent(day)}`),
  /** A range of local days (YYYY-MM-DD, both included, at most 42) for the week and month views. */
  monitorRange: (start: string, end: string) =>
    request<WfMonitorRange>("GET", `/api/workflows/monitor?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
  /** The execution log: runs of the local days start .. end (both included), newest first, filtered and paginated. */
  history: (q: WfHistoryQuery) => request<WfHistoryPage>("GET", "/api/workflows/history", undefined, { ...q }),
  /** Every scheduled run of the enabled workflows in [start, end) (ISO; at most 62 days). */
  planned: (start: string, end: string) =>
    request<WfPlanned[]>("GET", `/api/workflows/planned?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
  /** Check a CRON expression on a clock and list its next runs. */
  cron: (expr: string, clock = "os", count = 5) =>
    request<CronPreview>("GET", `/api/workflows/cron?expr=${encodeURIComponent(expr)}&clock=${encodeURIComponent(clock)}&count=${count}`),
  /** Validate a CRON expression for the schedule editor: its next runs on a clock (from the start day), or the error. */
  cronPreview: (cron: string, clockId = "os", start?: string | null, count = 5) =>
    request<CronPreview>("POST", "/api/workflows/cron/preview", { cron, clock_id: clockId, count, start: start || null }),
  /** The next runs of an older "every N minutes" schedule (no CRON), counted from the node's last run. */
  intervalPreview: (minutes: number, clockId = "os", start?: string | null, at?: { workflowId?: string; nodeId?: string }, count = 5) =>
    request<CronPreview>("POST", "/api/workflows/cron/preview", {
      cron: "", interval: minutes, clock_id: clockId, count, start: start || null,
      workflow_id: at?.workflowId ?? null, node_id: at?.nodeId ?? null,
    }),
};

export const monitorApi = {
  /** The monitor's schedules (one per WHEN node that runs on time), optionally of one workflow. */
  schedules: (workflowId?: string) =>
    request<MonitorSchedule[]>("GET", "/api/monitor/schedules", undefined, workflowId ? { workflow_id: workflowId } : undefined),
};

const ck = (id: string) => `/api/clocks/${encodeURIComponent(id)}`;

export const clockApi = {
  /** The OS clock first, then the user's clocks. */
  list: () => request<Clock[]>("GET", "/api/clocks"),
  timezones: () => request<TimezoneInfo[]>("GET", "/api/clocks/timezones"),
  create: (name: string, tz: string) => request<Clock>("POST", "/api/clocks", { name, tz }),
  update: (id: string, body: { name?: string; tz?: string }) => request<Clock>("PATCH", ck(id), body),
  /** Refused (400) while an On Schedule trigger uses the clock; the message names the workflows. */
  remove: (id: string) => request<{ ok: true }>("DELETE", ck(id)),
};

const e = (id: string) => `/api/echoes/${encodeURIComponent(id)}`;

type EchoBody = Partial<Pick<EchoInfo, "name" | "kind" | "model" | "effort" | "base_url" | "cli" | "icon" | "purpose" | "personality" | "guidelines" | "sort_order" | "files">> & {
  api_key?: string;
  /** "" = back to the home folder. */
  cwd?: string;
};

export const echoApi = {
  list: () => request<EchoInfo[]>("GET", "/api/echoes"),
  clis: () => request<EchoCliInfo[]>("GET", "/api/echoes/clis"),
  validate: (base_url: string, api_key?: string) => request<{ models: string[] }>("POST", "/api/echoes/validate", { base_url, api_key }),
  create: (body: EchoBody) => request<EchoInfo>("POST", "/api/echoes", body),
  get: (id: string) => request<EchoInfo>("GET", e(id)),
  update: (id: string, body: EchoBody) => request<EchoInfo>("PATCH", e(id), body),
  copy: (id: string) => request<EchoInfo>("POST", `${e(id)}/copy`),
  remove: (id: string) => request<{ ok: true }>("DELETE", e(id)),
  models: (id: string) => request<EchoModelOptions>("GET", `${e(id)}/models`),
  run: (id: string, prompt: string, cwd?: string) => request<EchoRunResult>("POST", `${e(id)}/run`, { prompt, cwd }),
};

const b = (id: string) => `/api/boards/${encodeURIComponent(id)}`;

export const boardApi = {
  list: () => request<BoardInfo[]>("GET", "/api/boards"),
  create: (body: { name: string; kind?: BoardInfo["kind"]; config?: BoardInfo["config"]; template?: BoardTemplate; icon?: string }) =>
    request<BoardInfo>("POST", "/api/boards", body),
  update: (id: string, body: Partial<Pick<BoardInfo, "name" | "icon" | "config" | "sort_order">>) => request<BoardInfo>("PATCH", b(id), body),
  remove: (id: string) => request<{ ok: true }>("DELETE", b(id)),
  content: (id: string) => request<{ content: string; mtime: number }>("GET", `${b(id)}/content`),
  saveContent: (id: string, content: string) => request<{ mtime: number }>("PUT", `${b(id)}/content`, { content }),
  vaultKanbans: () => request<VaultKanban[]>("GET", "/api/boards/sources/vault"),
  githubProjects: () => request<GhProjectRef[]>("GET", "/api/boards/sources/github"),
  github: (id: string) => request<GhBoard>("GET", `${b(id)}/github`),
  githubMove: (id: string, body: { project_id: string; field_id: string; item_id: string; option_id: string | null }) =>
    request<{ ok: true }>("POST", `${b(id)}/github/move`, body),
  githubAdd: (id: string, body: { project_id: string; field_id: string; title: string; body?: string; option_id: string | null }) =>
    request<{ id: string }>("POST", `${b(id)}/github/items`, body),
  githubEditDraft: (id: string, body: { draft_id: string; title: string; body?: string | null }) =>
    request<{ ok: true }>("POST", `${b(id)}/github/draft`, body),
  githubEdit: (id: string, body: { kind: string; content_id: string; title: string; body?: string | null }) =>
    request<{ ok: true }>("POST", `${b(id)}/github/edit`, body),
  githubDelete: (id: string, body: { project_id: string; item_id: string }) => request<{ ok: true }>("POST", `${b(id)}/github/delete`, body),
  githubColumn: (id: string, body: { field_id: string; action: "add" | "rename" | "delete"; name?: string; option_id?: string }) =>
    request<{ ok: true }>("POST", `${b(id)}/github/columns`, body),
  githubArchive: (id: string, body: { project_id: string; item_id: string }) => request<{ ok: true }>("POST", `${b(id)}/github/archive`, body),
};

export function terminalSocketUrl(id: string): string {
  const url = new URL(config.baseUrl.replace(/^http/, "ws") + `${t(id)}/ws`);
  if (config.token) url.searchParams.set("token", config.token);
  return url.toString();
}

export function rawUrl(vaultId: string, path: string): string {
  const url = new URL(`${config.baseUrl}${v(vaultId)}/raw`);
  url.searchParams.set("path", path);
  if (config.token) url.searchParams.set("token", config.token);
  return url.toString();
}

/** Live change notifications; reconnects automatically. */
export function subscribeEvents(onEvent: (e: BrainEvent) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry = 500;
  const connect = () => {
    const url = new URL(config.baseUrl.replace(/^http/, "ws") + "/api/events");
    if (config.token) url.searchParams.set("token", config.token);
    ws = new WebSocket(url);
    ws.onopen = () => (retry = 500);
    ws.onmessage = (m) => {
      try {
        onEvent(JSON.parse(m.data));
      } catch {
        /* ignore malformed */
      }
    };
    ws.onclose = () => {
      if (!closed) setTimeout(connect, (retry = Math.min(retry * 2, 8000)));
    };
  };
  connect();
  return () => {
    closed = true;
    ws?.close();
  };
}

/** Pause background workflows (menu bar / tray, Settings → Workflow): no automatic run starts while paused. */
export interface WorkflowPauseState {
  paused: boolean;
  since: string | null;
  running: { run_id: string; workflow_id: string }[];
  /** The most recent finished run of any workflow, if any. */
  last: { id: string; workflow_id: string; status: string; started_at: string; finished_at: string | null } | null;
}

export const pauseApi = {
  get: () => request<WorkflowPauseState>("GET", "/api/workflows/pause"),
  set: (paused: boolean) => request<WorkflowPauseState>("PUT", "/api/workflows/pause", { paused }),
};
