// Layout helpers for the workflow monitor's day / week / month views: the visible range of days, the runs and
// planned runs turned into timed items, bucketed by day and laid out side by side when they overlap.
import type { WfPlanned, WfRunSummary } from "../lib/workflowTypes";

export type MonitorView = "day" | "week" | "month";
export const MONITOR_VIEWS: MonitorView[] = ["day", "week", "month"];
export const MONITOR_VIEW_KEY = "brain2.workflow.monitorView";

export const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
/** How long a planned run looks on the time grid (it has no length of its own). */
export const PLANNED_MS = 30 * MIN_MS;
/** The shortest a run looks on the time grid, so a 2-second run can still be clicked. */
export const MIN_VISUAL_MS = 20 * MIN_MS;
/** Repeats this close together are drawn as one band instead of one block per run. */
export const BAND_UNDER_MINUTES = 30;

export function loadMonitorView(): MonitorView {
  try {
    const v = localStorage.getItem(MONITOR_VIEW_KEY);
    return v === "week" || v === "month" ? v : "day";
  } catch {
    return "day";
  }
}
export function saveMonitorView(v: MonitorView) {
  try {
    localStorage.setItem(MONITOR_VIEW_KEY, v);
  } catch {
    /* private mode: the view just isn't remembered */
  }
}

// ---------------------------------------------------------------------------- days
const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseDay = (k: string) => {
  const [y, m, d] = k.split("-").map(Number);
  return new Date(y, m - 1, d);
};
export const shiftDay = (k: string, days: number) => {
  const d = parseDay(k);
  d.setDate(d.getDate() + days);
  return dayKey(d);
};
/** Monday of the week of ``k`` (weeks start on Monday, as in Calendars). */
export const weekStart = (k: string) => {
  const d = parseDay(k);
  return shiftDay(k, -((d.getDay() + 6) % 7));
};

/** The days a view shows around ``cursor`` (YYYY-MM-DD): one day, a Monday-to-Sunday week, or six full weeks
 * covering the month (42 days, the most the monitor API answers at once). */
export function viewRange(view: MonitorView, cursor: string): { start: string; end: string; days: string[] } {
  let start = cursor;
  let n = 1;
  if (view === "week") {
    start = weekStart(cursor);
    n = 7;
  } else if (view === "month") {
    const c = parseDay(cursor);
    start = weekStart(dayKey(new Date(c.getFullYear(), c.getMonth(), 1)));
    n = 42;
  }
  const days = Array.from({ length: n }, (_, i) => shiftDay(start, i));
  return { start, end: days[days.length - 1], days };
}

/** The cursor one step back (-1) or forward (+1): a day, a week or a month (to the 1st of that month). */
export function stepCursor(view: MonitorView, cursor: string, dir: -1 | 1): string {
  if (view === "day") return shiftDay(cursor, dir);
  if (view === "week") return shiftDay(cursor, 7 * dir);
  const c = parseDay(cursor);
  return dayKey(new Date(c.getFullYear(), c.getMonth() + dir, 1));
}

/** The heading of a view: the long day, the week's span, or the month. */
export function viewTitle(view: MonitorView, cursor: string, locale?: string): string {
  const c = parseDay(cursor);
  if (view === "day") return c.toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (view === "month") return c.toLocaleDateString(locale, { month: "long", year: "numeric" });
  const { start, end } = viewRange("week", cursor);
  const fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric" });
  return fmt.formatRange(parseDay(start), parseDay(end));
}

// ---------------------------------------------------------------------------- items
export interface MonItem {
  key: string;
  kind: "run" | "planned";
  workflowId: string;
  workflow: string;
  /** Epoch ms. ``end`` is the real end (now for a running run, the last repeat for a band). */
  start: number;
  end: number;
  /** End used to draw and lay out the item (at least ``MIN_VISUAL_MS`` / ``PLANNED_MS`` long). */
  visualEnd: number;
  status?: WfRunSummary["status"];
  run?: WfRunSummary;
  plan?: WfPlanned;
  /** Planned runs folded into one band (every ``every`` minutes, ``count`` runs). */
  band?: { every: number; count: number };
  /** Finished runs of one workflow drawn on top of each other on the time grid, folded into one block
   * (``runs`` oldest first; the item's ``run`` is the latest, ``status`` the worst). */
  group?: { count: number; failed: number; runs: WfRunSummary[] };
  /** Bands of several schedules that overlap, drawn as one block in a multi-day view (``stackBands``): too
   * narrow side by side, so they are listed in one band instead (each band, in start order). */
  stack?: MonItem[];
  /** Short detail for chips and blocks. */
  detail: string;
}

