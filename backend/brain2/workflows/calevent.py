"""Calendar event: the WHEN node (``trigger.calendar``) that starts a workflow for the events of a calendar.

Node data::

    {"title"?, "calendar_id": "<calendar id>" | "" (any calendar),
     "match": "any" | "event" | "slot",
     "event_id"?: "<event id>",                    # match = event (event_title / event_start: cached for the editor)
     "date"?: "YYYY-MM-DD", "hour"?: "HH:MM",      # match = slot (no date = every day)
     "run_at": "event" | "custom",
     "offset_minutes": -10,                        # run_at = event: minutes from the event's start (negative = before)
     "cron"?, "cron_manual"?, "widget"?, "clock_id"?}   # run_at = custom: the On Schedule widget's CRON on a clock

* ``match = any``: every event of the calendar triggers. ``event``: one picked event triggers. ``slot``: any event
  of the calendar happening at the date + hour (the hour ``[HH:MM, HH:MM + 1 h)`` overlaps the event) triggers.
* ``run_at = event``: the run starts at the event's start + ``offset_minutes``. All-day events have no time, so they
  never fire this way: they fire at a custom time only.
* ``run_at = custom``: the CRON expression is evaluated during the event's day (each day of an all-day event; the
  slot's date in slot mode) on the node's clock: every run of the CRON that day fires once for that event.
* Legacy nodes (``{calendar_id?, minutes_before}``, saved before this node had options) read as ``match = any``,
  ``run_at = event``, ``offset_minutes = -minutes_before`` (default 10 minutes before), so they keep working; their
  file is rewritten only when the user edits the node.
* Every fire has a dedupe key ``<workflow>:<node>:<event id>:<event start>`` (custom times add ``:<minute>``),
  kept in ``internal-workflows/state.json`` (``calendar``), so an event never fires twice, even across restarts.
* The trigger payload names the event: ``{{trigger.title}}``, ``.start``, ``.end``, ``.location``,
  ``.description``, ``.calendar``, ``.all_day``, ``.event_id``.

This module holds the pure rules; the WorkflowService reads the events and drives the fires.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone, tzinfo
from typing import Any

from . import cron as cronlib

ANY, EVENT, SLOT = "any", "event", "slot"
MATCHES = (ANY, EVENT, SLOT)
AT_EVENT, CUSTOM = "event", "custom"
RUN_ATS = (AT_EVENT, CUSTOM)
LEGACY_MINUTES_BEFORE = 10  # what a legacy node without minutes_before waited
MAX_OFFSET_MINUTES = 7 * 24 * 60
SLOT_LENGTH = timedelta(hours=1)
MAX_EVENT_DAYS = 366  # an all-day event longer than this is only read for its first year

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HOUR_RE = re.compile(r"^(\d{1,2})(?::(\d{1,2}))?$")


class CalendarTriggerError(ValueError):
    """The node's data can't be used (shown to the user on save)."""


@dataclass(frozen=True)
class CalSpec:
    """What a Calendar event node runs (see the module docstring)."""
    calendar_id: str | None
    match: str
    run_at: str
    offset: int  # minutes from the event's start; negative = before
    clock_id: str
    event_id: str = ""
    day: date | None = None  # slot date (None = every day)
    hour: tuple[int, int] | None = None  # slot time
    cron: str | None = None
    legacy: bool = False


def _str(v: Any) -> str:
    return v.strip() if isinstance(v, str) else ""


def is_legacy(data: dict[str, Any]) -> bool:
    """Saved before the node had match / run_at / offset options."""
    return not any(k in data for k in ("match", "run_at", "offset_minutes"))


def parse_hour(v: Any) -> tuple[int, int] | None:
    """``"9"`` / ``"09:30"`` / ``9`` -> ``(9, 30)``; None when it isn't a time of day."""
    if isinstance(v, bool):
        return None
    if isinstance(v, int):
        return (v, 0) if 0 <= v < 24 else None
    m = _HOUR_RE.match(_str(v))
    if not m:
        return None
    h, mi = int(m.group(1)), int(m.group(2) or 0)
    return (h, mi) if h < 24 and mi < 60 else None


