"""Monitor schedules on ``brain2-monitor/main``: one monitor with all its schedules, plus the clocks they use.

``monitor.json``::

    {"format": "brain2-monitor", "version": 1,
     "schedules": {"<workflow id>:<node id>": {<the registry entry: id, workflow_id, node_id, kind, cron?,
                                                interval_seconds?, window?, start?, clock_id, enabled>}},
     "clocks":    {"<clock id>": {"name": "Tokyo", "tz": "Asia/Tokyo"}}}

Schedules and clocks are keyed by id so two computers changing different schedules merge key by key.
``clocks`` only lists the user clocks the schedules use (the OS clock is each computer's own).

The workflow files stay the source of truth: the monitor's registry (``internal-monitor/monitor.json``,
see :mod:`brain2.workflows.monitor`) is always rebuilt from the workflows here. So:

- an export only pushes what changed *on this computer* since its last export (a schedule added, changed or
  removed here). A schedule that didn't change here keeps whatever the synced file says, so a computer whose
  workflows are behind never reverts a newer schedule another computer pushed;
- an import adds the clocks the schedules need (never changing a clock that is already here) and merges the
  schedules whose workflows exist here (their workflow files bring them; the registry is refreshed). Schedules
  whose workflow hasn't arrived yet stay *pending* in the synced file, and are kept by the next exports, until
  the workflows sync brings the workflow (the workflows import rebuilds the registry). Syncing the monitor
  before or after the workflows gives the same result.

What a computer did with its schedules (``internal-workflows/state.json``: last fires, watch baselines) is
machine-local and never exported.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .item_state import SyncedItems, dump_json, read_json, write_if_changed
from .modules import MergeConflict, ModuleImportError, merge_json

FILE = "monitor.json"
FORMAT = "brain2-monitor"
VERSION = 1


class MonitorModule:
    id = "monitor"
    label = "Monitor schedules"

    def __init__(self, workflows, clocks=None, state_path: Path | None = None):
        """``workflows`` is the :class:`~brain2.workflows.service.WorkflowService` (it owns the registry);
        ``clocks`` the :class:`~brain2.workflows.clocks.ClockService` (None: clocks are not synced)."""
        self.wfs = workflows
        self.clocks = clocks if clocks is not None else getattr(workflows, "clocks", None)
        self.items = SyncedItems(state_path)

    # ---------------------------------------------------------------- local state
    def _local(self) -> dict[str, dict[str, Any]]:
        """The registry's entries now, by id (rebuilt first if the workflow files changed on disk)."""
        self.wfs.refresh_registry()
        return {e["id"]: e for e in self.wfs.registry.list()}

    def _local_workflows(self) -> set[str]:
        return {w["id"] for w in self.wfs._workflows()}  # noqa: SLF001

    def _clock(self, clock_id: str) -> dict[str, str] | None:
        if self.clocks is None:
            return None
        c, _known = self.clocks.resolve(clock_id)
        return {"name": c["name"], "tz": c["tz"]} if c else None

    @staticmethod
    def _is_os_clock(clock_id: Any) -> bool:
        from ..workflows.clocks import OS_ALIASES

        return (clock_id or "") in OS_ALIASES

    # ---------------------------------------------------------------- export
    def export_to(self, folder: Path) -> None:
        folder = Path(folder)
        current = read_json(folder / FILE)
        if not isinstance(current, dict) or current.get("format") != FORMAT:
            current = {}
        cur_sched = current.get("schedules") if isinstance(current.get("schedules"), dict) else {}
        cur_clocks = current.get("clocks") if isinstance(current.get("clocks"), dict) else {}

        record = self.items.load()
        last = record.get("local") if isinstance(record.get("local"), dict) else {}
        local = self._local()

        schedules: dict[str, Any] = {}
        for sid in sorted(set(local) | set(last) | set(cur_sched)):
            # changed here since the last export: this computer's version (None = removed here);
            # unchanged here: what the synced file says (a newer schedule, or one still pending here)
            value = local.get(sid) if local.get(sid) != last.get(sid) else cur_sched.get(sid)
            if value is not None:
                schedules[sid] = value

        clocks: dict[str, Any] = {}
        for e in schedules.values():
            cid = e.get("clock_id") if isinstance(e, dict) else None
            if not isinstance(cid, str) or self._is_os_clock(cid) or cid in clocks:
                continue
            found = self._clock(cid) or (cur_clocks.get(cid) if isinstance(cur_clocks.get(cid), dict) else None)
            if found:
                clocks[cid] = found

        write_if_changed(folder / FILE, dump_json({"format": FORMAT, "version": VERSION,
                                                   "schedules": schedules, "clocks": clocks}))
        self.items.save({**record, "local": local})

    # ---------------------------------------------------------------- merge (git couldn't, line by line)
    def merge(self, path: str, base: bytes | None, ours: bytes | None, theirs: bytes | None) -> bytes | None:
        if path != FILE or ours is None or theirs is None:
            return None
        try:
            b, o, t = (json.loads(x) if x else {} for x in (base, ours, theirs))
            if not all(isinstance(d, dict) for d in (b, o, t)):
                return None
            return dump_json(merge_json(b, o, t)).encode("utf-8")
        except (ValueError, MergeConflict):
            return None

    # ---------------------------------------------------------------- import
    @staticmethod
    def _read(folder: Path) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]] | None:
        from ..workflows.monitor import KINDS
        from ..workflows.service import WF_ID_RE

        path = Path(folder) / FILE
        if not path.exists():
            return None
        doc = read_json(path)
        schedules = doc.get("schedules") if isinstance(doc, dict) else None
        clocks = (doc.get("clocks") or {}) if isinstance(doc, dict) else None
        if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(schedules, dict) \
                or not isinstance(clocks, dict):
            raise ModuleImportError(f"{FILE} in the backup is not a BRAIN2 Monitor file")
        if isinstance(doc.get("version"), int) and doc["version"] > VERSION:
            raise ModuleImportError(f"{FILE} was written by a newer BRAIN2: update this one to sync the Monitor")
        for sid, e in schedules.items():
            if (not isinstance(e, dict) or e.get("kind") not in KINDS
                    or not WF_ID_RE.fullmatch(str(e.get("workflow_id") or "")) or not e.get("node_id")
                    or sid != f"{e['workflow_id']}:{e['node_id']}" or e.get("id", sid) != sid):
                raise ModuleImportError(f"{FILE} in the backup has a schedule that can't be read ({sid})")
        for cid, c in clocks.items():
            if not isinstance(c, dict) or not isinstance(c.get("tz"), str):
                raise ModuleImportError(f"{FILE} in the backup has a clock that can't be read ({cid})")
        return schedules, clocks

    def pending(self) -> list[dict[str, Any]]:
        """The synced schedules whose workflow isn't on this computer (yet)."""
        record = self.items.load()
        synced = record.get("file") if isinstance(record.get("file"), dict) else {}
        here = self._local_workflows()
        return [e for _sid, e in sorted(synced.items()) if isinstance(e, dict) and e.get("workflow_id") not in here]

    def import_from(self, folder: Path) -> dict[str, Any]:
        from ..workflows.clocks import ClockError

        read = self._read(Path(folder))
        if read is None:
            return {"changed": 0, "keys": [], "pending": [], "clocks": []}
        schedules, clocks = read

        # the clocks the schedules use: added when missing here, never changed when present
        added: list[str] = []
        if self.clocks is not None:
            used = {e.get("clock_id") for e in schedules.values()}
            for cid in sorted(c for c in clocks if c in used and not self._is_os_clock(c)):
                c = clocks[cid]
                try:
                    if self.clocks.ensure(cid, c.get("name"), c.get("tz")):
                        added.append(cid)
                except ClockError:
                    continue  # unknown timezone on this computer: the schedule falls back to the OS clock

        record = self.items.load()
        before = record.get("file") if isinstance(record.get("file"), dict) else {}
        keys = sorted(sid for sid in set(schedules) | set(before) if schedules.get(sid) != before.get(sid))
        self.items.save({**record, "file": schedules})

        # schedules of workflows that are here come from their workflow files: refresh the registry
        self.wfs.refresh_registry()
        here = self._local_workflows()
        pending = sorted(sid for sid, e in schedules.items() if e["workflow_id"] not in here)
        if added:
            self.wfs._wake.set()  # noqa: SLF001 - schedules on the new clocks are counted on them now
            self.wfs.publish({"type": "workflows.changed"})
        all_keys = keys + [f"clock:{c}" for c in added]
        return {"changed": len(all_keys), "keys": all_keys, "pending": pending, "clocks": added}
