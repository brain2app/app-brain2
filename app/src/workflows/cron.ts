// On Schedule: the recurrence widget (Google Calendar's "custom recurrence") as data, and its CRON expression.
// recurrenceToCron / cronToRecurrence are pure and mirror what backend/brain2/workflows/cron.py runs:
// 5 fields "minute hour day-of-month month day-of-week", weekday 0 = Sunday, "D#N" = Nth weekday D of the month,
// "DL" = last weekday D of the month.

export type Freq = "minute" | "hour" | "day" | "week" | "month";

export interface Recurrence {
  freq: Freq;
  /** Repeat every N <freq>. Weeks are always 1 (CRON can't skip weeks). */
  interval: number;
  /** Times of day, "HH:MM" (day, week and month). */
  times: string[];
  /** Minute past the hour (hour). */
  minute: number;
  /** Weekdays, 0 = Sunday … 6 = Saturday (week). */
  weekdays: number[];
  /** Month: on a day of the month, or on the Nth weekday. */
  monthly: "day" | "weekday";
  monthDay: number;
  /** 1…5, or -1 = the last one. */
  nth: number;
  nthWeekday: number;
}

export const FREQS: Freq[] = ["minute", "hour", "day", "week", "month"];
export const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const NTH_LABEL: Record<number, string> = { 1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth", [-1]: "last" };
/** Month steps that repeat evenly through the years. */
export const MONTH_STEPS = [1, 2, 3, 4, 6, 12];
export const MAX_INTERVAL: Record<Freq, number> = { minute: 59, hour: 23, day: 31, week: 1, month: 12 };

const WEEKDAY_NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *",
};

