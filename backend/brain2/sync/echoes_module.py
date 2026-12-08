"""Echoes on ``brain2-echoes/main``: one JSON file per echo, never an API key.

``<echo id>.json``::

    {"format": "brain2-echo", "version": 1,
     "echo": {<the fields of echo.json: id, name, kind, model, effort, base_url / cli, icon, files, cwd,
               sort_order, created_at, updated_at, uses_api_key>,
              "purpose": "<purpose.md>", "personality": "<personality.md>", "guidelines": "<guidelines.md>"}}

API keys stay in each computer's keychain (``echo:<id>:api_key``). ``uses_api_key`` only says that the
echo had a key on some computer, so an API echo imported on a computer without its key is flagged in
the echo UI (``key_missing``) until the user sets it there.

An import recreates the echo folders (``<home>/internal-echoes/<id>/``). It only deletes echoes that
came from a previous sync of this computer (see :class:`~brain2.sync.item_state.SyncedItems`): an echo
made here and never synced is never lost.
"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

from .item_state import SyncedItems, dump_json, read_json, write_if_changed
from .modules import MergeConflict, ModuleImportError, merge_json

FORMAT = "brain2-echo"
VERSION = 1
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
TEXTS = ("purpose", "personality", "guidelines")
KINDS = ("api", "terminal")
#: Never written to a synced file: secrets and values computed when an echo is read.
LOCAL_ONLY = ("api_key", "has_key", "key_missing", "file_text", "file_error")
SECRET_RE = re.compile(r"^api_?key$|secret|token|password", re.IGNORECASE)


def _public(meta: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in meta.items() if k not in LOCAL_ONLY and not SECRET_RE.search(k)}


class EchoesModule:
    id = "echoes"
    label = "Echoes"

    def __init__(self, echoes, state_path: Path | None = None):
        """``echoes`` is the :class:`~brain2.echoes.service.EchoService`."""
        self.echoes = echoes
        self.items = SyncedItems(state_path)

    # ---------------------------------------------------------------- local storage
    @property
    def root(self) -> Path:
        return self.echoes.root

    def _local(self) -> dict[str, dict[str, Any]]:
        """Every echo stored here, as stored (echo.json + the markdown files), by id."""
        out: dict[str, dict[str, Any]] = {}
        if not self.root.is_dir():
            return out
        for d in sorted(self.root.iterdir()):
            meta = read_json(d / "echo.json")
            if not isinstance(meta, dict) or not ID_RE.match(d.name) or meta.get("id") != d.name:
                continue
            for key in TEXTS:
                try:
                    meta[key] = (d / f"{key}.md").read_text("utf-8")
                except (OSError, UnicodeDecodeError):
                    meta[key] = ""
            out[d.name] = meta
        return out

    def _has_key(self, eid: str) -> bool:
        try:
            return bool(self.echoes.secrets.get(self.echoes._key_name(eid)))  # noqa: SLF001
        except Exception:  # noqa: BLE001 - a keychain that can't be read has no key for us
            return False

    def _remember_key_use(self, eid: str) -> None:
        """Note in echo.json that this API echo has a key (so the next import doesn't count it as changed)."""
        from ..echoes.service import _atomic

        path = self.root / eid / "echo.json"
        with self.echoes._lock:  # noqa: SLF001
            meta = read_json(path)
            if isinstance(meta, dict) and not meta.get("uses_api_key"):
                meta["uses_api_key"] = True
                _atomic(path, json.dumps(meta, indent=2, ensure_ascii=False) + "\n")

    def _doc(self, meta: dict[str, Any]) -> dict[str, Any]:
        echo = _public(meta)
        for key in TEXTS:
            echo[key] = meta.get(key) or ""
        if echo.get("kind") == "api":
            echo["uses_api_key"] = bool(meta.get("uses_api_key")) or self._has_key(meta["id"])
        else:
            echo.pop("uses_api_key", None)
        return {"format": FORMAT, "version": VERSION, "echo": echo}

    # ---------------------------------------------------------------- export
    def export_to(self, folder: Path) -> None:
        folder = Path(folder)
        record = self.items.load()
        synced: list[str] = list(record.get("echoes") or [])
        local = self._local()
        for eid, meta in local.items():
            doc = self._doc(meta)
            if doc["echo"].get("uses_api_key") and not meta.get("uses_api_key"):
                self._remember_key_use(eid)
            write_if_changed(folder / f"{eid}.json", dump_json(doc))
        for eid in synced:
            if eid not in local:
                (folder / f"{eid}.json").unlink(missing_ok=True)  # synced before, deleted here since
        self.items.save({**record, "echoes": sorted(local)})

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
        try:
            return dump_json(merge_json(b, o, t)).encode("utf-8")
        except MergeConflict:
            return None

    # ---------------------------------------------------------------- import
    def _read_files(self, folder: Path) -> dict[str, dict[str, Any]]:
        out = {}
        for path in sorted(Path(folder).glob("*.json")):
            if not ID_RE.match(path.stem):
                continue
            doc = read_json(path)
            echo = doc.get("echo") if isinstance(doc, dict) else None
            if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(echo, dict):
                raise ModuleImportError(f"{path.name} in the backup is not a BRAIN2 echo")
            if isinstance(doc.get("version"), int) and doc["version"] > VERSION:
                raise ModuleImportError(f"{path.name} was written by a newer BRAIN2: update this one to sync echoes")
            if echo.get("id") != path.stem:
                raise ModuleImportError(f"{path.name} in the backup belongs to another echo ({echo.get('id')})")
            if not str(echo.get("name") or "").strip():
                raise ModuleImportError(f"{path.name} in the backup has an echo without a name")
            if echo.get("kind") not in KINDS:
                raise ModuleImportError(f"{path.name} in the backup has an unknown kind of echo: {echo.get('kind')}")
            if any(not isinstance(echo.get(k) or "", str) for k in TEXTS):
                raise ModuleImportError(f"{path.name} in the backup has a purpose, personality or guidelines that is not text")
            out[path.stem] = echo
        return out

    def import_from(self, folder: Path) -> dict[str, Any]:
        from ..echoes.service import _atomic

        files = self._read_files(Path(folder))
        record = self.items.load()
        synced = set(record.get("echoes") or [])
        changed: list[str] = []
        removed: list[str] = []
        with self.echoes._lock:  # noqa: SLF001 - the same lock the app's edits take
            local = self._local()
            for eid, echo in files.items():
                meta = _public({k: v for k, v in echo.items() if k not in TEXTS})
                texts = {k: echo.get(k) or "" for k in TEXTS}
                cur = local.get(eid)
                if cur is not None and _public({k: v for k, v in cur.items() if k not in TEXTS}) == meta \
                        and all((cur.get(k) or "") == v for k, v in texts.items()):
                    continue
                d = self.root / eid
                d.mkdir(parents=True, exist_ok=True)
                _atomic(d / "echo.json", json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
                for key, text in texts.items():
                    _atomic(d / f"{key}.md", text)
                changed.append(eid)
            for eid in sorted(synced - set(files)):
                # synced before, gone from the files: deleted on another computer
                if eid in local:
                    shutil.rmtree(self.root / eid, ignore_errors=True)
                    try:
                        self.echoes.secrets.delete(self.echoes._key_name(eid))  # noqa: SLF001
                    except Exception:  # noqa: BLE001 - nothing stored
                        pass
                    removed.append(eid)
        self.items.save({**record, "echoes": sorted(files)})
        missing = sorted(eid for eid, e in files.items()
                         if e.get("kind") == "api" and e.get("uses_api_key") and not self._has_key(eid))
        if changed or removed:
            self.echoes.publish({"type": "echoes.changed"})
        keys = sorted(set(changed) | set(removed))
        return {"changed": len(keys), "keys": keys, "removed": removed, "missing_keys": missing}
