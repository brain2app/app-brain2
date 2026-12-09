"""Boards on ``brain2-boards/main``: the board definitions in ``boards.json``, local boards as ``<id>.md``.

``boards.json``::

    {"format": "brain2-boards", "version": 1,
     "boards": {"<board id>": {name, kind, icon, sort_order, created_at, config}}}

``config`` is the board's own configuration: a GitHub project (``owner``, ``number``, ``field``),
the boards a merged board shows (``boards``), or, for a vault board, the vault *name* and the kanban
file's path (vault ids differ between computers; the import links the board to the local vault of
that name). Local boards also sync their markdown file (Obsidian Kanban format), byte for byte.

An import only deletes boards that came from a previous sync of this computer (see
:class:`~brain2.sync.item_state.SyncedItems`); a board made here and never synced is never lost.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from .item_state import SyncedItems, dump_json, read_json, write_if_changed
from .modules import MergeConflict, ModuleImportError, merge_json

FORMAT = "brain2-boards"
VERSION = 1
INDEX = "boards.json"
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class BoardsModule:
    id = "boards"
    label = "Boards"

    def __init__(self, boards, state_path: Path | None = None):
        """``boards`` is the :class:`~brain2.boards.service.BoardService`."""
        self.boards = boards
        self.db = boards.db
        self.items = SyncedItems(state_path)

    # ---------------------------------------------------------------- helpers
    def _vaults(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self.db.query("SELECT id, name FROM vaults ORDER BY name COLLATE NOCASE")]

    def _export_config(self, kind: str, config: dict[str, Any], vault_names: dict[str, str]) -> dict[str, Any]:
        if kind == "vault":
            name = vault_names.get(config.get("vault_id") or "") or config.get("vault_name")
            return {"vault_name": name, "path": config.get("path")}
        if kind == "github":
            return {"owner": config.get("owner"), "number": config.get("number"), "field": config.get("field")}
        if kind == "merged":
            return {"boards": [i for i in config.get("boards") or [] if isinstance(i, str)]}
        return {}

    def _import_config(self, kind: str, config: dict[str, Any], current: dict[str, Any] | None) -> dict[str, Any]:
        if kind == "vault":
            name, path = config.get("vault_name"), config.get("path")
            vaults = self._vaults()
            if current and current.get("vault_id") and current.get("path") == path and name:
                # already linked to a vault of that name: keep it (vault names aren't unique)
                own = next((v for v in vaults if v["id"] == current["vault_id"]), None)
                if own and own["name"].lower() == str(name).lower():
                    return current
            match = next((v for v in vaults if v["name"] == name), None) if name else None
            if not match and name:
                match = next((v for v in vaults if v["name"].lower() == str(name).lower()), None)
            if match:
                return {"vault_id": match["id"], "path": path}
            if current and current.get("vault_id") and current.get("path") == path:
                return current  # linked here by hand to a vault with another name: keep it
            # no vault of that name on this computer (yet): keep the name to link it later
            return {"vault_id": None, "vault_name": name, "path": path}
        return self._export_config(kind, config, {})

    def _local_md(self, bid: str) -> Path:
        return self.boards.dir / f"{bid}.md"

    # ---------------------------------------------------------------- export
    def export_to(self, folder: Path) -> None:
        folder = Path(folder)
        record = self.items.load()
        synced = set(record.get("boards") or [])
        current = read_json(folder / INDEX)
        current_boards = current.get("boards") if isinstance(current, dict) else None
        current_boards = current_boards if isinstance(current_boards, dict) else {}
        vault_names = {v["id"]: v["name"] for v in self._vaults()}
        out: dict[str, Any] = {}
        for b in self.boards.list():
            bid = b["id"]
            if not ID_RE.match(bid):
                continue
            out[bid] = {"name": b["name"], "kind": b["kind"], "icon": b["icon"], "sort_order": b["sort_order"],
                        "created_at": b["created_at"],
                        "config": self._export_config(b["kind"], b["config"] or {}, vault_names)}
            if b["kind"] == "local":
                src = self._local_md(bid)
                try:
                    write_if_changed(folder / f"{bid}.md", src.read_text("utf-8"))
                except (OSError, UnicodeDecodeError):
                    pass  # no file yet: the board opens with the default columns everywhere
        for bid, entry in current_boards.items():
            # in the file but neither here nor synced before: another computer's board, not imported yet
            if bid not in out and bid not in synced and isinstance(entry, dict):
                out[bid] = entry
        for md in folder.glob("*.md"):
            entry = out.get(md.stem)
            if not entry or entry.get("kind") != "local":
                md.unlink()  # its board was deleted (or isn't local any more)
        path = folder / INDEX
        if out or path.exists():
            write_if_changed(path, dump_json({"format": FORMAT, "version": VERSION, "boards": out}))
        self.items.save({**record, "boards": sorted(b["id"] for b in self.boards.list())})

    # ---------------------------------------------------------------- merge (git couldn't, line by line)
    def merge(self, path: str, base: bytes | None, ours: bytes | None, theirs: bytes | None) -> bytes | None:
        if path != INDEX or ours is None or theirs is None:
            return None
        try:
            b, o, t = (json.loads(x) if x else {} for x in (base, ours, theirs))
            return dump_json(merge_json(b, o, t)).encode("utf-8")
        except (ValueError, MergeConflict):
            return None

    # ---------------------------------------------------------------- import
    def import_from(self, folder: Path) -> dict[str, Any]:
        from ..boards.service import KINDS, now_iso

        folder = Path(folder)
        path = folder / INDEX
        if not path.exists():
            return {"changed": 0, "keys": []}
        doc = read_json(path)
        entries = doc.get("boards") if isinstance(doc, dict) else None
        if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(entries, dict):
            raise ModuleImportError(f"{INDEX} in the backup is not a BRAIN2 boards file")
        if isinstance(doc.get("version"), int) and doc["version"] > VERSION:
            raise ModuleImportError(f"{INDEX} was written by a newer BRAIN2: update this one to sync boards")
        for bid, e in entries.items():
            if (not ID_RE.match(bid) or not isinstance(e, dict) or e.get("kind") not in KINDS
                    or not str(e.get("name") or "").strip() or not isinstance(e.get("config") or {}, dict)):
                raise ModuleImportError(f"{INDEX} in the backup has an invalid board: {bid}")

        record = self.items.load()
        synced = set(record.get("boards") or [])
        changed: set[str] = set()
        contents: list[str] = []
        ts = now_iso()
        removed: list[str] = []
        removed_md: list[str] = []
        with self.db.tx() as c:  # all board rows or none
            for bid, e in entries.items():
                row = c.execute("SELECT * FROM boards WHERE id = ?", (bid,)).fetchone()
                current_cfg = json.loads(row["config"] or "{}") if row else None
                cfg = self._import_config(e["kind"], e.get("config") or {}, current_cfg)
                values = (str(e["name"]).strip(), e["kind"], e.get("icon") or None, json.dumps(cfg),
                          int(e.get("sort_order") or 0))
                if row is None:
                    c.execute("INSERT INTO boards(id, name, kind, icon, config, sort_order, created_at, updated_at) "
                              "VALUES (?,?,?,?,?,?,?,?)", (bid, *values, e.get("created_at") or ts, ts))
                    changed.add(bid)
                elif ((row["name"], row["kind"], row["icon"], current_cfg, row["sort_order"])
                      != (values[0], values[1], values[2], cfg, values[4])):
                    c.execute("UPDATE boards SET name=?, kind=?, icon=?, config=?, sort_order=?, updated_at=? "
                              "WHERE id=?", (*values, ts, bid))
                    changed.add(bid)
            for bid in sorted(synced - set(entries)):
                row = c.execute("SELECT kind FROM boards WHERE id = ?", (bid,)).fetchone()
                if row:
                    c.execute("DELETE FROM boards WHERE id = ?", (bid,))
                    if row["kind"] == "local":
                        removed_md.append(bid)
                    removed.append(bid)

        # files after the rows are committed
        for bid, e in entries.items():
            if e["kind"] != "local":
                continue
            try:
                text = (folder / f"{bid}.md").read_text("utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            if write_if_changed(self._local_md(bid), text):
                contents.append(bid)
                changed.add(bid)
        for bid in removed_md:
            self._local_md(bid).unlink(missing_ok=True)
        self.items.save({**record, "boards": sorted(entries)})
        if changed or removed:
            self.boards.publish({"type": "boards.changed"})
        for bid in contents:
            self.boards.publish({"type": "board.content", "board_id": bid})
        keys = sorted(changed | set(removed))
        return {"changed": len(keys), "keys": keys, "removed": removed}
