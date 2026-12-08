"""The monitor: one registry of every schedule the workflows put on the clock.

It lives in ``<home>/internal-monitor/monitor.json``::

    {"version": 1, "schedules": [
        {"id": "<workflow id>:<node id>", "workflow_id", "node_id",
         "kind": "schedule" | "always" | "file" | "repo" | "calendar",
         "cron"?: "0 9 * * 1-5", "interval_seconds"?: 60, "window"?: {...}, "clock_id": "os", "enabled": true}]}

There is a single monitor; every WHEN node that runs on time registers one schedule entry:

==================  ==========  ===========================================================
node type           kind        timing
==================  ==========  ===========================================================
trigger.schedule    schedule    ``cron`` on ``clock_id`` (legacy "every N minutes" that CRON
                                can't express: ``interval_seconds``)
trigger.always      always      ``interval_seconds`` = pause between runs (default 60, min 5);
                                optional ``window`` {from, to, weekdays} on ``clock_id``
trigger.file        file        ``interval_seconds`` = watch time (default 60)
trigger.repo        repo        ``interval_seconds`` = watch time (default 60)
trigger.calendar    calendar    ``cron`` only when the time to execute is custom
                                (``run_at: custom``, calevent.py)
==================  ==========  ===========================================================

An entry's id is ``<workflow id>:<node id>``: the same key the scheduler uses for its fired state in
``internal-workflows/state.json``, which stays there (machine-local, never synced). ``enabled`` mirrors the
workflow's on/off switch.

The workflow files are the source of truth: the registry is kept in sync on create / update / delete /
duplicate and rebuilt from the workflows at startup, so a missing or unreadable ``monitor.json`` is simply
recreated (an unreadable one is kept as ``monitor.json.corrupt`` first). Writes are atomic (``.tmp`` +
``os.replace``) and only happen when something changed.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any, Iterable

from . import always as alwayslib
from . import calevent as calevlib
from . import cron as cronlib

DIR_NAME = "internal-monitor"
FILE_NAME = "monitor.json"
VERSION = 1
DEFAULT_WATCH_SECONDS = 60
MIN_INTERVAL_SECONDS = 5

# Node type -> schedule kind, for the WHEN nodes that run on time.
SCHEDULE_KINDS: dict[str, str] = {
    "trigger.schedule": "schedule",
    "trigger.always": "always",
    "trigger.file": "file",
    "trigger.repo": "repo",
    "trigger.calendar": "calendar",
}
KINDS = tuple(SCHEDULE_KINDS.values())


def _seconds(data: dict[str, Any], *keys: str, default: int = DEFAULT_WATCH_SECONDS) -> int:
    """The first readable positive number of seconds among ``keys`` (at least ``MIN_INTERVAL_SECONDS``)."""
    for k in keys:
        v = data.get(k)
        if v is None or isinstance(v, bool):
            continue
        try:
            n = int(float(v))
        except (TypeError, ValueError):
            continue
        if n > 0:
            return max(MIN_INTERVAL_SECONDS, n)
    return default


def _clock(data: dict[str, Any]) -> str:
    return cronlib.clock_of(data)


def entry_for(workflow: dict[str, Any], node: dict[str, Any]) -> dict[str, Any] | None:
    """The schedule entry a node registers, or None when the node doesn't run on time."""
    kind = SCHEDULE_KINDS.get(str(node.get("type") or ""))
    if kind is None or not node.get("id"):
        return None
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    e: dict[str, Any] = {"id": f"{workflow['id']}:{node['id']}", "workflow_id": workflow["id"], "node_id": node["id"],
                         "kind": kind}
    if kind == "schedule":
        spec = cronlib.schedule_spec(data)
        if spec is not None and spec.cron:
            e["cron"] = spec.cron
        elif spec is not None and spec.interval:
            e["interval_seconds"] = int(spec.interval) * 60
        if spec is not None and spec.start:
            e["start"] = spec.start.isoformat()
    elif kind == "always":
        # how long it pauses between runs; the window (if any) is counted on clock_id
        e["interval_seconds"] = alwayslib.pause_of(data)
        w = data.get("window")
        if alwayslib.window_of(data) is not None and isinstance(w, dict):
            e["window"] = {k: w[k] for k in ("from", "to", "weekdays") if k in w}
    elif kind in ("file", "repo"):
        e["interval_seconds"] = _seconds(data, "watch_seconds", "interval_seconds")
    elif kind == "calendar":
        raw = data.get("cron")
        if calevlib.run_at_of(data) == calevlib.CUSTOM and isinstance(raw, str) and raw.strip():
            try:
                e["cron"] = cronlib.validate(raw)
            except cronlib.CronError:
                pass
    e["clock_id"] = _clock(data)
    e["enabled"] = bool(workflow.get("enabled"))
    return e