const t = (iso: string) => new Date(iso).getTime();

export function runItem(run: WfRunSummary, now: number): MonItem {
  const start = t(run.started_at);
  const end = run.finished_at ? Math.max(start, t(run.finished_at)) : run.status === "running" ? Math.max(start, now) : start;
  const via = run.trigger_node_name || run.trigger;
  return {
    key: `r:${run.id}`,
    kind: "run",
    workflowId: run.workflow_id,
    workflow: run.workflow,
    start,
    end,
    visualEnd: Math.max(end, start + MIN_VISUAL_MS),
    status: run.status,
    run,
    detail: via || "",
  };
}

/** Planned entries as items: a folded repeat spaced ``BAND_UNDER_MINUTES`` or more is unfolded into one item per
 * run (like Google Calendar shows an hourly event); a denser one stays one band from its first to its last run. */
export function plannedItems(p: WfPlanned, index: number): MonItem[] {
  const start = t(p.at);
  const base = { kind: "planned" as const, workflowId: p.workflow_id, workflow: p.workflow, plan: p, detail: p.node || p.label };
  const r = p.repeat;
  if (!r || r.count <= 1) return [{ ...base, key: `p:${index}`, start, end: start, visualEnd: start + PLANNED_MS }];
  const every = r.every ?? r.minutes;
  const last = r.until ? t(r.until) : start + every * MIN_MS * (r.count - 1);
  if (every >= BAND_UNDER_MINUTES && !r.until) {
    return Array.from({ length: r.count }, (_, i) => {
      const s = start + i * every * MIN_MS;
      return { ...base, key: `p:${index}:${i}`, start: s, end: s, visualEnd: s + PLANNED_MS };
    });
  }
  return [{ ...base, key: `p:${index}`, start, end: last, visualEnd: Math.max(last, start + PLANNED_MS), band: { every, count: r.count } }];
}

export function monitorItems(runs: WfRunSummary[], planned: WfPlanned[], now: number): MonItem[] {
  return [...runs.map((r) => runItem(r, now)), ...foldPlanned(planned.flatMap(plannedItems))].sort(byStart);
}

/** The most common gap (in whole minutes) between consecutive starts; ties go to the shortest. */
function usualGap(starts: number[]): number {
  const seen = new Map<number, number>();
  for (let i = 1; i < starts.length; i++) {
    const g = Math.max(1, Math.round((starts[i] - starts[i - 1]) / MIN_MS));
    seen.set(g, (seen.get(g) ?? 0) + 1);
  }
  let best = 0;
  let hits = -1;
  for (const [g, n] of seen) if (n > hits || (n === hits && g < best)) [best, hits] = [g, n];
  return best;
}

/** Single planned runs of one WHEN node that follow each other less than ``BAND_UNDER_MINUTES`` apart on the same
 * local day become one band, as the day answer's dense repeats do. Week / month answers only fold more than 24 runs
 * a day, so a schedule like every 10 minutes from 1 to 4 pm arrives as separate runs and would otherwise stack into
 * narrow side-by-side boxes. Bands, calendar events and spaced runs are kept as they are. */
export function foldPlanned(items: MonItem[]): MonItem[] {
  const out: MonItem[] = [];
  const chains = new Map<string, MonItem[]>();
  for (const it of items) {
    if (it.kind !== "planned" || it.band || it.plan?.kind === "calendar") {
      out.push(it);
      continue;
    }
    const k = `${it.workflowId}\u0000${it.plan?.node_id ?? ""}\u0000${dayKey(new Date(it.start))}`;
    chains.set(k, [...(chains.get(k) ?? []), it]);
  }
  const fold = (chain: MonItem[]) => {
    if (chain.length < 2) return void out.push(...chain);
    const first = chain[0];
    const start = first.start;
    const last = chain[chain.length - 1].start;
    const every = usualGap(chain.map((c) => c.start));
    const count = chain.length;
    const plan: WfPlanned = { ...first.plan!, repeat: { minutes: every, every, count, until: new Date(last).toISOString() } };
    out.push({ ...first, key: `${first.key}:band`, start, end: last, visualEnd: Math.max(last, start + PLANNED_MS), plan, band: { every, count } });
  };
  for (const list of chains.values()) {
    list.sort((a, b) => a.start - b.start);
    let chain: MonItem[] = [];
    for (const it of list) {
      if (chain.length && it.start - chain[chain.length - 1].start >= BAND_UNDER_MINUTES * MIN_MS) {
        fold(chain);
        chain = [];
      }
      chain.push(it);
    }
    fold(chain);
  }
  return out;
}

