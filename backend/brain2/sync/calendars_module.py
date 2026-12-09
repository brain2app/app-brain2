"""Calendars on ``brain2-calendars/main``: one JSON file per calendar, never a token nor a cached event.

``<calendar id>.json``::

    {"format": "brain2-calendar", "version": 1,
     "calendar": {id, name, color, icon, visible, sort_order, created_at},
     "sources":  {"<provider>:<account email>:<remote id>": {provider, account_email, account_label,
                                                             remote_id, remote_name, color, enabled}},
     "events":   {"<event id>": {title, start, end, all_day, location, description, url}}}

Only local events (``source_id`` NULL) are exported: events of connected accounts are a cache the
other computer fetches itself. Sources only carry metadata (which account, which remote calendar):
the account's tokens stay in this computer's keychain. On import a source is linked to the local
account of the same provider and email; when there is none it stays in the file (and is kept by the
next export) until that account is connected here.

``tombstones.json`` lists the calendars deleted on some computer. An import only deletes calendars
(and events, sources) that came from a previous sync of this computer (see
:class:`~brain2.sync.item_state.SyncedItems`): a calendar made here and never synced is never lost.
"""

from __future__ import annotations

import json
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .item_state import SyncedItems, dump_json, read_json, write_if_changed
from .modules import MergeConflict, ModuleImportError, merge_json

FORMAT = "brain2-calendar"
VERSION = 1
TOMBSTONES = "tombstones.json"
TOMBSTONES_FORMAT = "brain2-calendar-tombstones"
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
CAL_FIELDS = ("name", "color", "icon", "visible", "sort_order")
EVENT_FIELDS = ("title", "start", "end", "all_day", "location", "description", "url")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def account_ident(email: str | None, nickname: str | None) -> str:
    return (email or nickname or "").strip().lower()


def source_key(provider: str, ident: str, remote_id: str) -> str:
    return f"{provider}:{ident}:{remote_id}"


