"""CRON expressions for On Schedule triggers, evaluated on a clock's timezone.

Standard 5-field CRON: ``minute hour day-of-month month day-of-week``.

* every field accepts ``*``, numbers, ranges ``a-b``, steps ``*/n`` / ``a-b/n`` / ``a/n`` and comma lists;
* months accept ``JAN``..``DEC`` and weekdays ``SUN``..``SAT`` (case ignored); weekday ``0`` and ``7`` are Sunday;
* ``?`` is accepted as ``*`` in the day fields; macros ``@yearly`` (``@annually``), ``@monthly``, ``@weekly``,
  ``@daily`` (``@midnight``) and ``@hourly`` are accepted;
* when both day-of-month and day-of-week are restricted, a day matches if *either* does (classic cron);
* the day-of-week field also accepts ``D#N`` (the Nth weekday D of the month, N = 1..5, e.g. ``2#3`` = third
  Tuesday) and ``DL`` (the last weekday D of the month, e.g. ``5L`` = last Friday), as Quartz / croniter do.

Times are wall-clock times on the schedule's timezone (an IANA ``ZoneInfo`` or a fixed offset):

* a time skipped by a daylight-saving jump (e.g. 02:30 on the spring-forward night) runs once, right after the
  jump (the same instant as 03:30 in that zone), so a daily job is never lost;
* a time that happens twice (fall-back night) runs once, the first time, unless the hour field is ``*``: then
  both runs happen, as wall-clock-every-hour jobs expect.

``next_after(expr, dt)`` gives the first run strictly after ``dt``; ``occurrences(expr, start, end)`` gives every
run in ``[start, end)``. Both return aware datetimes on the schedule's timezone.

``schedule_spec(data)`` turns an On Schedule node's data into what the scheduler runs. Nodes store
``{cron, clock_id, start?, widget?, cron_manual?}`` (``start`` = first day, ``YYYY-MM-DD`` on the clock; ``widget`` =
the recurrence widget's choices, kept for the editor only; ``cron_manual`` = the user typed the CRON); nodes saved
before CRON existed store ``{every, time, minutes, clock}`` and are converted when read (the file is only
rewritten when the user saves the node):

* ``daily`` at ``HH:MM``     -> ``M H * * *``
* ``weekdays`` at ``HH:MM``  -> ``M H * * 1-5``
* every ``N`` minutes        -> ``*/N * * * *`` when 60 % N == 0 (``0 * * * *`` for 60); any other N stays an
  interval ("every N minutes from the last run"), because CRON can't express it.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone, tzinfo
from functools import lru_cache
from typing import Any

__all__ = ["CronError", "Cron", "parse", "validate", "next_after", "occurrences", "describe",
           "ScheduleSpec", "schedule_spec", "start_of", "start_instant", "OS_CLOCK"]

OS_CLOCK = "os"
MONTHS = {n: i for i, n in enumerate("JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(), start=1)}
WEEKDAYS = {n: i for i, n in enumerate("SUN MON TUE WED THU FRI SAT".split())}
MACROS = {"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
          "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *"}
# (name, low, high, names)
FIELDS = (("minute", 0, 59, None), ("hour", 0, 23, None), ("day of month", 1, 31, None),
          ("month", 1, 12, MONTHS), ("day of week", 0, 7, WEEKDAYS))
HORIZON_DAYS = 366 * 9  # long enough to reach any Feb 29 (2096 -> 2104 skips 2100)


class CronError(ValueError):
    """A CRON expression that can't be read (or can never run)."""


@dataclass(frozen=True)
class Cron:
    expr: str
    minutes: tuple[int, ...]
    hours: tuple[int, ...]
    doms: frozenset[int]
    months: frozenset[int]
    dows: frozenset[int]  # 0 = Sunday
    dom_star: bool
    dow_star: bool
    nth: frozenset[tuple[int, int]] = frozenset()  # (weekday, n): n = 1..5, or -1 for the last one in the month

    @property
    def every_hour(self) -> bool:
        return len(self.hours) == 24

    def day_matches(self, d: date) -> bool:
        if d.month not in self.months:
            return False
        dom_ok = d.day in self.doms
        wd = (d.weekday() + 1) % 7
        dow_ok = wd in self.dows or any(w == wd and _is_nth(d, n) for w, n in self.nth)
        if self.dom_star or self.dow_star:
            return dom_ok and dow_ok
        return dom_ok or dow_ok


def _is_nth(d: date, n: int) -> bool:
    """Is ``d`` the n-th (1..5) or the last (-1) of its weekday in its month?"""
    if n == -1:
        return (d + timedelta(days=7)).month != d.month
    return (d.day - 1) // 7 + 1 == n


def _nth_item(part: str) -> tuple[int, int] | None:
    """``D#N`` / ``DL`` of the day-of-week field as ``(weekday, n)``; None for any other item."""
    t = part.strip().upper()
    if "#" in t:
        d, _, n = t.partition("#")
        if not n.isdigit() or not 1 <= int(n) <= 5:
            raise CronError(f"“{part}”: the number after # must be 1 to 5 (the Nth weekday of the month)")
        return _value(d, "day of week", 0, 7, WEEKDAYS) % 7, int(n)
    if len(t) > 1 and t.endswith("L"):
        return _value(t[:-1], "day of week", 0, 7, WEEKDAYS) % 7, -1
    return None