def entries_for(workflow: dict[str, Any]) -> list[dict[str, Any]]:
    """Every schedule entry of one workflow, in node order."""
    out = []
    for n in workflow.get("nodes") or []:
        if isinstance(n, dict):
            e = entry_for(workflow, n)
            if e is not None:
                out.append(e)
    return out


class MonitorRegistry:
    """``monitor.json``: the schedule entries of every workflow (see the module docstring)."""

    def __init__(self, home: Path):
        self.root = Path(home) / DIR_NAME
        self.path = self.root / FILE_NAME
        self._lock = threading.RLock()
        self._entries: list[dict[str, Any]] | None = None  # loaded on first use

    # ------------------------------------------------------------ storage
    def _read(self) -> list[dict[str, Any]] | None:
        """The stored entries, or None when the file is missing or can't be read."""
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            self._set_aside()
            return None
        sched = raw.get("schedules") if isinstance(raw, dict) else None
        if not isinstance(sched, list):
            self._set_aside()
            return None
        return [e for e in sched if isinstance(e, dict) and e.get("workflow_id") and e.get("node_id")
                and e.get("kind") in KINDS]

    def _set_aside(self) -> None:
        try:
            os.replace(self.path, self.path.with_name(FILE_NAME + ".corrupt"))
        except OSError:
            pass

    def _write(self, entries: list[dict[str, Any]]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{FILE_NAME}.tmp")
        tmp.write_text(json.dumps({"version": VERSION, "schedules": entries}, indent=2, ensure_ascii=False) + "\n",
                       encoding="utf-8")
        os.replace(tmp, self.path)

    def _load(self) -> list[dict[str, Any]]:
        if self._entries is None:
            self._entries = self._read() or []
        return self._entries

    def _store(self, entries: list[dict[str, Any]], force: bool = False) -> bool:
        """Keep ``entries`` (in memory and on disk); True when something changed."""
        if not force and self._entries is not None and entries == self._entries and self.path.is_file():
            return False
        self._entries = entries
        try:
            self._write(entries)
        except OSError:
            pass  # the in-memory registry still drives the scheduler while this process runs
        return True

    # ------------------------------------------------------------ queries
    def list(self, workflow_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(e) for e in self._load() if workflow_id is None or e["workflow_id"] == workflow_id]

    def count(self, workflow_id: str) -> int:
        with self._lock:
            return sum(1 for e in self._load() if e["workflow_id"] == workflow_id)

    def counts(self) -> dict[str, int]:
        with self._lock:
            out: dict[str, int] = {}
            for e in self._load():
                out[e["workflow_id"]] = out.get(e["workflow_id"], 0) + 1
            return out

    # ------------------------------------------------------------ sync
    def sync(self, workflow: dict[str, Any]) -> list[dict[str, Any]]:
        """Replace one workflow's entries with what its nodes register now (created, updated, duplicated)."""
        fresh = entries_for(workflow)
        with self._lock:
            current = self._load()
            kept: list[dict[str, Any]] = []
            placed = False
            for e in current:
                if e["workflow_id"] == workflow["id"]:
                    if not placed:
                        kept.extend(fresh)  # stays where the workflow's entries were
                        placed = True
                    continue
                kept.append(e)
            if not placed:
                kept.extend(fresh)
            self._store(kept)
        return [dict(e) for e in fresh]

    def remove(self, workflow_id: str) -> int:
        """Drop every entry of a deleted workflow; how many were removed."""
        with self._lock:
            current = self._load()
            kept = [e for e in current if e["workflow_id"] != workflow_id]
            gone = len(current) - len(kept)
            if gone:
                self._store(kept)
            return gone

    def rebuild(self, workflows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        """Recompute the whole registry from the workflows (startup, missing or corrupt file, files changed
        outside the app). Writes only when the stored registry differs."""
        fresh: list[dict[str, Any]] = []
        for wf in workflows:
            if isinstance(wf, dict) and wf.get("id"):
                fresh.extend(entries_for(wf))
        with self._lock:
            if self._entries is None:
                stored = self._read()
                self._entries = stored if stored is not None else []
                self._store(fresh, force=stored is None or stored != fresh)
            else:
                self._store(fresh)
            return [dict(e) for e in fresh]
