"""Always on: the WHEN node (``trigger.always``) that keeps a workflow running non-stop.

Node data::

    {"title"?, "pause_seconds": 60, "clock_id": "os",
     "window"?: {"from": "09:00", "to": "18:00", "weekdays": [1, 2, 3, 4, 5]}}

* When a run started by the node finishes, the next one starts ``pause_seconds`` later (default 60, at
  least 5). It never overlaps itself: nothing starts while a run of the workflow is still going.
* After ``ERRORS_BEFORE_BACKOFF`` failed runs in a row the pause doubles at every further failure, up to
  ``MAX_BACKOFF_SECONDS``; one good run resets it.
* The optional active window limits when runs start: from ``from`` to ``to`` (``HH:MM``; ``to`` earlier than
  ``from`` = overnight, ``to`` equal to ``from`` = the whole day) on the given weekdays (0 = Sunday, like CRON),
  counted on the node's clock (``clock_id``: "os" or a user clock). An overnight window belongs to the day it opens.

This module holds the pure rules (reading the data, the window, the back-off); the WorkflowService drives the loop.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any

DEFAULT_PAUSE_SECONDS = 60
MIN_PAUSE_SECONDS = 5
MAX_PAUSE_SECONDS = 7 * 24 * 3600
ERRORS_BEFORE_BACKOFF = 3
MAX_BACKOFF_SECONDS = 30 * 60
ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]
WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
_TIME_RE = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")


class AlwaysError(ValueError):
    """The node's data can't be used (shown to the user on save)."""


def pause_of(data: dict[str, Any]) -> int:
    """The pause between runs in seconds (``pause_seconds``; older drafts used ``interval_seconds``)."""
    for k in ("pause_seconds", "interval_seconds"):
        v = data.get(k)
        if v is None or isinstance(v, bool):
            continue
        try:
            n = int(float(v))
        except (TypeError, ValueError):
            continue
        return max(MIN_PAUSE_SECONDS, min(MAX_PAUSE_SECONDS, n))
    return DEFAULT_PAUSE_SECONDS


def parse_time(v: Any) -> int | None:
    """``"HH:MM"`` -> minutes after midnight, or None."""
    m = _TIME_RE.match(v.strip()) if isinstance(v, str) else None
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def window_of(data: dict[str, Any]) -> dict[str, Any] | None:
    """The node's active window, or None (always active). An unreadable window counts as none."""
    w = data.get("window")
    if not isinstance(w, dict) or w.get("enabled") is False:
        return None
    a, b = parse_time(w.get("from")), parse_time(w.get("to"))
    if a is None or b is None:
        return None
    days = w.get("weekdays")
    if not isinstance(days, list):
        days = ALL_DAYS
    days = sorted({int(d) % 7 for d in days if isinstance(d, (int, float)) and not isinstance(d, bool)})
    return {"from": a, "to": b, "weekdays": days}


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and tidy a node's data on save (raises AlwaysError for a window that can't work)."""
    d = data
    if "pause_seconds" in d or "interval_seconds" in d:
        raw = d.get("pause_seconds", d.get("interval_seconds"))
        try:
            n = int(float(raw))  # type: ignore[arg-type]
        except (TypeError, ValueError):
            raise AlwaysError("The pause between runs must be a number of seconds") from None
        d["pause_seconds"] = max(MIN_PAUSE_SECONDS, min(MAX_PAUSE_SECONDS, n))
        d.pop("interval_seconds", None)
    else:
        d["pause_seconds"] = DEFAULT_PAUSE_SECONDS
    cid = d.get("clock_id")
    d["clock_id"] = cid if isinstance(cid, str) and cid.strip() else "os"
    w = d.get("window")
    if w is None or w is False or (isinstance(w, dict) and w.get("enabled") is False):
        d.pop("window", None)
        return d
    if not isinstance(w, dict):
        raise AlwaysError("The active window can't be read")
    a, b = parse_time(w.get("from")), parse_time(w.get("to"))
    if a is None or b is None:
        raise AlwaysError("The active window needs a start and an end time like 09:00")
    days = w.get("weekdays", ALL_DAYS)
    if not isinstance(days, list) or not all(isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= 7 for x in days):
        raise AlwaysError("The active window's days must be weekdays 0 (Sunday) to 6 (Saturday)")
    days = sorted({x % 7 for x in days})
    if not days:
        raise AlwaysError("Pick at least one day for the active window")
    d["window"] = {"from": f"{a // 60:02d}:{a % 60:02d}", "to": f"{b // 60:02d}:{b % 60:02d}", "weekdays": days}
    return d


def _wd(dt: datetime) -> int:
    """CRON weekday: 0 = Sunday."""
    return (dt.weekday() + 1) % 7


def in_window(window: dict[str, Any] | None, local: datetime) -> bool:
    """Is ``local`` (a time on the window's clock) inside the window?"""
    if window is None:
        return True
    a, b, days = window["from"], window["to"], window["weekdays"]
    m = local.hour * 60 + local.minute
    today = _wd(local)
    if a == b:  # the whole day
        return today in days
    if a < b:
        return today in days and a <= m < b
    # overnight: the evening part belongs to today, the early part to yesterday
    return (m >= a and today in days) or (m < b and (today - 1) % 7 in days)


def next_opening(window: dict[str, Any] | None, local: datetime) -> datetime | None:
    """When the window opens next after ``local`` (same timezone), or None when it never does."""
    if window is None or not window["weekdays"]:
        return None
    a = window["from"]
    day0 = local.replace(hour=0, minute=0, second=0, microsecond=0)
    for i in range(8):
        day = day0 + timedelta(days=i)
        if _wd(day) not in window["weekdays"]:
            continue
        # built on the tz (not shifted from midnight) so a DST day gets the right offset
        at = datetime(day.year, day.month, day.day, a // 60, a % 60, tzinfo=local.tzinfo)
        if at > local:
            return at
    return None


def delay_after(pause: int, errors: int) -> int:
    """Seconds to wait before the next run after ``errors`` failed runs in a row (0 = the last run went well)."""
    if errors < ERRORS_BEFORE_BACKOFF:
        return pause
    return max(pause, min(MAX_BACKOFF_SECONDS, pause * 2 ** (errors - ERRORS_BEFORE_BACKOFF + 1)))


def _hm(m: int) -> str:
    return f"{m // 60:02d}:{m % 60:02d}"


def describe_days(days: list[int]) -> str:
    key = ",".join(map(str, days))
    if key == "0,1,2,3,4,5,6":
        return "every day"
    if key == "1,2,3,4,5":
        return "weekdays"
    if key == "0,6":
        return "weekends"
    return ", ".join(WEEKDAY_SHORT[d] for d in sorted(days, key=lambda d: (d + 6) % 7))


def describe_pause(seconds: int) -> str:
    if seconds % 3600 == 0:
        h = seconds // 3600
        return f"{h} h"
    if seconds % 60 == 0:
        return f"{seconds // 60} min"
    return f"{seconds} s"


def describe(data: dict[str, Any], clock_name: str | None = None) -> str:
    """"Always on · 60 s between runs · 09:00–18:00 weekdays (Tokyo)"."""
    out = f"Always on · {describe_pause(pause_of(data))} between runs"
    w = window_of(data)
    if w is not None:
        span = "all day" if w["from"] == w["to"] else f"{_hm(w['from'])}–{_hm(w['to'])}"
        out += f" · {span} {describe_days(w['weekdays'])}"
        if clock_name:
            out += f" ({clock_name})"
    return out