const byStart = (a: MonItem, b: MonItem) => a.start - b.start || b.visualEnd - a.visualEnd || a.key.localeCompare(b.key);

/** True when the item is on the local day ``k`` (it starts that day, or runs across it). */
export function onDay(it: MonItem, k: string): boolean {
  const d0 = parseDay(k).getTime();
  const d1 = parseDay(shiftDay(k, 1)).getTime();
  return it.start < d1 && (it.end > d0 || it.start >= d0);
}

/** Items grouped by day (each day sorted by start); an item crossing midnight is on each of its days. */
export function bucketByDay(items: MonItem[], days: string[]): Map<string, MonItem[]> {
  const out = new Map<string, MonItem[]>(days.map((d) => [d, []]));
  for (const it of [...items].sort(byStart)) for (const d of days) if (onDay(it, d)) out.get(d)!.push(it);
  return out;
}

/** Item counts per hour (0-23) of one day: what the time grid's density looks like. */
export function bucketByHour(items: MonItem[], k: string): number[] {
  const hours = new Array<number>(24).fill(0);
  const d0 = parseDay(k).getTime();
  for (const it of items) {
    if (!onDay(it, k)) continue;
    const h = Math.floor((Math.max(it.start, d0) - d0) / 3_600_000);
    hours[Math.min(23, Math.max(0, h))]++;
  }
  return hours;
}

/** Where an item sits in one day's column: ``top`` / ``height`` in hours from midnight (clipped to the day),
 * and its side-by-side ``col`` of ``cols`` when items overlap. ``inset`` (0..1) is the share of the column's width
 * left free on the left: an item over a band of dense planned runs is drawn on top of it, shifted right, so the
 * band keeps the full width (and its name) instead of splitting the column into narrow boxes. */
export interface Placed {
  item: MonItem;
  top: number;
  height: number;
  col: number;
  cols: number;
  inset: number;
  /** Where to draw it, as shares (0..1) of the day column's width. */
  left: number;
  width: number;
  /** A band with items drawn over its label: only its own strip of the band lane stays visible. */
  covered?: boolean;
  /** For a covered band: the share of its own width left visible (its label stays inside it). */
  free?: number;
  /** For a band: hours from its top to its label, moved below short items that sit on its top. */
  labelTop?: number;
}

/** The share of the column each band keeps visible beside the items drawn over it. */
export const BAND_INSET = 0.3;
/** The most of the column the band lane takes when several bands overlap, so items over them stay readable. */
export const BAND_LANE_MAX = 0.6;

/** How much of a band's top holds its label (name, span, count) on the time grid, in hours. */
export const BAND_LABEL_HOURS = 1;

/** The width of the band lane for ``cols`` bands side by side: one ``BAND_INSET`` strip each, at most
 * ``BAND_LANE_MAX`` in all. */
export const bandLane = (cols: number) => Math.min(BAND_LANE_MAX, BAND_INSET * Math.max(1, cols));

function layoutLane(mine: MonItem[], d0: number, d1: number): Placed[] {
  const out: Placed[] = [];
  let cluster: Placed[] = [];
  let clusterEnd = -Infinity;
  let colsEnd: number[] = [];
  const flush = () => {
    cluster.forEach((p) => (p.cols = colsEnd.length));
    cluster = [];
    colsEnd = [];
  };
  for (const it of mine) {
    const s = Math.max(it.start, d0);
    const e = Math.min(Math.max(it.visualEnd, s + MIN_MS), d1);
    if (cluster.length && s >= clusterEnd) flush();
    let col = colsEnd.findIndex((x) => x <= s);
    if (col === -1) {
      col = colsEnd.length;
      colsEnd.push(0);
    }
    colsEnd[col] = e;
    const p: Placed = { item: it, top: (s - d0) / 3_600_000, height: (e - s) / 3_600_000, col, cols: 1, inset: 0, left: 0, width: 1 };
    out.push(p);
    cluster.push(p);
    clusterEnd = Math.max(clusterEnd, e);
  }
  flush();
  return out;
}

const WORST: WfRunSummary["status"][] = ["error", "stopped", "done"];