def parse_day(v: Any) -> date | None:
    s = _str(v)
    if not _DATE_RE.match(s):
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def match_of(data: dict[str, Any]) -> str:
    m = _str(data.get("match")).lower()
    if m in MATCHES:
        return m
    if _str(data.get("event_id")):
        return EVENT
    if parse_hour(data.get("hour")) is not None:
        return SLOT
    return ANY


def run_at_of(data: dict[str, Any]) -> str:
    r = _str(data.get("run_at")).lower()
    if r in RUN_ATS:
        return r
    return CUSTOM if _str(data.get("cron")) else AT_EVENT


def _int(v: Any) -> int | None:
    if v is None or isinstance(v, bool) or v == "":
        return None
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return None


def offset_of(data: dict[str, Any]) -> int:
    """Minutes from the event's start (negative = before). Legacy ``minutes_before`` reads as before."""
    n = _int(data.get("offset_minutes"))
    if n is not None:
        return max(-MAX_OFFSET_MINUTES, min(MAX_OFFSET_MINUTES, n))
    if "offset_minutes" in data:
        return 0
    before = _int(data.get("minutes_before"))
    if before is None:
        return -LEGACY_MINUTES_BEFORE if is_legacy(data) else 0
    return -max(0, min(MAX_OFFSET_MINUTES, before))


