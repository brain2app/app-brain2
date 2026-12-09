"""Clocks: the computer's own clock plus clocks the user creates in other timezones.

User clocks live in ``settings.json`` under the ``clocks`` key::

    "clocks": [{"id": "c1a2b3c4", "name": "Tokyo", "tz": "Asia/Tokyo"}]

``tz`` is an IANA timezone name, validated with ``zoneinfo`` (the ``tzdata`` package provides the database
where the OS has none, e.g. Windows). The built-in ``os`` clock is the computer's local timezone; it is always
listed first and can't be renamed or deleted. Settings files without the key simply have no user clocks, and
entries that can't be read (unknown timezone, missing fields) are skipped, never rewritten.

``now(clock_id)`` is what the scheduler and the monitor use: an aware datetime in that clock's timezone.
An unknown clock id falls back to the OS clock (``resolve`` tells the caller, so a run can carry a warning).
"""

from __future__ import annotations

import os
import re
import threading
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

OS_CLOCK = "os"
OS_ALIASES = ("os", "local", "")
SETTINGS_KEY = "clocks"
MAX_NAME = 60
ID_RE = re.compile(r"[\w-]{1,40}")


class ClockError(Exception):
    status = 400


class ClockNotFound(ClockError):
    status = 404


def zone(tz: str) -> ZoneInfo:
    """The ZoneInfo for an IANA name, or ClockError."""
    name = (tz or "").strip()
    if not name or name.startswith(("/", ".")) or ".." in name:
        raise ClockError(f"Unknown timezone: {tz!r}")
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise ClockError(f"Unknown timezone: {tz!r}") from None


def os_timezone_name() -> str:
    """The computer's IANA timezone name when it can be found, else its abbreviation (e.g. "CET")."""
    env = (os.environ.get("TZ") or "").lstrip(":").strip()
    if env:
        try:
            ZoneInfo(env)
            return env
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
    for path in ("/etc/localtime",):
        try:
            target = str(Path(path).resolve())
        except OSError:
            continue
        m = re.search(r"zoneinfo/(.+)$", target)
        if m:
            try:
                ZoneInfo(m.group(1))
                return m.group(1)
            except (ZoneInfoNotFoundError, ValueError, OSError):
                pass
    try:
        name = Path("/etc/timezone").read_text("utf-8").strip()
        if name:
            ZoneInfo(name)
            return name
    except (OSError, ZoneInfoNotFoundError, ValueError):
        pass
    return datetime.now().astimezone().tzname() or "Local"