/** Short finished runs of one workflow that would be drawn over each other in one day's column (a run shorter than
 * ``MIN_VISUAL_MS`` is drawn that long, so a run every minute makes dozens of slivers) become one item with a
 * count, as the month view groups them. Runs as long as their block, a running run and runs that don't touch keep
 * their own block. */
export function foldRuns(mine: MonItem[], d0: number, d1: number): MonItem[] {
  const out: MonItem[] = [];
  const lanes = new Map<string, MonItem[]>();
  for (const it of mine) {
    if (it.kind !== "run" || it.status === "running" || it.group || it.end - it.start >= MIN_VISUAL_MS) out.push(it);
    else lanes.set(it.workflowId, [...(lanes.get(it.workflowId) ?? []), it]);
  }
  const fold = (chain: MonItem[]) => {
    if (chain.length < 2) return void out.push(...chain);
    const runs = chain.map((c) => c.run!);
    const latest = chain.reduce((a, b) => (b.start >= a.start ? b : a));
    const status = WORST.find((s) => chain.some((c) => c.status === s)) ?? latest.status;
    const start = Math.min(...chain.map((c) => c.start));
    const end = Math.max(...chain.map((c) => c.end));
    out.push({
      ...latest, key: `g:${chain[0].key}`, start, end, visualEnd: Math.max(...chain.map((c) => c.visualEnd)), status,
      group: { count: chain.length, failed: chain.filter((c) => c.status === "error").length, runs },
    });
  };
  for (const list of lanes.values()) {
    list.sort(byStart);
    let chain: MonItem[] = [];
    let chainEnd = -Infinity;
    for (const it of list) {
      const s = Math.max(it.start, d0);
      if (chain.length && s >= chainEnd) {
        fold(chain);
        chain = [];
        chainEnd = -Infinity;
      }
      chain.push(it);
      chainEnd = Math.max(chainEnd, Math.min(Math.max(it.visualEnd, s + MIN_MS), d1));
    }
    fold(chain);
  }
  return out.sort(byStart);
}

/** Overlapping bands become one band that lists them (``stack``), spanning all of them; a band that overlaps no
 * other is kept as it is. For multi-day views, where a day column is too narrow for bands side by side. */
export function stackBands(bands: MonItem[]): MonItem[] {
  const out: MonItem[] = [];
  let cluster: MonItem[] = [];
  let end = -Infinity;
  const flush = () => {
    if (cluster.length === 1) out.push(cluster[0]);
    else if (cluster.length > 1) {
      const first = cluster[0];
      out.push({
        ...first, key: `s:${cluster.map((b) => b.key).join("+")}`, workflow: cluster.map((b) => b.workflow).join(", "),
        start: first.start, end: Math.max(...cluster.map((b) => b.end)), visualEnd: end, detail: "",
        band: { every: Math.min(...cluster.map((b) => b.band!.every)), count: cluster.reduce((n, b) => n + b.band!.count, 0) },
        stack: cluster,
      });
    }
    cluster = [];
    end = -Infinity;
  };
  for (const b of [...bands].sort(byStart)) {
    if (cluster.length && b.start >= end) flush();
    cluster.push(b);
    end = Math.max(end, b.visualEnd);
  }
  flush();
  return out;
}

/** Lays out one day's column. Bands (a long run of dense planned runs) form their own lane under the other items;
 * an item that overlaps a band gets ``inset`` = the band lane's width (``bandLane``) and is drawn over the bands'
 * right side. Bands over each other with items on them cascade: each keeps its own ``BAND_INSET`` strip of the
 * lane (its label stays there) and reaches under the items to the right edge, so no band is split into a sliver.
 * ``stack`` (multi-day views): overlapping bands are first merged into one band listing them (``stackBands``). */