def _value(tok: str, name: str, lo: int, hi: int, names: dict[str, int] | None) -> int:
    t = tok.strip().upper()
    if names and t in names:
        return names[t]
    if not t.isdigit():
        raise CronError(f"“{tok}” isn't a valid {name}")
    v = int(t)
    if not lo <= v <= hi:
        raise CronError(f"{name.capitalize()} must be between {lo} and {hi} (got {v})")
    return v


def _field(text: str, name: str, lo: int, hi: int, names: dict[str, int] | None) -> set[int]:
    out: set[int] = set()
    for part in text.split(","):
        if not part:
            raise CronError(f"Empty item in the {name} field")
        base, slash, step_s = part.partition("/")
        step = 1
        if slash:
            if not step_s.isdigit() or int(step_s) < 1:
                raise CronError(f"“{part}”: the step after / must be a whole number of 1 or more")
            step = int(step_s)
        if base in ("*", "?"):
            if base == "?" and name not in ("day of month", "day of week"):
                raise CronError("“?” is only allowed in the day fields")
            a, b = lo, hi
        elif "-" in base:
            sa, _, sb = base.partition("-")
            a, b = _value(sa, name, lo, hi, names), _value(sb, name, lo, hi, names)
            if a > b:
                raise CronError(f"“{part}”: a range must go from low to high")
        else:
            a = _value(base, name, lo, hi, names)
            b = hi if slash else a
        out.update(range(a, b + 1, step))
    return out


@lru_cache(maxsize=512)
def parse(expr: str) -> Cron:
    """Read a CRON expression (raises CronError with a readable message)."""
    if not isinstance(expr, str) or not expr.strip():
        raise CronError("Type a CRON expression")
    text = " ".join(expr.split())
    text = MACROS.get(text.lower(), text)
    parts = text.split(" ")
    if len(parts) != 5:
        raise CronError("A CRON expression has 5 fields: minute hour day-of-month month day-of-week")
    nth: set[tuple[int, int]] = set()
    plain: list[str] = []
    for item in parts[4].split(","):
        hit = _nth_item(item) if item else None
        if hit is None:
            plain.append(item)
        else:
            nth.add(hit)
    sets = [_field(p, n, lo, hi, names) for p, (n, lo, hi, names) in zip(parts[:4], FIELDS)]
    sets.append(_field(",".join(plain), *FIELDS[4]) if plain else set())
    dows = {0 if d == 7 else d for d in sets[4]}
    return Cron(expr=text, minutes=tuple(sorted(sets[0])), hours=tuple(sorted(sets[1])), doms=frozenset(sets[2]),
                months=frozenset(sets[3]), dows=frozenset(dows),
                dom_star=parts[2][:1] in ("*", "?"), dow_star=parts[4][:1] in ("*", "?") and not nth,
                nth=frozenset(nth))


def validate(expr: str) -> str:
    """The normalized expression; CronError if it can't be read or never runs (e.g. ``0 0 30 2 *``)."""
    c = parse(expr)
    if next_after(c, datetime(2000, 1, 1, tzinfo=timezone.utc)) is None:
        raise CronError("This schedule never happens (no month has that day)")
    return c.expr


def _cron(expr: str | Cron) -> Cron:
    return expr if isinstance(expr, Cron) else parse(expr)


def _day_instants(c: Cron, d: date, tz: tzinfo) -> list[datetime]:
    """Every run on the wall-clock day ``d`` in ``tz``, as UTC datetimes (sorted, unique)."""
    if not c.day_matches(d):
        return []
    out: set[datetime] = set()
    for h in c.hours:
        for m in c.minutes:
            wall = datetime(d.year, d.month, d.day, h, m)
            first = wall.replace(tzinfo=tz).astimezone(timezone.utc)
            out.add(first)  # a wall time skipped by a DST jump maps to right after the jump
            if c.every_hour and first.astimezone(tz).replace(tzinfo=None) == wall:
                second = wall.replace(tzinfo=tz, fold=1).astimezone(timezone.utc)
                if second != first:  # the wall time happens twice
                    out.add(second)
    return sorted(out)


def _tz_of(dt: datetime, tz: tzinfo | None) -> tzinfo:
    if dt.tzinfo is None:
        raise ValueError("CRON times need an aware datetime")
    return tz or dt.tzinfo


def next_after(expr: str | Cron, after: datetime, tz: tzinfo | None = None,
               horizon_days: int = HORIZON_DAYS) -> datetime | None:
    """The first run strictly after ``after`` (on ``tz``, default ``after``'s timezone); None if none in the horizon."""
    c = _cron(expr)
    z = _tz_of(after, tz)
    au = after.astimezone(timezone.utc)
    d = after.astimezone(z).date() - timedelta(days=1)
    found: list[datetime] = []
    for i in range(horizon_days + 2):
        day = d + timedelta(days=i)
        hits = [t for t in _day_instants(c, day, z) if t > au]
        if hits:
            found.extend(hits)
            # one more day: around DST changes a later wall day may hold an earlier instant
            found.extend(t for t in _day_instants(c, day + timedelta(days=1), z) if t > au)
            return min(found).astimezone(z)
    return None


