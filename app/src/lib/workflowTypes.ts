/** The three node categories of the editor, in palette order: WHEN starts a run, OPERATORS shape the flow, DO acts. */
export type NodeCategory = "when" | "operator" | "do";

/** WHEN node types (they start a run; nothing connects into them). trigger.vault is legacy. */
export type TriggerType = "trigger.manual" | "trigger.schedule" | "trigger.always" | "trigger.file" | "trigger.vault" | "trigger.repo" | "trigger.calendar";
/** OPERATOR node types. filter is legacy (superseded by op.if = IF). */
export type OperatorType = "op.if" | "op.case" | "op.aggregate" | "op.set_var" | "filter";
/** DO node types (stored type strings never change: agent = Ask an echo, vault.write = Write a doc). repo.command is the
 * older Run in terminal (superseded by terminal.run). */
export type DoType = "agent" | "vault.write" | "doc.update" | "terminal.run" | "repo.command" | "do.beep" | "do.open_file";
export type WfNodeType = TriggerType | OperatorType | DoType;

export interface WfNode {
  id: string;
  type: WfNodeType;
  x: number;
  y: number;
  data: Record<string, unknown>;
}

export interface WfEdge {
  id: string;
  source: string;
  target: string;
  /** The exit of the source node the edge leaves from (default "out"; edges saved before exits existed have none). */
  source_handle?: string;
}

export interface WfStep {
  node_id: string;
  type: WfNodeType;
  status: "running" | "done" | "error" | "skipped";
  input: string;
  output: string;
  error?: string;
  /** The exit the step left from, for nodes with several exits. */
  exit?: string;
  /** CASE: the matched case label(s), empty when none matched. */
  case?: string;
  /** Write / Update a doc: the vault-relative path written, its vault and what happened (created, replaced, copy, appended). */
  path?: string;
  vault_id?: string;
  written?: string;
  started_at: string;
  finished_at: string | null;
}

/** How a run started: "manual" = the user ran it, "automatic" = a schedule or an app event started it. */
export type WfRunOrigin = "manual" | "automatic";

export interface WfRun {
  id: string;
  workflow_id: string;
  trigger: string;
  /** Runs stored before origins existed are reported with an inferred origin. */
  origin: WfRunOrigin;
  /** The WHEN node the run started from (null for runs stored before it was recorded). */
  trigger_node: string | null;
  /** Set once someone asked the run to stop (it ends as "stopped" after the running step). */
  stop_requested?: boolean;
  started_at: string;
  finished_at: string | null;
  status: "running" | "done" | "error" | "stopped";
  steps: WfStep[];
  /** Things to know about this run (e.g. its schedule's clock no longer exists and the OS clock was used). */
  warnings?: string[];
  /** Named parts of the trigger payload (File changed: vault, vault_id, path). */
  trigger_data?: Record<string, string>;
}

export interface Workflow {
  id: string;
  name: string;
  enabled: boolean;
  nodes: WfNode[];
  edges: WfEdge[];
  viewport?: { x: number; y: number; zoom: number };
  sort_order: number;
  created_at: string;
  updated_at: string;
  last_run?: WfRun | null;
  /** How many schedules of the monitor this workflow has (one per WHEN node that runs on time). */
  schedule_count?: number;
}

export type MonitorScheduleKind = "schedule" | "always" | "file" | "repo" | "calendar";

/** GET /api/monitor/schedules: one entry of the monitor's schedule registry (monitor.json). */
export interface MonitorSchedule {
  /** "<workflow id>:<node id>" */
  id: string;
  workflow_id: string;
  node_id: string;
  kind: MonitorScheduleKind;
  cron?: string;
  interval_seconds?: number;
  /** Always on: the active window (times on clock_id; weekdays 0 = Sunday). */
  window?: { from: string; to: string; weekdays: number[] };
  clock_id: string;
  enabled: boolean;
  /** Names, added by the API (null when the workflow or node can't be read). */
  workflow?: string | null;
  node?: string | null;
}

/** A finished (or running) run, as the monitor lists it. */
export interface WfRunSummary {
  id: string;
  workflow_id: string;
  workflow: string;
  trigger: string;
  origin: WfRunOrigin;
  trigger_node: string | null;
  status: WfRun["status"];
  started_at: string;
  finished_at: string | null;
  steps: number;
  error: string | null;
  /** Monitor ranges: the WHEN node's name (null when it has none or no longer exists). */
  trigger_node_name?: string | null;
  /** Seconds from start to finish; null while the run is going. */
  duration_seconds?: number | null;
}