class CalendarsModule:
    id = "calendars"
    label = "Calendars"

    def __init__(self, calendars, state_path: Path | None = None, refresh: bool = True):
        """``calendars`` is the :class:`~brain2.calendars.service.CalendarService`; ``refresh`` fetches the
        events of newly linked sources in the background after an import."""
        self.cals = calendars
        self.db = calendars.db
        self.items = SyncedItems(state_path)
        self.refresh = refresh

    # ---------------------------------------------------------------- helpers
    def _publish(self, ev: dict) -> None:
        self.cals.publish(ev)

    def _accounts(self) -> dict[str, str]:
        """``"<provider>:<email>"`` → local account id, for calendar accounts."""
        out: dict[str, str] = {}
        for r in self.db.query("SELECT id, provider, kind, nickname, email FROM accounts ORDER BY created_at"):
            if r["kind"] != "account":
                continue
            ident = account_ident(r["email"], r["nickname"])
            if ident:
                out.setdefault(f"{r['provider']}:{ident}", r["id"])
        return out

    def _account_for(self, src: dict[str, Any], accounts: dict[str, str]) -> str | None:
        ident = account_ident(src.get("account_email"), src.get("account_label"))
        return accounts.get(f"{src.get('provider')}:{ident}") if ident else None

    def _local_sources(self, cid: str) -> dict[str, dict[str, Any]]:
        rows = self.db.query(
            "SELECT s.*, a.provider, a.email AS account_email, a.nickname AS account_label FROM calendar_sources s "
            "JOIN accounts a ON a.id = s.account_id WHERE s.calendar_id = ?", (cid,))
        out = {}
        for r in rows:
            d = dict(r)
            out[source_key(d["provider"], account_ident(d["account_email"], d["account_label"]), d["remote_id"])] = d
        return out

    def _doc(self, row: dict[str, Any]) -> dict[str, Any]:
        cid = row["id"]
        sources = {}
        for key, s in self._local_sources(cid).items():
            sources[key] = {"provider": s["provider"],
                            "account_email": (s["account_email"] or "").strip().lower() or None,
                            # the label only identifies accounts without an email (labels differ between computers)
                            "account_label": None if s["account_email"] else s["account_label"], "remote_id": s["remote_id"],
                            "remote_name": s["remote_name"], "color": s["color"], "enabled": bool(s["enabled"])}
        events = {}
        for e in self.db.query("SELECT * FROM events WHERE calendar_id = ? AND source_id IS NULL", (cid,)):
            events[e["id"]] = {"title": e["title"], "start": e["start"], "end": e["end"], "all_day": bool(e["all_day"]),
                               "location": e["location"], "description": e["description"], "url": e["url"]}
        return {"format": FORMAT, "version": VERSION,
                "calendar": {"id": cid, "name": row["name"], "color": row["color"], "icon": row["icon"],
                             "visible": bool(row["visible"]), "sort_order": row["sort_order"],
                             "created_at": row["created_at"]},
                "sources": sources, "events": events}

    @staticmethod
    def _tombstones(folder: Path) -> dict[str, Any]:
        doc = read_json(Path(folder) / TOMBSTONES)
        deleted = doc.get("deleted") if isinstance(doc, dict) else None
        return dict(deleted) if isinstance(deleted, dict) else {}

    @staticmethod
    def _write_tombstones(folder: Path, deleted: dict[str, Any]) -> None:
        path = Path(folder) / TOMBSTONES
        if not deleted and not path.exists():
            return
        write_if_changed(path, dump_json({"format": TOMBSTONES_FORMAT, "version": VERSION, "deleted": deleted}))

    # ---------------------------------------------------------------- export
    def export_to(self, folder: Path) -> None:
        folder = Path(folder)
        record = self.items.load()
        synced: dict[str, Any] = record.get("calendars") or {}
        tomb = self._tombstones(folder)
        local = {r["id"]: dict(r) for r in self.db.query("SELECT * FROM calendars")}
        for cid, row in local.items():
            if not ID_RE.match(cid):
                continue
            doc = self._doc(row)
            path = folder / f"{cid}.json"
            current = read_json(path)
            linked = sorted(doc["sources"])
            was_linked = set((synced.get(cid) or {}).get("linked") or [])
            if isinstance(current, dict) and isinstance(current.get("sources"), dict):
                # Sources this computer never had linked (their account isn't connected here, or wasn't at
                # the last sync): keep them for the others. One that was linked here and is gone was removed.
                for key, s in current["sources"].items():
                    if key not in doc["sources"] and key not in was_linked and isinstance(s, dict):
                        doc["sources"][key] = s
            write_if_changed(path, dump_json(doc))
            tomb.pop(cid, None)  # it exists (again): its file wins over an old deletion
            synced[cid] = {"events": sorted(doc["events"]), "sources": sorted(doc["sources"]), "linked": linked}
        for cid in list(synced):
            if cid in local:
                continue
            # synced before, gone now: deleted on this computer
            path = folder / f"{cid}.json"
            old = read_json(path)
            name = ((old or {}).get("calendar") or {}).get("name") if isinstance(old, dict) else None
            path.unlink(missing_ok=True)
            tomb.setdefault(cid, {"name": name, "deleted_at": _now()})
            del synced[cid]
        self._write_tombstones(folder, tomb)
        self.items.save({**record, "calendars": synced})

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
        if path == TOMBSTONES:
            deleted = {**(t.get("deleted") or {}), **(o.get("deleted") or {})}
            return dump_json({"format": TOMBSTONES_FORMAT, "version": VERSION, "deleted": deleted}).encode("utf-8")
        try:
            return dump_json(merge_json(b, o, t)).encode("utf-8")
        except MergeConflict:
            return None

    # ---------------------------------------------------------------- import
    def _read_files(self, folder: Path) -> dict[str, dict[str, Any]]:
        out = {}
        for path in sorted(Path(folder).glob("*.json")):
            if path.name == TOMBSTONES or not ID_RE.match(path.stem):
                continue
            doc = read_json(path)
            cal = doc.get("calendar") if isinstance(doc, dict) else None
            if (not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(cal, dict)
                    or not isinstance(doc.get("events") or {}, dict) or not isinstance(doc.get("sources") or {}, dict)):
                raise ModuleImportError(f"{path.name} in the backup is not a BRAIN2 calendar")
            if not str(cal.get("name") or "").strip():
                raise ModuleImportError(f"{path.name} in the backup has a calendar without a name")
            if isinstance(doc.get("version"), int) and doc["version"] > VERSION:
                raise ModuleImportError(f"{path.name} was written by a newer BRAIN2: update this one to sync calendars")
            out[path.stem] = doc
        return out

    def import_from(self, folder: Path) -> dict[str, Any]:
        from ..calendars.service import PALETTE, instant_key, now_iso

        folder = Path(folder)
        files = self._read_files(folder)
        tomb = self._tombstones(folder)
        record = self.items.load()
        synced: dict[str, Any] = record.get("calendars") or {}
        accounts = self._accounts()
        changed: set[str] = set()
        events_changed = False
        linked: list[str] = []
        pending = 0
        file_events = {eid for doc in files.values() for eid in (doc.get("events") or {})}
        ts = now_iso()

        with self.db.tx() as c:
            for cid, doc in files.items():
                cal = doc["calendar"]
                values = {"name": str(cal.get("name")).strip(), "color": cal.get("color") or PALETTE[0],
                          "icon": cal.get("icon") or None, "visible": int(bool(cal.get("visible", True))),
                          "sort_order": int(cal.get("sort_order") or 0)}
                row = c.execute("SELECT * FROM calendars WHERE id = ?", (cid,)).fetchone()
                if not row:
                    c.execute("INSERT INTO calendars(id, name, color, icon, visible, sort_order, created_at) "
                              "VALUES (?,?,?,?,?,?,?)", (cid, *values.values(), cal.get("created_at") or ts))
                    changed.add(cid)
                elif any(row[k] != v for k, v in values.items()):
                    c.execute("UPDATE calendars SET name=?, color=?, icon=?, visible=?, sort_order=? WHERE id=?",
                              (*values.values(), cid))
                    changed.add(cid)

                # local events: upsert by id (an event moved between calendars follows its file)
                for eid, e in (doc.get("events") or {}).items():
                    if not isinstance(e, dict) or not isinstance(eid, str):
                        continue
                    try:
                        all_day = bool(e.get("all_day"))
                        start, end = str(e["start"]), str(e["end"])
                        keys = (instant_key(start, all_day), instant_key(end, all_day))
                    except (KeyError, ValueError) as exc:
                        raise ModuleImportError(f"{cid}.json in the backup has an event with an invalid date: {eid}") from exc
                    ev = (cid, str(e.get("title") or "(no title)"), start, end, *keys, int(all_day),
                          e.get("location"), e.get("description"), e.get("url"))
                    cur = c.execute("SELECT * FROM events WHERE id = ?", (eid,)).fetchone()
                    if cur is None:
                        c.execute("INSERT INTO events(id, calendar_id, source_id, title, start, end, start_key, end_key, "
                                  "all_day, location, description, url, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?)",
                                  (eid, *ev, ts))
                    elif cur["source_id"] is not None:
                        continue  # an id of a connected account's event: never overwrite the cache
                    elif tuple(cur[k] for k in ("calendar_id", "title", "start", "end", "start_key", "end_key", "all_day",
                                                 "location", "description", "url")) != ev:
                        c.execute("UPDATE events SET calendar_id=?, title=?, start=?, end=?, start_key=?, end_key=?, "
                                  "all_day=?, location=?, description=?, url=?, updated_at=? WHERE id=?", (*ev, ts, eid))
                    else:
                        continue
                    changed.add(cid)
                    events_changed = True

                # sources: link to the local account of the same provider and email, if there is one
                local_src = {}
                for r in c.execute(
                        "SELECT s.*, a.provider, a.email AS account_email, a.nickname AS account_label FROM calendar_sources s "
                        "JOIN accounts a ON a.id = s.account_id WHERE s.calendar_id = ?", (cid,)).fetchall():
                    local_src[source_key(r["provider"], account_ident(r["account_email"], r["account_label"]),
                                         r["remote_id"])] = dict(r)
                for key, s in (doc.get("sources") or {}).items():
                    if not isinstance(s, dict) or not s.get("remote_id"):
                        continue
                    account = self._account_for(s, accounts)
                    if not account:
                        pending += 1
                        continue
                    name = str(s.get("remote_name") or s["remote_id"])
                    color = s.get("color") or None
                    enabled = int(bool(s.get("enabled", True)))
                    cur = c.execute("SELECT * FROM calendar_sources WHERE calendar_id=? AND account_id=? AND remote_id=?",
                                    (cid, account, s["remote_id"])).fetchone()
                    if cur is None:
                        sid = uuid.uuid4().hex[:12]
                        c.execute("INSERT INTO calendar_sources(id, calendar_id, account_id, remote_id, remote_name, color, "
                                  "enabled) VALUES (?,?,?,?,?,?,?)", (sid, cid, account, s["remote_id"], name, color, enabled))
                        linked.append(sid)
                        changed.add(cid)
                    elif (cur["remote_name"], cur["color"], cur["enabled"]) != (name, color, enabled):
                        c.execute("UPDATE calendar_sources SET remote_name=?, color=?, enabled=? WHERE id=?",
                                  (name, color, enabled, cur["id"]))
                        changed.add(cid)
                        events_changed = True

                # removed on another computer: only what this computer synced before
                before = synced.get(cid) or {}
                for key in before.get("sources") or []:
                    if key not in (doc.get("sources") or {}) and key in local_src:
                        c.execute("DELETE FROM calendar_sources WHERE id = ?", (local_src[key]["id"],))
                        changed.add(cid)
                        events_changed = True
                for eid in before.get("events") or []:
                    if eid in file_events:
                        continue
                    cur = c.execute("SELECT source_id FROM events WHERE id = ? AND calendar_id = ?", (eid, cid)).fetchone()
                    if cur is not None and cur["source_id"] is None:
                        c.execute("DELETE FROM events WHERE id = ?", (eid,))
                        changed.add(cid)
                        events_changed = True
                linked_now = [source_key(r["provider"], account_ident(r["account_email"], r["account_label"]), r["remote_id"])
                              for r in c.execute(
                                  "SELECT s.remote_id, a.provider, a.email AS account_email, a.nickname AS account_label "
                                  "FROM calendar_sources s JOIN accounts a ON a.id = s.account_id WHERE s.calendar_id = ?",
                                  (cid,)).fetchall()]
                synced[cid] = {"events": sorted(doc.get("events") or {}), "sources": sorted(doc.get("sources") or {}),
                               "linked": sorted(linked_now)}

            # calendars deleted on another computer (file gone or tombstoned), if they came from sync
            removed = []
            for cid in list(synced):
                if cid in files:
                    continue
                if c.execute("SELECT 1 FROM calendars WHERE id = ?", (cid,)).fetchone():
                    c.execute("DELETE FROM events WHERE calendar_id = ?", (cid,))
                    c.execute("DELETE FROM calendar_sources WHERE calendar_id = ?", (cid,))
                    c.execute("DELETE FROM calendars WHERE id = ?", (cid,))
                    removed.append(cid)
                    events_changed = True
                del synced[cid]
            for cid in tomb:
                synced.pop(cid, None)

        self.items.save({**record, "calendars": synced})
        if changed or removed:
            self._publish({"type": "calendars.changed"})
        if events_changed or removed:
            self._publish({"type": "events.changed"})
        if linked and self.refresh:
            threading.Thread(target=self.cals._sync_sources, args=(linked,), daemon=True).start()  # noqa: SLF001
        keys = sorted(changed | set(removed))
        return {"changed": len(keys), "keys": keys, "removed": sorted(removed), "linked_sources": len(linked),
                "pending_sources": pending}