export function defaultRecurrence(patch: Partial<Recurrence> = {}): Recurrence {
  return { freq: "day", interval: 1, times: ["09:00"], minute: 0, weekdays: [1], monthly: "day", monthDay: 1, nth: 1, nthWeekday: 1, ...patch };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "9:5" / "09:05" → [9, 5]; null when it isn't a time of day. */
export function parseTime(t: string): [number, number] | null {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(t ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? [h, min] : null;
}

/** [1,2,3,4,5] → "1-5"; [1,3,5] → "1,3,5"; runs of 3 or more become ranges. */
export function compressList(values: number[]): string {
  const v = [...new Set(values)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < v.length; ) {
    let j = i;
    while (j + 1 < v.length && v[j + 1] === v[j] + 1) j++;
    if (j - i >= 2) out.push(`${v[i]}-${v[j]}`);
    else for (let k = i; k <= j; k++) out.push(String(v[k]));
    i = j + 1;
  }
  return out.join(",");
}

const step = (n: number) => (n <= 1 ? "*" : `*/${n}`);

/** The month field for "every N months", counted from the start month (so the start month is a run month). */
function monthField(n: number, startMonth?: number): string {
  if (n <= 1) return "*";
  const first = startMonth ? ((startMonth - 1) % n) + 1 : 1;
  return first === 1 ? `*/${n}` : `${first}/${n}`;
}

export type CronResult = { cron: string; error?: undefined } | { cron?: undefined; error: string };

/** The CRON expression of a recurrence, or why it can't be one. ``start`` (YYYY-MM-DD) anchors "every N months". */
export function recurrenceToCron(r: Recurrence, start?: string | null): CronResult {
  const n = Math.floor(Number(r.interval) || 1);
  if (n < 1 || n > MAX_INTERVAL[r.freq]) {
    if (r.freq === "week") return { error: "CRON can't skip weeks: repeat every week, or pick days in a monthly schedule" };
    return { error: `Repeat every 1 to ${MAX_INTERVAL[r.freq]} ${unit(r.freq, 2)}` };
  }
  if (r.freq === "minute") return { cron: `${step(n)} * * * *` };
  if (r.freq === "hour") {
    const m = Math.floor(Number(r.minute));
    if (!(m >= 0 && m <= 59)) return { error: "The minute past the hour must be 0 to 59" };
    return { cron: `${m} ${step(n)} * * *` };
  }
  const parsed = (r.times ?? []).map(parseTime);
  if (!parsed.length) return { error: "Add a time of day" };
  if (parsed.some((p) => p === null)) return { error: "Every time needs hours and minutes, like 09:30" };
  const pairs = new Set(parsed.map((p) => `${p![0]}:${p![1]}`));
  const hours = [...new Set(parsed.map((p) => p![0]))].sort((a, b) => a - b);
  const minutes = [...new Set(parsed.map((p) => p![1]))].sort((a, b) => a - b);
  if (hours.length * minutes.length !== pairs.size) {
    return { error: "One CRON expression can't hold these times: give every time the same minutes (e.g. 09:00 and 17:00), or type the CRON" };
  }
  const hm = `${minutes.join(",")} ${hours.join(",")}`;
  if (r.freq === "day") return { cron: `${hm} ${step(n)} * *` };
  if (r.freq === "week") {
    const days = [...new Set((r.weekdays ?? []).filter((d) => d >= 0 && d <= 6))];
    if (!days.length) return { error: "Pick at least one day of the week" };
    return { cron: `${hm} * * ${compressList(days)}` };
  }
  // month
  if (!MONTH_STEPS.includes(n)) return { error: `Every ${n} months doesn't repeat evenly through the year: use 1, 2, 3, 4, 6 or 12` };
  const sm = start && /^\d{4}-\d{2}-\d{2}$/.test(start) ? Number(start.slice(5, 7)) : undefined;
  const months = monthField(n, sm);
  if (r.monthly === "weekday") {
    const wd = Math.floor(Number(r.nthWeekday));
    if (!(wd >= 0 && wd <= 6)) return { error: "Pick a day of the week" };
    if (!(r.nth === -1 || (r.nth >= 1 && r.nth <= 5))) return { error: "Pick first, second, third, fourth, fifth or last" };
    return { cron: `${hm} * ${months} ${wd}${r.nth === -1 ? "L" : `#${r.nth}`}` };
  }
  const d = Math.floor(Number(r.monthDay));
  if (!(d >= 1 && d <= 31)) return { error: "The day of the month must be 1 to 31" };
  return { cron: `${hm} ${d} ${months} *` };
}

// ---------------------------------------------------------------- CRON → widget
function num(tok: string, lo: number, hi: number, names?: Record<string, number>): number | null {
  const t = tok.toUpperCase();
  if (names && t in names) return names[t];
  if (!/^\d+$/.test(t)) return null;
  const v = Number(t);
  return v >= lo && v <= hi ? v : null;
}

/** A field made of numbers, ranges and comma lists (no steps) → its values; null for anything else. */
function list(field: string, lo: number, hi: number, names?: Record<string, number>): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [a, b, ...rest] = part.split("-");
    if (rest.length) return null;
    const x = num(a, lo, hi, names);
    const y = b === undefined ? x : num(b, lo, hi, names);
    if (x === null || y === null || x > y) return null;
    for (let i = x; i <= y; i++) out.add(i);
  }
  return [...out].sort((p, q) => p - q);
}

/** "*" → 1, "*\/N" → N; null for anything else. */
function stepOf(field: string, max: number): number | null {
  if (field === "*" || field === "?") return 1;
  const m = /^\*\/(\d+)$/.exec(field);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= max ? n : null;
}

/** "*", "*\/N" or "a/N" (every N months from month a, N dividing 12) → N; null otherwise. */
function monthStepOf(field: string): number | null {
  const s = stepOf(field, 12);
  if (s !== null) return MONTH_STEPS.includes(s) ? s : null;
  const m = /^(\d{1,2})\/(\d+)$/.exec(field);
  if (!m) return null;
  const a = Number(m[1]);
  const n = Number(m[2]);
  return a >= 1 && a <= n && MONTH_STEPS.includes(n) ? n : null;
}

/** Normalized 5 fields of an expression (macros expanded); null when it hasn't 5 fields. */
export function cronFields(cron: string): string[] | null {
  let text = String(cron ?? "").trim().split(/\s+/).join(" ");
  text = MACROS[text.toLowerCase()] ?? text;
  const f = text.split(" ");
  return f.length === 5 && f.every(Boolean) ? f : null;
}

/** The widget settings that give this CRON expression, or null when the widget can't show it (type it instead). */
export function cronToRecurrence(cron: string): Recurrence | null {
  const f = cronFields(cron);
  if (!f) return null;
  const [mi, ho, dom, mon, dow] = f;
  const star = (x: string) => x === "*" || x === "?";
  // every N minutes
  if (ho === "*" && star(dom) && mon === "*" && star(dow)) {
    const n = stepOf(mi, 59);
    if (n !== null) return defaultRecurrence({ freq: "minute", interval: n });
    const m = num(mi, 0, 59);
    return m === null ? null : defaultRecurrence({ freq: "hour", interval: 1, minute: m });
  }
  // every N hours at minute M
  if (/^\*\/\d+$/.test(ho) && star(dom) && mon === "*" && star(dow)) {
    const n = stepOf(ho, 23);
    const m = num(mi, 0, 59);
    return n === null || m === null ? null : defaultRecurrence({ freq: "hour", interval: n, minute: m });
  }
  const mins = list(mi, 0, 59);
  const hours = list(ho, 0, 23);
  if (!mins || !hours) return null;
  const times = hours.flatMap((h) => mins.map((m) => `${pad(h)}:${pad(m)}`));
  // every N days
  if (mon === "*" && star(dow)) {
    const n = stepOf(dom, 31);
    if (n !== null) return defaultRecurrence({ freq: "day", interval: n, times });
  }
  // weekly on days
  if (star(dom) && mon === "*" && !star(dow)) {
    const days = list(dow, 0, 7, WEEKDAY_NAMES);
    if (days) return defaultRecurrence({ freq: "week", interval: 1, times, weekdays: [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b) });
  }
  // monthly
  const n = monthStepOf(mon);
  if (n === null) return null;
  if (star(dow) && !star(dom)) {
    const d = num(dom, 1, 31);
    return d === null ? null : defaultRecurrence({ freq: "month", interval: n, times, monthly: "day", monthDay: d });
  }
  if (star(dom)) {
    const m = /^([0-7]|[A-Za-z]{3})(?:#([1-5])|(L))$/.exec(dow);
    if (!m) return null;
    const wd = num(m[1], 0, 7, WEEKDAY_NAMES);
    if (wd === null) return null;
    return defaultRecurrence({ freq: "month", interval: n, times, monthly: "weekday", nthWeekday: wd % 7, nth: m[3] ? -1 : Number(m[2]) });
  }
  return null;
}

// ---------------------------------------------------------------- older data
/** The CRON of a node saved before CRON existed ({every, time, minutes}); null when CRON can't express it. */
export function legacyToCron(d: Record<string, unknown>): string | null {
  const every = (d.every as string) || "daily";
  if (every === "minutes") {
    const n = Math.max(1, Math.floor(Number(d.minutes) || 60));
    if (n === 60) return "0 * * * *";
    if (n === 1) return "* * * * *";
    return 60 % n === 0 ? `*/${n} * * * *` : null;
  }
  const t = parseTime(String(d.time || "09:00"));
  if (!t) return null;
  return `${t[1]} ${t[0]} * * ${every === "weekdays" ? "1-5" : "*"}`;
}

/** Minutes between runs of an older "every N minutes" node that no CRON expression can say (it keeps running as
 * an interval from its last run), else null. */
export function legacyIntervalMinutes(d: Record<string, unknown>): number | null {
  if ((typeof d.cron === "string" && d.cron.trim()) || d.every !== "minutes" || legacyToCron(d)) return null;
  return Math.max(1, Math.floor(Number(d.minutes) || 60));
}

/** The CRON expression a node runs (its own, else its converted older data); "" when there is none. */
export function nodeCron(d: Record<string, unknown>): string {
  if (typeof d.cron === "string" && d.cron.trim()) return d.cron.trim().split(/\s+/).join(" ");
  if (d.every === undefined && d.time === undefined && d.minutes === undefined) return "";
  return legacyToCron(d) ?? "";
}

/** The widget state of a node: its saved widget when it still gives the node's CRON, else read from the CRON. */
export function nodeRecurrence(d: Record<string, unknown>): Recurrence | null {
  const cron = nodeCron(d);
  const w = d.widget as Partial<Recurrence> | undefined;
  if (w && typeof w === "object" && FREQS.includes(w.freq as Freq)) {
    const rec = defaultRecurrence(w);
    const back = recurrenceToCron(rec, d.start as string | undefined);
    if (back.cron && (!cron || cronFields(back.cron)?.join(" ") === cronFields(cron)?.join(" "))) return rec;
  }
  if (cron) return cronToRecurrence(cron);
  if (d.every === "minutes") return defaultRecurrence({ freq: "minute", interval: Math.max(1, Math.min(59, Math.floor(Number(d.minutes) || 60))) });
  return null;
}

// ---------------------------------------------------------------- words
export function unit(f: Freq, n: number): string {
  const one = { minute: "minute", hour: "hour", day: "day", week: "week", month: "month" }[f];
  return n === 1 ? one : `${one}s`;
}

/** "09:00", "09:00 and 17:00", "08:00, 12:00 and 17:00". */
export function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function at(r: Recurrence): string {
  const ts = (r.times ?? []).map(parseTime).filter((p): p is [number, number] => !!p)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([h, m]) => `${pad(h)}:${pad(m)}`);
  return ts.length ? ` at ${joinWords([...new Set(ts)])}` : "";
}

/** "Every weekday at 08:30", "Every 2 hours at :15", "Monthly on the last Friday at 18:00"… */
export function describeRecurrence(r: Recurrence): string {
  const n = Math.max(1, Math.floor(Number(r.interval) || 1));
  switch (r.freq) {
    case "minute":
      return n === 1 ? "Every minute" : `Every ${n} minutes`;
    case "hour":
      return `${n === 1 ? "Every hour" : `Every ${n} hours`} at :${pad(Math.floor(Number(r.minute) || 0))}`;
    case "day":
      return `${n === 1 ? "Every day" : `Every ${n} days`}${at(r)}`;
    case "week": {
      const days = [...new Set(r.weekdays ?? [])].sort((a, b) => a - b);
      const key = days.join(",");
      if (key === "1,2,3,4,5") return `Every weekday${at(r)}`;
      if (key === "0,6") return `Every weekend${at(r)}`;
      if (days.length === 7) return `Every day${at(r)}`;
      if (days.length === 1) return `Every ${WEEKDAY_LONG[days[0]]}${at(r)}`;
      // Monday first, as calendars read
      const ordered = [...days.filter((d) => d !== 0), ...days.filter((d) => d === 0)];
      return `Weekly on ${joinWords(ordered.map((d) => WEEKDAY_SHORT[d]))}${at(r)}`;
    }
    case "month": {
      const head = n === 1 ? "Monthly" : n === 12 ? "Yearly" : `Every ${n} months`;
      const on = r.monthly === "weekday" ? `the ${NTH_LABEL[r.nth] ?? "first"} ${WEEKDAY_LONG[r.nthWeekday] ?? "Monday"}` : `day ${r.monthDay}`;
      return `${head} on ${on}${at(r)}`;
    }
  }
}

/** Something to know when CRON runs a recurrence slightly differently: the count restarts each hour / day / month. */
export function recurrenceNote(r: Recurrence): string | null {
  const n = Math.max(1, Math.floor(Number(r.interval) || 1));
  if (n === 1) return null;
  if (r.freq === "minute" && 60 % n) return `The count restarts every hour: runs at :00, then every ${n} minutes.`;
  if (r.freq === "hour" && 24 % n) return `The count restarts every day: runs at 00:${pad(Math.floor(Number(r.minute) || 0))}, then every ${n} hours.`;
  if (r.freq === "day") return `The count restarts every month: runs on day 1, then every ${n} days.`;
  return null;
}

/** What the canvas shows for an On Schedule node. */
export function scheduleSummary(d: Record<string, unknown>): string {
  const cron = nodeCron(d);
  if (!cron) {
    if (d.every === "minutes") return `Every ${Math.max(1, Math.floor(Number(d.minutes) || 60))} minutes`;
    return "Set a schedule";
  }
  const rec = nodeRecurrence(d);
  return rec ? describeRecurrence(rec) : `CRON ${cron}`;
}

/** "Mon, 8 Jun, 08:30" of an ISO time on a timezone (the computer's when tz is missing or unknown). */
export function formatRun(iso: string, tz?: string): string {
  const opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: tz || undefined }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat("en-GB", opts).format(new Date(iso));
  }
}

/** Today on a timezone, as YYYY-MM-DD. */
export function todayOn(tz?: string, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz || undefined }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  }
}