/** GET /api/workflows/history: one page of the Monitor's execution log (newest first). */
export interface WfHistoryPage {
  start: string;
  end: string;
  /** Runs matching every filter. */
  total: number;
  offset: number;
  limit: number;
  runs: WfRunSummary[];
  /** Runs per origin for the workflow and status filters (the origin filter left out). */
  counts: { all: number; manual: number; automatic: number };
}

export interface WfHistoryQuery {
  start: string;
  end: string;
  workflow_id?: string;
  origin?: WfRunOrigin;
  status?: WfRun["status"];
  offset?: number;
  limit?: number;
}

export interface WfPlanned {
  workflow_id: string;
  workflow: string;
  node_id: string;
  at: string;
  label: string;
  /** Several runs folded into one entry. The day view folds 3+ runs at a fixed spacing; week / month ranges fold
   * a node's runs of a day when there are more than 24 (``every`` = usual spacing in minutes, ``until`` = last run). */
  repeat?: { minutes: number; count: number; every?: number; until?: string };
  /** The local day (YYYY-MM-DD) of ``at``. */
  day?: string;
  /** The schedule's clock name ("OS clock" for the computer's own). */
  clock?: string;
  /** Node name, clock and what the time comes from (a CRON expression, or a legacy interval in minutes). */
  node?: string;
  clock_id?: string;
  cron?: string | null;
  interval?: number | null;
  /** Set when the schedule's clock no longer exists (the OS clock is used). */
  warning?: string;
  /** Calendar event nodes: the event this planned run is for. */
  kind?: "calendar";
  event_id?: string;
  event_title?: string;
  event_start?: string;
}

/** GET /api/workflows/cron: a CRON expression checked on a clock, with its next runs. */
export interface CronPreview {
  valid: boolean;
  error?: string;
  cron?: string;
  /** Minutes between runs of an older "every N minutes" schedule (no ``cron`` then). */
  interval?: number;
  label?: string;
  clock_id?: string;
  clock?: string;
  /** ISO times on the clock's timezone. */
  next: string[];
  warning?: string;
  /** The start day the runs were counted from (YYYY-MM-DD), when one was given. */
  start?: string;
}

export interface WfMonitorDay {
  day: string;
  start?: string;
  end?: string;
  today: string;
  runs: WfRunSummary[];
  planned: WfPlanned[];
  /** WHEN nodes that wait for a change (File changed also says how often it checks and how its last check went). */
  listening: {
    workflow_id: string;
    workflow: string;
    node_id: string;
    label: string;
    kind?: "file" | "repo";
    node?: string | null;
    watch_seconds?: number;
    state?: FileWatchState | RepoWatchState;
    warning?: string;
    last_checked_at?: string;
    next_check_at?: string;
    changed_at?: string;
  }[];
  /** Always on loops of the enabled workflows (only for today and later days). */
  ongoing?: (AlwaysStatus & { workflow_id: string; workflow: string; node: string | null })[];
  /** Same as ``ongoing`` (its name in range answers). */
  always?: (AlwaysStatus & { workflow_id: string; workflow: string; node: string | null })[];
}

/** GET /api/workflows/monitor?start=&end=: a range of days (both included, at most 42) for the week / month views. */
export interface WfMonitorRange extends Omit<WfMonitorDay, "day" | "ongoing" | "start" | "end" | "always"> {
  start: string;
  end: string;
  always: NonNullable<WfMonitorDay["always"]>;
}

/** Where an Always on loop is: off (workflow inactive), running, waiting the pause, backing off after errors,
 * outside its active window, busy (another run of the workflow is going) or starting (due now). */
export type AlwaysState = "off" | "running" | "waiting" | "backoff" | "outside_window" | "busy" | "starting";

/** GET /api/workflows/{id}/always: the loop state of each Always on node of a workflow. */
export interface AlwaysStatus {
  node_id: string;
  state: AlwaysState;
  pause_seconds: number;
  /** Failed runs in a row (back-off starts at 3). */
  errors: number;
  /** Runs started by the loop since BRAIN2 started. */
  runs: number;
  last_status: WfRun["status"] | null;
  last_finished_at?: string;
  /** When the next run may start (ISO). */
  next_at?: string;
  /** The current wait after errors, in seconds. */
  backoff_seconds?: number;
  clock_id: string;
  clock: string;
  label: string;
  warning?: string;
}