export function layoutDayColumn(items: MonItem[], k: string, opts: { stack?: boolean } = {}): Placed[] {
  const d0 = parseDay(k).getTime();
  const d1 = parseDay(shiftDay(k, 1)).getTime();
  const mine = foldRuns(items.filter((it) => onDay(it, k)), d0, d1);
  const own = mine.filter((it) => it.band);
  const bands = layoutLane(opts.stack ? stackBands(own) : own, d0, d1);
  const rest = layoutLane(mine.filter((it) => !it.band), d0, d1);
  for (const p of rest) {
    const under = bands.filter((b) => p.top < b.top + b.height && b.top < p.top + p.height);
    if (under.length) p.inset = Math.max(...under.map((b) => bandLane(b.cols)));
  }
  // A band's label (BAND_LABEL_HOURS tall) keeps the band's width: it moves down below the items that sit on the
  // band's top (runs just before now, say). Only when the band has no free room left for it is the band squeezed
  // into its strip of the lane (``covered``), with the items drawn over the rest.
  for (const b of bands) {
    const over = rest.filter((p) => p.top < b.top + b.height && b.top < p.top + p.height);
    if (!over.length) continue;
    let at = b.top;
    for (let moved = true; moved; ) {
      moved = false;
      for (const p of over) {
        const end = p.top + p.height;
        if (p.top < at + BAND_LABEL_HOURS && end > at) {
          at = end;
          moved = true;
        }
      }
    }
    if (at + BAND_LABEL_HOURS <= b.top + b.height) {
      if (at > b.top) b.labelTop = at - b.top;
    } else b.covered = true;
  }
  for (const p of rest) {
    const share = (1 - p.inset) / p.cols;
    p.left = p.inset + p.col * share;
    p.width = share;
  }
  for (const b of bands) {
    if (b.covered) {
      const strip = bandLane(b.cols) / b.cols;
      b.left = b.col * strip;
      b.width = 1 - b.left;
      b.free = strip / b.width;
    } else {
      b.left = b.col / b.cols;
      b.width = 1 / b.cols;
    }
  }
  return [...bands, ...rest];
}

/** Runs that finished, failed and are going, and planned runs (a band counts each of its runs). */
export function monitorCounts(runs: WfRunSummary[], planned: WfPlanned[]) {
  return {
    ran: runs.filter((r) => r.status !== "running").length,
    failed: runs.filter((r) => r.status === "error").length,
    running: runs.filter((r) => r.status === "running").length,
    planned: planned.reduce((n, p) => n + (p.repeat?.count ?? 1), 0),
  };
}

/** The hour the time grid first scrolls to: two hours before now on a range with today, else an hour before
 * the first item, else 7 am. */
export function firstHour(items: MonItem[], days: string[], today: string, now: Date): number {
  if (days.includes(today)) return Math.max(0, now.getHours() - 2);
  const d0 = parseDay(days[0]).getTime();
  const d1 = parseDay(shiftDay(days[days.length - 1], 1)).getTime();
  let min = 24;
  for (const it of items) {
    if (it.start < d0 || it.start >= d1) continue;
    min = Math.min(min, new Date(it.start).getHours());
  }
  return min < 24 ? Math.max(0, min - 1) : 7;
}

/** A month cell's line: one item, or a workflow's many runs (or planned runs) of that day folded into one. */
export type MonthEntry =
  | { kind: "item"; key: string; item: MonItem; start: number }
  | { kind: "group"; key: string; of: "run" | "planned"; workflowId: string; workflow: string; start: number; count: number; failed: number;
      status?: WfRunSummary["status"]; items: MonItem[] };

/** For a month cell: a workflow's runs (and, apart, its planned runs) of one day become one entry when there are
 * ``min`` or more, so a schedule every few hours doesn't fill every cell. A group's status is the worst of its runs. */
export function monthEntries(dayItems: MonItem[], min = 3): MonthEntry[] {
  const groups = new Map<string, MonItem[]>();
  for (const it of dayItems) {
    const k = `${it.kind}:${it.workflowId}`;
    groups.set(k, [...(groups.get(k) ?? []), it]);
  }
  const out: MonthEntry[] = [];
  for (const [k, list] of groups) {
    const runs = list.reduce((n, it) => n + (it.band?.count ?? 1), 0);
    if (runs < min || list.length === 1 && !list[0].band) {
      for (const it of list) out.push({ kind: "item", key: it.key, item: it, start: it.start });
      continue;
    }
    const first = list[0];
    const has = (s: WfRunSummary["status"]) => list.some((it) => it.status === s);
    out.push({
      kind: "group", key: `g:${k}`, of: first.kind, workflowId: first.workflowId, workflow: first.workflow, start: Math.min(...list.map((i) => i.start)),
      count: runs, failed: list.filter((it) => it.status === "error").length,
      status: first.kind === "run" ? (has("running") ? "running" : has("error") ? "error" : has("done") ? "done" : "stopped") : undefined,
      items: list,
    });
  }
  return out.sort((a, b) => a.start - b.start || a.key.localeCompare(b.key));
}

/** Took "1 h 5 min" / "3 min 2 s" / "4 s" from start to finish. */
export function tookLabel(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
  return `${Math.floor(s / 3600)} h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)} min` : ""}`;
}