def format_offset(dt: datetime) -> str:
    off = dt.utcoffset() or timedelta(0)
    minutes = int(off.total_seconds() // 60)
    sign = "+" if minutes >= 0 else "-"
    minutes = abs(minutes)
    return f"UTC{sign}{minutes // 60:02d}:{minutes % 60:02d}"


class ClockService:
    """CRUD over the ``clocks`` settings key, plus ``now()`` for any clock.

    ``usage(clock_id)`` (wired by the app) returns the names of the workflows whose schedules use a clock;
    deleting a clock that is in use is refused. ``base`` is the computer's clock (tests replace it)."""

    def __init__(self, db, publish: Callable[[dict], None] | None = None, *,
                 usage: Callable[[str], list[str]] | None = None,
                 base: Callable[[], datetime] | None = None):
        self.db = db
        self.publish = publish or (lambda _e: None)
        self.usage = usage
        self.base = base or (lambda: datetime.now().astimezone())
        self._lock = threading.Lock()

    # ------------------------------------------------------------ storage
    def _stored(self) -> list[dict[str, Any]]:
        raw = self.db.get_settings().get(SETTINGS_KEY)
        return list(raw) if isinstance(raw, list) else []  # unreadable entries are kept as they are

    def _user_clocks(self) -> list[dict[str, str]]:
        out = []
        for c in self._stored():
            if not isinstance(c, dict):
                continue
            cid, name, tz = c.get("id"), c.get("name"), c.get("tz")
            if not (isinstance(cid, str) and ID_RE.fullmatch(cid) and cid not in OS_ALIASES):
                continue
            if not isinstance(tz, str):
                continue
            try:
                zone(tz)
            except ClockError:
                continue
            out.append({"id": cid, "name": str(name or tz), "tz": tz})
        return out

    def _save(self, clocks: list[dict[str, Any]]) -> None:
        self.db.update_settings({SETTINGS_KEY: clocks})
        self.publish({"type": "clocks.changed"})

    # ------------------------------------------------------------ reading
    def tz_of(self, clock_id: str | None) -> str | None:
        """The IANA name of a user clock, or None for the OS clock / an unknown id."""
        if (clock_id or "") in OS_ALIASES:
            return None
        return next((c["tz"] for c in self._user_clocks() if c["id"] == clock_id), None)

    def resolve(self, clock_id: str | None) -> tuple[dict[str, str] | None, bool]:
        """``(user clock or None for the OS clock, known)``; ``known`` is False when the id doesn't exist."""
        if (clock_id or "") in OS_ALIASES:
            return None, True
        c = next((c for c in self._user_clocks() if c["id"] == clock_id), None)
        return c, c is not None

    def now(self, clock_id: str | None = None, base: datetime | None = None) -> datetime:
        """The current time on a clock; an unknown clock id gives the OS clock."""
        b = base or self.base()
        c, _ = self.resolve(clock_id)
        return b.astimezone(ZoneInfo(c["tz"])) if c else b

    def name_of(self, clock_id: str | None) -> str:
        c, known = self.resolve(clock_id)
        return c["name"] if c else ("OS clock" if known else str(clock_id))

    def _describe(self, c: dict[str, str], builtin: bool, b: datetime) -> dict[str, Any]:
        t = b if builtin else b.astimezone(ZoneInfo(c["tz"]))
        return {**c, "builtin": builtin, "offset": format_offset(t),
                "offset_minutes": int((t.utcoffset() or timedelta(0)).total_seconds() // 60),
                "now": t.isoformat(timespec="seconds"), "time": t.strftime("%H:%M"), "date": t.strftime("%Y-%m-%d")}

    def list(self) -> list[dict[str, Any]]:
        b = self.base()
        os_clock = {"id": OS_CLOCK, "name": "OS clock", "tz": os_timezone_name()}
        return [self._describe(os_clock, True, b)] + [self._describe(c, False, b) for c in self._user_clocks()]

    def get(self, clock_id: str) -> dict[str, Any]:
        c = next((c for c in self.list() if c["id"] == clock_id), None)
        if c is None:
            raise ClockNotFound("Clock not found")
        return c

    @staticmethod
    def timezones() -> list[dict[str, Any]]:
        """Every IANA timezone with its current UTC offset, sorted by name."""
        now = datetime.now().astimezone()
        out = []
        for name in sorted(available_timezones()):
            if name.startswith(("posix/", "right/", "Etc/")) or name in ("localtime", "Factory"):
                continue
            if "/" not in name and name != "UTC":
                continue  # legacy aliases (EST, GB, Japan...)
            try:
                t = now.astimezone(ZoneInfo(name))
            except (ZoneInfoNotFoundError, ValueError, OSError):
                continue
            out.append({"tz": name, "offset": format_offset(t),
                        "offset_minutes": int((t.utcoffset() or timedelta(0)).total_seconds() // 60)})
        return out

    # ------------------------------------------------------------ writing
    @staticmethod
    def _clean_name(name: Any) -> str:
        n = " ".join(str(name or "").split())
        if not n:
            raise ClockError("Give the clock a name")
        if len(n) > MAX_NAME:
            raise ClockError(f"Clock names are at most {MAX_NAME} characters")
        return n

    def create(self, name: Any, tz: Any) -> dict[str, Any]:
        tz = str(tz or "").strip()
        zone(tz)
        clean = self._clean_name(name)
        with self._lock:
            stored = self._stored()
            cid = uuid.uuid4().hex[:8]
            stored.append({"id": cid, "name": clean, "tz": tz})
            self._save(stored)
        return self.get(cid)

    def ensure(self, clock_id: Any, name: Any, tz: Any) -> bool:
        """Add a user clock with this exact id (one that came from another computer) unless a clock with that
        id is already here; an existing clock is never changed. True when it was added. ClockError when the
        id, name or timezone can't be used."""
        cid = str(clock_id or "")
        if cid in OS_ALIASES or not ID_RE.fullmatch(cid):
            raise ClockError(f"Unusable clock id: {clock_id!r}")
        tz = str(tz or "").strip()
        zone(tz)
        clean = self._clean_name(name or tz)
        with self._lock:
            stored = self._stored()
            if any(isinstance(c, dict) and c.get("id") == cid for c in stored):
                return False
            stored.append({"id": cid, "name": clean, "tz": tz})
            self._save(stored)
        return True

    def update(self, clock_id: str, name: Any = None, tz: Any = None) -> dict[str, Any]:
        if (clock_id or "") in OS_ALIASES:
            raise ClockError("The OS clock follows the computer's timezone and can't be changed")
        with self._lock:
            stored = self._stored()
            c = next((c for c in stored if isinstance(c, dict) and c.get("id") == clock_id), None)
            if c is None:
                raise ClockNotFound("Clock not found")
            if name is not None:
                c["name"] = self._clean_name(name)
            if tz is not None:
                tz = str(tz).strip()
                zone(tz)
                c["tz"] = tz
            self._save(stored)
        return self.get(clock_id)

    def delete(self, clock_id: str) -> None:
        if (clock_id or "") in OS_ALIASES:
            raise ClockError("The OS clock can't be deleted")
        with self._lock:
            stored = self._stored()
            c = next((c for c in stored if isinstance(c, dict) and c.get("id") == clock_id), None)
            if c is None:
                raise ClockNotFound("Clock not found")
            used = self.usage(clock_id) if self.usage else []
            if used:
                names = ", ".join(f"“{n}”" for n in used)
                raise ClockError(f"“{c.get('name') or clock_id}” is used by the schedule of {names}. "
                                 "Change those schedules to another clock first.")
            self._save([x for x in stored if not (isinstance(x, dict) and x.get("id") == clock_id)])