def occurrences(expr: str | Cron, start: datetime, end: datetime, tz: tzinfo | None = None,
                limit: int | None = None) -> list[datetime]:
    """Every run in ``[start, end)`` on ``tz`` (default ``start``'s timezone), sorted; at most ``limit``."""
    c = _cron(expr)
    z = _tz_of(start, tz)
    su, eu = start.astimezone(timezone.utc), end.astimezone(timezone.utc)
    if eu <= su:
        return []
    first = start.astimezone(z).date() - timedelta(days=1)
    last = end.astimezone(z).date() + timedelta(days=1)
    out: list[datetime] = []
    day = first
    while day <= last:
        out.extend(t for t in _day_instants(c, day, z) if su <= t < eu)
        if limit is not None and len(out) > limit + 1440:  # a day of slack, then trim after sorting
            break
        day += timedelta(days=1)
    out = sorted(set(out))
    if limit is not None:
        out = out[:limit]
    return [t.astimezone(z) for t in out]


def describe(expr: str | Cron) -> str:
    """A short human label for common shapes; anything else reads ``CRON <expr>``."""
    try:
        c = _cron(expr)
    except CronError:
        return f"CRON {expr}"
    f = c.expr.split(" ")
    if f[2:] == ["*", "*", "*"] or f[2:] == ["*", "*", "1-5"]:
        if f[0].isdigit() and f[1].isdigit():
            kind = "Daily" if f[4] == "*" else "Weekdays"
            return f"{kind} at {int(f[1]):02d}:{int(f[0]):02d}"
        if f[1] == "*" and f[4] == "*":
            if f[0] == "*":
                return "Every minute"
            if f[0] == "0":
                return "Every hour"
            m = re.fullmatch(r"\*/(\d+)", f[0])
            if m and 60 % int(m.group(1)) == 0:
                return f"Every {int(m.group(1))} min"
    return f"CRON {c.expr}"


# ---------------------------------------------------------------- On Schedule node data
@dataclass(frozen=True)
class ScheduleSpec:
    """What an On Schedule node runs: a CRON expression, or (legacy only) an interval in minutes."""
    clock_id: str
    cron: str | None = None
    interval: int | None = None  # minutes; only for legacy "every N minutes" that CRON can't express
    legacy: bool = False  # converted from {every, time, minutes}
    start: date | None = None  # no run before this day (on the schedule's clock)

    @property
    def label(self) -> str:
        if self.cron:
            return describe(self.cron)
        return f"Every {self.interval} min"


def clock_of(data: dict[str, Any]) -> str:
    """The clock an On Schedule node uses (``clock_id``; older nodes stored ``clock``); "os" by default."""
    cid = data.get("clock_id") or data.get("clock") or OS_CLOCK
    return str(cid) if isinstance(cid, str) else OS_CLOCK


def start_of(data: dict[str, Any]) -> date | None:
    """The node's start day (``start``: ``YYYY-MM-DD`` on its clock); None when unset or unreadable."""
    raw = data.get("start")
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip()[:10])
    except ValueError:
        return None


def start_instant(start: date | None, tz: tzinfo) -> datetime | None:
    """Midnight of the start day on the schedule's timezone."""
    return None if start is None else datetime(start.year, start.month, start.day, tzinfo=tz)


def legacy_to_cron(data: dict[str, Any]) -> tuple[str | None, int | None]:
    """``(cron, interval_minutes)`` for pre-CRON data; ``(None, None)`` when the stored time can't be read."""
    every = data.get("every") or "daily"
    if every == "minutes":
        try:
            n = max(1, int(data.get("minutes") or 60))
        except (TypeError, ValueError):
            n = 60
        if n == 60:
            return "0 * * * *", None
        if n == 1:
            return "* * * * *", None
        if 60 % n == 0:
            return f"*/{n} * * * *", None
        return None, n
    hh, _, mm = str(data.get("time") or "09:00").partition(":")
    try:
        h, m = int(hh), int(mm or 0)
    except ValueError:
        return None, None
    if not (0 <= h < 24 and 0 <= m < 60):
        return None, None
    return f"{m} {h} * * {'1-5' if every == 'weekdays' else '*'}", None


def schedule_spec(data: dict[str, Any] | None) -> ScheduleSpec | None:
    """The schedule of an On Schedule node, or None when it can't run (unreadable CRON / time)."""
    data = data or {}
    clock = clock_of(data)
    start = start_of(data)
    raw = data.get("cron")
    if isinstance(raw, str) and raw.strip():
        try:
            return ScheduleSpec(clock_id=clock, cron=validate(raw), start=start)
        except CronError:
            return None
    cron, interval = legacy_to_cron(data)
    if cron:
        return ScheduleSpec(clock_id=clock, cron=cron, legacy=True, start=start)
    if interval:
        return ScheduleSpec(clock_id=clock, interval=interval, legacy=True, start=start)
    return None