/** A clock: the built-in OS clock ("os") or a user clock in another IANA timezone. */
export interface Clock {
  id: string;
  name: string;
  /** IANA timezone, e.g. "Asia/Tokyo" (the OS clock may report an abbreviation when the name can't be found). */
  tz: string;
  builtin: boolean;
  /** "UTC+09:00" */
  offset: string;
  offset_minutes: number;
  /** ISO time on this clock when it was listed. */
  now: string;
  time: string;
  date: string;
}

export interface TimezoneInfo {
  tz: string;
  offset: string;
  offset_minutes: number;
}

/** Where a File changed watch is: off (workflow inactive), unset (no file picked), pending (not checked yet),
 * baseline (first check stored the file's MD5), watching (unchanged), changed (just fired), busy (a change waits for
 * the workflow's current run), missing (file or vault not found: warning, never fires), error (unreadable). */
export type FileWatchState = "off" | "unset" | "pending" | "baseline" | "watching" | "changed" | "busy" | "missing" | "error";

/** GET /api/workflows/{id}/watch: the state of each File changed node of a workflow. */
export interface FileWatchStatus {
  node_id: string;
  state: FileWatchState;
  watch_seconds: number;
  vault_id: string | null;
  vault: string | null;
  path: string | null;
  label: string;
  warning?: string;
  last_checked_at?: string;
  next_check_at?: string;
  changed_at?: string;
  md5?: string;
}

/** Where a Repo changed watch is: like a File changed watch; missing = the branch doesn't exist (yet),
 * error = the repo can't be read (not registered any more, folder gone, URL unreachable). */
export type RepoWatchState = "off" | "unset" | "pending" | "baseline" | "watching" | "changed" | "busy" | "missing" | "error";

/** GET /api/workflows/{id}/repo-watch: the state of each Repo changed node of a workflow. */
export interface RepoWatchStatus {
  node_id: string;
  state: RepoWatchState;
  watch_seconds: number;
  source: "local" | "remote";
  repo: string | null;
  /** The branch picked ("" = current branch for a local repo, default branch for a remote). */
  branch: string;
  label: string;
  /** A git check is running now. */
  checking?: boolean;
  warning?: string;
  last_checked_at?: string;
  next_check_at?: string;
  changed_at?: string;
  /** The commit the last check saw (the baseline). */
  sha?: string;
  resolved_branch?: string;
}

/** POST /api/workflows/validate/repo: can BRAIN2 read the repo, and its branches. */
export interface RepoValidation {
  ok: boolean;
  source: "local" | "remote";
  branches: string[];
  /** Current branch (local) or default branch (remote). */
  default: string;
  error: string | null;
  warning?: string;
  /** The repo registered from a picked folder. */
  repo?: { id: string; name: string; path: string };
}

/** POST /api/workflows/{id}/conditions/preview: IF conditions evaluated against the latest run. */
export interface ConditionPreview {
  run_id: string | null;
  run_started_at: string | null;
  /** What {{input}} was (the node's input in that run, or the output of the node connected into it). */
  input: string;
  /** null when it can't be decided (no condition, a bad pattern). */
  result: boolean | null;
  error: string | null;
  match?: "all" | "any";
  conditions: { left: string; op: string; right: string; result: boolean | null; error?: string; missing?: string[] }[];
}

/** The same endpoint for a CASE node: every case evaluated, the matched labels and the overall result. */
export interface CasePreview extends Omit<ConditionPreview, "match"> {
  match?: "all" | "any" | "first";
  cases?: (Omit<ConditionPreview, "run_id" | "run_started_at" | "input" | "match"> & {
    label: string;
    mode: "all" | "any";
    /** Not reached: an earlier case already matched ("first"). */
    skipped?: boolean;
  })[];
  matched?: string[];
  /** What {{node.<id>.case}} would be. */
  case?: string;
}

/** AGGREGATE TEXT inspector preview: the combined text built from the latest run (placeholders where a node didn't run). */
export interface AggregatePreview {
  run_id: string | null;
  run_started_at?: string | null;
  text: string;
  parts: { node_id: string; name: string; text: string; sample: boolean }[];
  error: string | null;
}

/** A global workflow variable (SET VARIABLE with the global scope), from GET /api/workflows/vars. */
export interface GlobalVar {
  name: string;
  value: string;
  set_at?: string;
  workflow_id?: string;
  workflow?: string;
  node_id?: string;
}
