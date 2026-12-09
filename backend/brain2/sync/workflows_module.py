"""Workflows on ``brain2-workflows/main``: one JSON file per workflow, with everything inside.

``<workflow id>.json``::

    {"format": "brain2-workflow", "version": 1,
     "workflow": {<the workflow file as stored: id, name, enabled, nodes, edges, viewport, sort_order, ...>}}

Only the workflow definitions are synced. What a computer did with them stays on that computer:
the run lists (``<id>.runs.json``), the run history (``history/``) and the scheduler state
(``state.json``) are never exported.

An import upserts the workflow files and rebuilds the monitor's schedule registry. It only deletes
workflows that came from a previous sync of this computer (see
:class:`~brain2.sync.item_state.SyncedItems`): a workflow made here and never synced is never lost.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from .item_state import SyncedItems, dump_json, read_json, write_if_changed
from .modules import MergeConflict, ModuleImportError, merge_json

FORMAT = "brain2-workflow"
VERSION = 1
#: Added when a workflow is listed, never stored; dropped if an older file has them.
COMPUTED = ("last_run", "schedule_count")


def _clean(wf: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in wf.items() if k not in COMPUTED}


class WorkflowsModule:
    id = "workflows"
    label = "Workflows"

    def __init__(self, workflows, state_path: Path | None = None):
        """``workflows`` is the :class:`~brain2.workflows.service.WorkflowService`."""
        self.wfs = workflows
        self.items = SyncedItems(state_path)

    def _id_ok(self, wid: str) -> bool:
        from ..workflows.service import WF_ID_RE

        return bool(WF_ID_RE.fullmatch(wid or ""))

    def _local(self) -> dict[str, dict[str, Any]]:
        return {wf["id"]: _clean(wf) for wf in self.wfs._workflows()}  # noqa: SLF001

    # ---------------------------------------------------------------- export
    def export_to(self, folder: Path) -> None:
        folder = Path(folder)
        record = self.items.load()
        synced: list[str] = list(record.get("workflows") or [])
        local = self._local()
        for wid, wf in local.items():
            write_if_changed(folder / f"{wid}.json", dump_json({"format": FORMAT, "version": VERSION, "workflow": wf}))
        for wid in synced:
            if wid not in local:
                (folder / f"{wid}.json").unlink(missing_ok=True)  # synced before, deleted here since
        self.items.save({**record, "workflows": sorted(local)})

    # ---------------------------------------------------------------- merge (git couldn't, line by line)
    def merge(self, path: str, base: bytes | None, ours: bytes | None, theirs: bytes | None) -> bytes | None:
        if ours is None or theirs is None or not path.endswith(".json") or "/" in path:
            return None
        try:
            b, o, t = (json.loads(x) if x else {} for x in (base, ours, theirs))
        except ValueError:
            return None
        if not all(isinstance(d, dict) for d in (b, o, t)):
            return None
        bw, ow, tw = (d.get("workflow") if isinstance(d.get("workflow"), dict) else {} for d in (b, o, t))
        if bw.get("nodes") != ow.get("nodes") and bw.get("nodes") != tw.get("nodes") and ow.get("nodes") != tw.get("nodes"):
            return None  # both sides redrew the graph: merging node lists item by item could break it, ask the user
        try:
            return dump_json(merge_json(b, o, t)).encode("utf-8")
        except MergeConflict:
            return None

    # ---------------------------------------------------------------- import
    def _read_files(self, folder: Path) -> dict[str, dict[str, Any]]:
        out = {}
        for path in sorted(Path(folder).glob("*.json")):
            if not self._id_ok(path.stem):
                continue
            doc = read_json(path)
            wf = doc.get("workflow") if isinstance(doc, dict) else None
            if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(wf, dict):
                raise ModuleImportError(f"{path.name} in the backup is not a BRAIN2 workflow")
            if isinstance(doc.get("version"), int) and doc["version"] > VERSION:
                raise ModuleImportError(f"{path.name} was written by a newer BRAIN2: update this one to sync workflows")
            if wf.get("id") != path.stem:
                raise ModuleImportError(f"{path.name} in the backup belongs to another workflow ({wf.get('id')})")
            if not str(wf.get("name") or "").strip():
                raise ModuleImportError(f"{path.name} in the backup has a workflow without a name")
            if not isinstance(wf.get("nodes") or [], list) or not isinstance(wf.get("edges") or [], list) \
                    or not all(isinstance(n, dict) and n.get("id") for n in wf.get("nodes") or []):
                raise ModuleImportError(f"{path.name} in the backup has steps or connections that can't be read")
            out[path.stem] = _clean(wf)
        return out

    def import_from(self, folder: Path) -> dict[str, Any]:
        files = self._read_files(Path(folder))
        record = self.items.load()
        synced = set(record.get("workflows") or [])
        changed: list[str] = []
        removed: list[str] = []
        with self.wfs._lock:  # noqa: SLF001 - the same lock the app's edits take
            local = self._local()
            for wid, wf in files.items():
                if local.get(wid) == wf:
                    continue
                self.wfs.root.mkdir(parents=True, exist_ok=True)
                f = self.wfs._file(wid)  # noqa: SLF001
                tmp = f.with_name(f".{f.name}.tmp")
                tmp.write_text(json.dumps(wf, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
                os.replace(tmp, f)
                changed.append(wid)
        for wid in sorted(synced - set(files)):
            # synced before, gone from the files: deleted on another computer
            if wid in local:
                try:
                    self.wfs.delete(wid)
                except Exception:  # noqa: BLE001 - already gone
                    pass
                removed.append(wid)
        self.items.save({**record, "workflows": sorted(files)})
        if changed or removed:
            self.wfs.refresh_registry(force=True)
            self.wfs._wake.set()  # noqa: SLF001 - schedules and Always on loops of new workflows start now
            self.wfs.publish({"type": "workflows.changed"})
        keys = sorted(set(changed) | set(removed))
        return {"changed": len(keys), "keys": keys, "removed": removed}
