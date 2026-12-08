"""System configs on ``brain2-configs/main``: one ``config.json`` in the export format, never a secret.

Export writes the same document as ``GET /api/config/export`` (secrets scrubbed), with sorted keys
and one key per line so two machines changing different settings merge cleanly. The file is only
rewritten when the settings actually changed, so ``exported_at`` never causes empty commits.

Import merges the synced document into the local settings (keys in the file win, the others stay)
and removes the settings another machine removed since the last sync of this one.

Machine-specific settings (``backup.*``: this computer's repository URL and module toggles) are
never exported nor imported. Secret-looking fields nested inside a setting are scrubbed from the
export, so the import puts the local ones back instead of dropping them.

Conflicts on ``config.json`` are resolved setting by setting: "Keep mine" / "Keep theirs" only decide
the settings both machines changed; everything else is still merged (see :meth:`ConfigsModule.resolve_file`).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from ..configsync import (ConfigImportError, _secret_value, backup_settings, export_config, is_secret_key,
                          parse_document, scrub)
from .modules import MergeConflict, ModuleImportError, merge_json

FILE = "config.json"
#: settings that only make sense on this computer: never synced
LOCAL_PREFIXES = ("backup.",)


def is_local_key(key: str) -> bool:
    return key.startswith(LOCAL_PREFIXES)


def _is_secret(k: Any, v: Any) -> bool:
    return not isinstance(k, str) or is_secret_key(k) or _secret_value(v)


def with_local_secrets(local: Any, incoming: Any) -> Any:
    """``incoming`` plus the secret-looking fields of ``local`` the export scrubbed (objects, at any depth)."""
    if not isinstance(local, dict) or not isinstance(incoming, dict):
        return incoming
    out = {k: with_local_secrets(local.get(k), v) for k, v in incoming.items()}
    for k, v in local.items():
        if k not in incoming and _is_secret(k, v):
            out[k] = v
    return out


class ConfigsModule:
    id = "configs"
    label = "System configs"

    def __init__(self, db, publish: Callable[[dict], None] | None = None, backup_dir: Path | None = None):
        self.db = db
        self.publish = publish or (lambda ev: None)
        self.backup_dir = backup_dir
        # Settings written by the last export: a key there and gone from the merged file was removed remotely.
        self._exported: dict[str, Any] | None = None

    @staticmethod
    def _read(path: Path) -> dict[str, Any] | None:
        try:
            doc = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            return None
        return doc if isinstance(doc, dict) else None

    def export_to(self, folder: Path) -> None:
        doc = export_config(self.db)
        doc["settings"] = {k: v for k, v in doc["settings"].items() if not is_local_key(k)}
        path = Path(folder) / FILE
        current = self._read(path) if path.exists() else None
        self._exported = doc["settings"]
        if current and current.get("format") == doc["format"] and current.get("settings") == doc["settings"]:
            return  # nothing changed: keep the file (and its exported_at) as it is
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n", "utf-8")
        tmp.replace(path)

    def merge(self, path: str, base: bytes | None, ours: bytes | None, theirs: bytes | None) -> bytes | None:
        """Merge ``config.json`` setting by setting; ``None`` when one setting changed differently on both sides."""
        return self._merge_doc(path, base, ours, theirs)

    def resolve_file(self, path: str, choice: str, base: bytes | None, ours: bytes | None,
                     theirs: bytes | None) -> bytes | None:
        """Apply "Keep mine" / "Keep theirs" to the conflicting settings only, merging all the others.

        Returns ``None`` when the file can't be merged that way (deleted on one side, not JSON): the whole
        file is then taken from one side, so the next import must not read the settings missing from it
        as removed by another machine.
        """
        prefer = {"mine": "ours", "theirs": "theirs"}.get(choice)
        if path != FILE or not prefer:
            return None
        merged = self._merge_doc(path, base, ours, theirs, prefer=prefer)
        if merged is None:
            self._exported = None
        return merged

    def _merge_doc(self, path: str, base: bytes | None, ours: bytes | None, theirs: bytes | None,
                   prefer: str | None = None) -> bytes | None:
        if path != FILE or ours is None or theirs is None:
            return None
        try:
            docs = [json.loads(x) if x else {} for x in (base, ours, theirs)]
        except ValueError:
            return None
        if not all(isinstance(d, dict) for d in docs) or not all(isinstance(d.get("settings") or {}, dict) for d in docs):
            return None
        b, o, t = docs
        try:
            settings = merge_json(b.get("settings") or {}, o.get("settings") or {}, t.get("settings") or {},
                                  prefer=prefer)
        except MergeConflict:
            return None
        doc = {**t, **o, "settings": settings,
               "exported_at": max(str(o.get("exported_at") or ""), str(t.get("exported_at") or ""))}
        return (json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")

    def import_from(self, folder: Path) -> dict[str, Any]:
        path = Path(folder) / FILE
        if not path.exists():
            return {"changed": 0, "keys": []}
        try:
            incoming = parse_document(path.read_bytes())
        except ConfigImportError as e:
            raise ModuleImportError(f"{FILE} in the backup can't be loaded: {e}") from None
        incoming = {k: v for k, v in incoming.items() if not is_local_key(k)}
        current = self.db.get_settings()
        patch: dict[str, Any] = {}
        added, updated, removed = [], [], []
        for k, v in incoming.items():
            if k not in current:
                patch[k] = v
                added.append(k)
            elif scrub(current[k]) != v:  # the file has the scrubbed value: compare like with like
                patch[k] = with_local_secrets(current[k], v)
                updated.append(k)
        for k in self._exported or {}:
            if k not in incoming and k in current and not is_secret_key(k) and not is_local_key(k):
                patch[k] = None
                removed.append(k)
        self._exported = None
        if not patch:
            return {"changed": 0, "keys": []}
        folder_ = self.backup_dir or (Path(self.db.settings_file).parent if getattr(self.db, "settings_file", None) else None)
        if folder_ is not None:
            backup_settings(self.db, folder_)
        self.db.update_settings(patch)
        keys = sorted(patch)
        self.publish({"type": "settings.changed"})
        if "clocks" in patch:
            self.publish({"type": "clocks.changed"})
        if any(k.startswith("connectors.") for k in patch):
            self.publish({"type": "accounts.changed"})
        return {"changed": len(keys), "keys": keys, "added": sorted(added), "updated": sorted(updated),
                "removed": sorted(removed)}