def spec_of(data: dict[str, Any] | None) -> CalSpec | None:
    """The node's rules, or None while it can't fire (no event picked, no slot hour, no valid custom time)."""
    data = data or {}
    match, run_at = match_of(data), run_at_of(data)
    cron = None
    if run_at == CUSTOM:
        try:
            cron = cronlib.validate(_str(data.get("cron")))
        except cronlib.CronError:
            return None
    event_id = _str(data.get("event_id"))
    if match == EVENT and not event_id:
        return None
    hour = parse_hour(data.get("hour"))
    if match == SLOT and hour is None:
        return None
    return CalSpec(calendar_id=_str(data.get("calendar_id")) or None, match=match, run_at=run_at,
                   offset=offset_of(data), clock_id=cronlib.clock_of(data), event_id=event_id,
                   day=parse_day(data.get("date")) if match == SLOT else None, hour=hour if match == SLOT else None,
                   cron=cron, legacy=is_legacy(data))


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and clean the node's data in place (on save). A node that isn't set up yet is fine: it just waits.
    A legacy node is saved back untouched."""
    for k in ("calendar_id", "event_id", "event_title", "event_start", "match", "run_at", "cron", "clock_id", "date"):
        v = data.get(k)
        if v is not None and not isinstance(v, str):
            raise CalendarTriggerError(f"Invalid {k.replace('_', ' ')}")
    if "match" in data:
        m = _str(data["match"]).lower()
        if m not in MATCHES:
            raise CalendarTriggerError("Pick what triggers: any event, an event or a date + hour")
        data["match"] = m
    if "run_at" in data:
        r = _str(data["run_at"]).lower()
        if r not in RUN_ATS:
            raise CalendarTriggerError("The time to execute must be the event's time or a custom time")
        data["run_at"] = r
    for k in ("calendar_id", "event_id"):
        if k in data:
            data[k] = _str(data[k])
    if "date" in data:
        if _str(data["date"]) == "":
            data.pop("date")
        elif parse_day(data["date"]) is None:
            raise CalendarTriggerError("The date must be a day like 2026-01-31")
        else:
            data["date"] = _str(data["date"])
    if "hour" in data:
        raw = data["hour"]
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            data.pop("hour")
        else:
            h = parse_hour(raw)
            if h is None:
                raise CalendarTriggerError("The hour must be a time like 09:00")
            data["hour"] = f"{h[0]:02d}:{h[1]:02d}"
    if "offset_minutes" in data:
        raw = data["offset_minutes"]
        n = _int(raw)
        if n is None and raw not in (None, ""):
            raise CalendarTriggerError("The offset must be a number of minutes")
        n = n or 0
        if abs(n) > MAX_OFFSET_MINUTES:
            raise CalendarTriggerError("The offset can be at most 7 days (10080 minutes)")
        data["offset_minutes"] = n
        data.pop("minutes_before", None)  # the signed offset replaces the legacy field
    elif "minutes_before" in data and _int(data["minutes_before"]) is None and data["minutes_before"] not in (None, ""):
        raise CalendarTriggerError("The minutes before the event must be a number")
    raw_cron = _str(data.get("cron"))
    if raw_cron:
        try:
            data["cron"] = cronlib.validate(raw_cron)
        except cronlib.CronError as e:
            raise CalendarTriggerError(f"Custom time: {e}") from None
    elif "cron" in data:
        data.pop("cron")
    return data


# ---------------------------------------------------------------- events
def _parse(value: str) -> datetime:
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.astimezone()


def is_all_day(ev: dict[str, Any]) -> bool:
    return bool(ev.get("all_day")) or len(str(ev.get("start") or "")) <= 10


def bounds(ev: dict[str, Any], tz: tzinfo) -> tuple[datetime, datetime] | None:
    """``(start, end)`` of an event; all-day events go from local midnight to local midnight on ``tz``."""
    s, e = str(ev.get("start") or ""), str(ev.get("end") or "")
    try:
        if is_all_day(ev):
            d0 = date.fromisoformat(s[:10])
            d1 = date.fromisoformat(e[:10]) if e else d0 + timedelta(days=1)
            if d1 <= d0:
                d1 = d0 + timedelta(days=1)
            return (datetime(d0.year, d0.month, d0.day, tzinfo=tz), datetime(d1.year, d1.month, d1.day, tzinfo=tz))
        a = _parse(s)
        b = _parse(e) if e else a
        return a, max(a, b)
    except ValueError:
        return None


def event_days(ev: dict[str, Any], tz: tzinfo) -> list[date]:
    """The days an event belongs to on ``tz``: its start day, or every day of an all-day event."""
    b = bounds(ev, tz)
    if b is None:
        return []
    if not is_all_day(ev):
        return [b[0].astimezone(tz).date()]
    d0 = b[0].date()
    n = max(1, min(MAX_EVENT_DAYS, (b[1].date() - d0).days))
    return [d0 + timedelta(days=i) for i in range(n)]


def matches(spec: CalSpec, ev: dict[str, Any], tz: tzinfo) -> bool:
    """Does this event trigger the node? (The calendar is already filtered by the query.)"""
    if spec.calendar_id and ev.get("calendar_id") not in (None, spec.calendar_id):
        return False
    if spec.match == EVENT:
        return str(ev.get("id") or "") == spec.event_id
    if spec.match == SLOT:
        b = bounds(ev, tz)
        if b is None or spec.hour is None:
            return False
        s, e = b
        if e <= s:
            e = s + timedelta(minutes=1)  # a zero-length event happens at its start
        if spec.day is not None:
            days = [spec.day]
        else:
            first, last = s.astimezone(tz).date(), (e - timedelta(microseconds=1)).astimezone(tz).date()
            days = [first + timedelta(days=i) for i in range(min(MAX_EVENT_DAYS, (last - first).days + 1))]
        for d in days:
            a = datetime(d.year, d.month, d.day, spec.hour[0], spec.hour[1], tzinfo=tz)
            if s < a + SLOT_LENGTH and e > a:
                return True
        return False
    return True


def fire_times(spec: CalSpec, ev: dict[str, Any], tz: tzinfo, start: datetime, end: datetime,
               limit: int | None = None) -> list[tuple[datetime, str]]:
    """The fires of one (matching) event in ``[start, end)``: ``(time, dedupe key suffix)``, sorted."""
    b = bounds(ev, tz)
    if b is None:
        return []
    ev_key = f"{ev.get('id')}:{ev.get('start')}"
    if spec.run_at == AT_EVENT:
        if is_all_day(ev):
            return []  # all-day events have no time: they fire at a custom time only
        t = b[0] + timedelta(minutes=spec.offset)
        return [(t, ev_key)] if start <= t < end else []
    if not spec.cron:
        return []
    days = event_days(ev, tz)
    if spec.match == SLOT and spec.day is not None:
        days = [d for d in days if d == spec.day] or ([spec.day] if not is_all_day(ev) else [])
    out: list[tuple[datetime, str]] = []
    for d in days:
        d0 = datetime(d.year, d.month, d.day, tzinfo=tz)
        d1 = datetime.combine(d + timedelta(days=1), datetime.min.time(), tzinfo=tz)
        a, z = max(start, d0), min(end, d1)
        if a >= z:
            continue
        for t in cronlib.occurrences(spec.cron, a, z, tz=tz, limit=limit):
            minute = t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
            out.append((t, f"{ev_key}:{minute}"))
        if limit is not None and len(out) >= limit:
            break
    out.sort(key=lambda x: x[0])
    return out[:limit] if limit is not None else out


def query_range(spec: CalSpec, start: datetime, end: datetime) -> tuple[datetime, datetime]:
    """Events to read so every fire in ``[start, end)`` is found: the offset moves fires away from the event, and
    custom times happen during the event's day."""
    pad = timedelta(minutes=abs(spec.offset)) + timedelta(days=1, hours=14)  # a day plus the widest timezone gap
    return start - pad, end + pad


