"""Helpers for modules that sync many items (one file per calendar, one entry per board, ...).

:class:`SyncedItems` remembers, per module and on this computer only, which items were in the
synced files the last time this computer exported or imported them. An item that is in that record
but gone from the merged files was deleted on another computer; an item that was never synced (made
here after the last sync, or before the first one) is never deleted by an import.

The record lives in ``<home>/internal-sync/<module>.items.json`` (never synced itself).
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any


def dump_json(doc: Any) -> str:
    """Deterministic JSON (sorted keys, one key per line) so git merges files line by line."""
    return json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def write_if_changed(path: Path, text: str) -> bool:
    """Write ``text`` atomically unless the file already has it; returns whether it changed."""
    try:
        if path.read_text("utf-8") == text:
            return False
    except (OSError, UnicodeDecodeError):
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, "utf-8")
    tmp.replace(path)
    return True


def read_json(path: Path) -> Any:
    """The JSON in ``path``, or ``None`` when it's missing or not JSON."""
    try:
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return None


class SyncedItems:
    """A small JSON document persisted next to the module clones (see the module docstring)."""

    def __init__(self, path: Path | None):
        self.path = Path(path) if path else None
        self._lock = threading.Lock()
        self._mem: dict[str, Any] = {}

    def load(self) -> dict[str, Any]:
        with self._lock:
            if self.path is None:
                return json.loads(json.dumps(self._mem))
            data = read_json(self.path)
            return data if isinstance(data, dict) else {}

    def save(self, data: dict[str, Any]) -> None:
        with self._lock:
            if self.path is None:
                self._mem = json.loads(json.dumps(data))
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_if_changed(self.path, dump_json(data))