def payload(ev: dict[str, Any], calendar_name: str | None = None) -> tuple[str, dict[str, Any]]:
    """``(text, trigger data)`` of an event: the run's ``{{trigger}}`` and its ``{{trigger.<name>}}`` parts."""
    title = str(ev.get("title") or "") or "(no title)"
    start, end = str(ev.get("start") or ""), str(ev.get("end") or "")
    text = f"Event: {title}\nStarts: {start}\n" + (f"Ends: {end}\n" if end else "") \
        + ("All day\n" if is_all_day(ev) else "") \
        + (f"Where: {ev['location']}\n" if ev.get("location") else "") \
        + (f"Calendar: {calendar_name}\n" if calendar_name else "") \
        + (f"\n{ev['description']}" if ev.get("description") else "")
    data = {"title": title, "start": start, "end": end, "all_day": "yes" if is_all_day(ev) else "no",
            "location": str(ev.get("location") or ""), "description": str(ev.get("description") or ""),
            "calendar": calendar_name or "", "calendar_id": str(ev.get("calendar_id") or ""),
            "event_id": str(ev.get("id") or "")}
    return text, data


# ---------------------------------------------------------------- labels
def describe_offset(minutes: int) -> str:
    if minutes == 0:
        return "At the event's start"
    n = abs(minutes)
    amount = f"{n // 1440} d" if n % 1440 == 0 else f"{n // 60} h" if n % 60 == 0 else f"{n} min"
    return f"{amount} {'before' if minutes < 0 else 'after'} the event"


def run_label(spec: CalSpec, title: str | None = None) -> str:
    """The run's / planned entry's label: "10 min before “Standup”", "Daily at 08:00 on the day of “Standup”"."""
    name = f"“{title or 'event'}”"
    if spec.run_at == CUSTOM:
        return f"{cronlib.describe(spec.cron or '')} on the day of {name}"
    if spec.offset == 0:
        return f"Event: {title or 'event'}"
    return describe_offset(spec.offset).replace("the event", name)


def describe(data: dict[str, Any], calendar_name: str | None = None) -> str:
    """One line for the editor / monitor: what triggers and when."""
    m = match_of(data)
    cal = calendar_name or ("any calendar" if not _str(data.get("calendar_id")) else "a calendar")
    if m == EVENT:
        what = f"“{_str(data.get('event_title')) or 'an event'}”" if _str(data.get("event_id")) else "No event picked yet"
    elif m == SLOT:
        h = parse_hour(data.get("hour"))
        if h is None:
            what = "No hour picked yet"
        else:
            d = parse_day(data.get("date"))
            what = f"Events at {h[0]:02d}:{h[1]:02d}" + (f" on {d.isoformat()}" if d else " every day")
    else:
        what = "Every event"
    if run_at_of(data) == CUSTOM:
        raw = _str(data.get("cron"))
        when = f"custom time ({cronlib.describe(raw)})" if raw else "custom time (not set)"
    else:
        when = describe_offset(offset_of(data)).lower().replace("at the event's start", "at the event's time")
    return f"{what} · {cal} · {when}"
