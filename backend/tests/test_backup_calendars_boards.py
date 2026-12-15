"""Sync & Backup: calendars (brain2-calendars/main) and boards (brain2-boards/main) between two homes."""

import json
import os
import subprocess
from datetime import datetime, timedelta, timezone

import pytest

from brain2.sync.branchsync import MAIN_README
from brain2.accounts.secrets import MemorySecrets
from brain2.accounts.service import AccountService
from brain2.boards.service import BoardService
from brain2.calendars.service import CalendarService, instant_key
from brain2.config import load_config
from brain2.db import Database
from brain2.sync.backup import BackupService
from brain2.sync.boards_module import BoardsModule
from brain2.sync.calendars_module import CalendarsModule
from brain2.sync.modules import ModuleImportError, ModuleSync
from brain2.terminals import TerminalManager
from brain2.vaults.service import VaultService

CALS = "brain2-calendars/main"
BOARDS = "brain2-boards/main"
TOKEN = "ya29.SUPER-SECRET-ACCESS-TOKEN"
REFRESH = "1//REFRESH-SECRET-TOKEN"
KANBAN = "---\n\nkanban-plugin: board\n\n---\n\n## Todo\n\n- [ ] Write spec\n\n## Done\n\n**Complete**\n"


@pytest.fixture(autouse=True)
def git_identity(tmp_path_factory, monkeypatch):
    cfg = tmp_path_factory.mktemp("gitcfg") / "gitconfig"
    cfg.write_text("[user]\n\tname = Test User\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n"
                   "[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    import brain2.gitcli as g

    monkeypatch.setattr(g, "_env", None)


def sh(cwd, *args):
    return subprocess.run(list(args), cwd=cwd, check=True, capture_output=True, text=True).stdout


def heads(bare) -> dict[str, str]:
    out = sh(bare, "git", "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
    return dict(line.split() for line in out.splitlines())


def show(bare, ref, path):
    return sh(bare, "git", "show", f"{ref}:{path}")


def tree(bare, ref):
    return sorted(sh(bare, "git", "ls-tree", "-r", "--name-only", ref).split())


@pytest.fixture
def terms():
    m = TerminalManager(shell=[os.environ.get("B2_TEST_SH", "/bin/sh")])
    yield m
    m.close_all()


@pytest.fixture
def remote(tmp_path):
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    seed = tmp_path / "seed"
    sh(tmp_path, "git", "clone", str(bare), str(seed))
    (seed / "README.md").write_text(MAIN_README)  # main is already a BRAIN2 backup README
    sh(seed, "git", "add", "-A")
    sh(seed, "git", "commit", "-m", "seed")
    sh(seed, "git", "push", "origin", "main")
    return bare


class Home:
    def __init__(self, tmp_path, name, terms):
        self.config = load_config(tmp_path / name)
        self.db = Database(self.config.db_path, self.config.settings_path)
        self.vaults = VaultService(self.db, self.config)
        self.events: list[dict] = []
        self.secrets = MemorySecrets()
        self.accounts = AccountService(self.db, self.secrets)
        self.calendars = CalendarService(self.db, self.accounts, self.events.append)
        self.boards = BoardService(self.db, self.config.home, self.events.append, gh=lambda q, v: {})
        self.backup = BackupService(self.config.home, self.db, terms, self.events.append, vaults=self.vaults)
        state = self.config.home / "internal-sync"
        self.backup.register(CalendarsModule(self.calendars, state / "calendars.items.json", refresh=False))
        self.backup.register(BoardsModule(self.boards, state / "boards.items.json"))

    def sync(self, module):
        res = self.backup.sync(module)["results"][module]
        assert res["state"] == "synced", res
        return res


def when(days=1, hours=0):
    return (datetime.now(timezone.utc) + timedelta(days=days, hours=hours)).replace(microsecond=0)


def add_source(home, cid, account_id, remote_id, name):
    """A connected calendar (no background fetch) with one cached remote event."""
    home.db.execute("INSERT INTO calendar_sources(id, calendar_id, account_id, remote_id, remote_name) VALUES (?,?,?,?,?)",
                    ("src1", cid, account_id, remote_id, name))
    s, e = when(2).isoformat().replace("+00:00", "Z"), when(2, 1).isoformat().replace("+00:00", "Z")
    home.db.execute("INSERT INTO events(id, calendar_id, source_id, title, start, end, start_key, end_key, all_day,"
                    " updated_at) VALUES (?,?,?,?,?,?,?,?,0,?)",
                    ("src1:remote-uid", cid, "src1", "Cached remote meeting", s, e, instant_key(s, False),
                     instant_key(e, False), "2026-01-01T00:00:00+00:00"))


def all_events(home):
    start = (datetime.now(timezone.utc) - timedelta(days=30)).date().isoformat()
    end = (datetime.now(timezone.utc) + timedelta(days=60)).date().isoformat()
    return home.calendars.events(start, end)


def test_modules_are_module_syncs(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    assert all(isinstance(m, ModuleSync) for m in h.backup.modules.values())
    st = {m["id"]: m for m in h.backup.status()["modules"]}
    assert st["calendars"]["available"] and st["boards"]["available"]


def test_calendars_round_trip_through_a_bare_remote(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a = Home(tmp_path, "a", terms)
    personal = a.calendars.create("Personal", "#30a46c", "home")
    work = a.calendars.create("Work")
    ev1 = a.calendars.create_event(personal["id"], {"title": "Dentist", "start": when(1).isoformat(),
                                                    "end": when(1, 1).isoformat()})
    ev2 = a.calendars.create_event(personal["id"], {"title": "Holiday", "start": when(3).date().isoformat(),
                                                    "end": when(4).date().isoformat(), "all_day": True})
    google = a.accounts._insert("google", "Me", "me@gmail.com",
                                {"access_token": TOKEN, "refresh_token": REFRESH, "expires_at": 9e12})
    add_source(a, work["id"], google["id"], "primary", "me@gmail.com")
    a.calendars.create_event(work["id"], {"title": "Standup", "start": when(1).isoformat(), "end": when(1, 1).isoformat()})

    a.backup.attach(url)
    a.sync("calendars")
    assert tree(remote, CALS) == sorted([f"{personal['id']}.json", f"{work['id']}.json"])
    doc = json.loads(show(remote, CALS, f"{work['id']}.json"))
    assert doc["format"] == "brain2-calendar" and doc["calendar"]["name"] == "Work"
    [src] = doc["sources"].values()
    assert src["provider"] == "google" and src["account_email"] == "me@gmail.com" and src["remote_id"] == "primary"
    assert [e["title"] for e in doc["events"].values()] == ["Standup"]  # the cached remote event isn't exported
    history = sh(remote, "git", "log", "-p", "--all")
    for secret in (TOKEN, REFRESH, "Cached remote meeting", "access_token", "refresh_token"):
        assert secret not in history
    assert heads(remote)["main"] == main_before

    # Second home, no Google account yet: calendars and local events arrive, the source waits.
    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    res = b.sync("calendars")
    assert res["imported"]["pending_sources"] == 1
    got = {c["id"]: c for c in b.calendars.list()}
    assert got[personal["id"]]["name"] == "Personal" and got[personal["id"]]["color"] == "#30a46c"
    assert got[personal["id"]]["icon"] == "home" and got[work["id"]]["sources"] == []
    titles = sorted(e["title"] for e in all_events(b))
    assert titles == ["Dentist", "Holiday", "Standup"]
    assert any(e["type"] == "calendars.changed" for e in b.events)
    # B's export keeps the source it couldn't link (it belongs to A's account).
    b.calendars.update(work["id"], name="Work stuff")
    b.sync("calendars")
    assert len(json.loads(show(remote, CALS, f"{work['id']}.json"))["sources"]) == 1

    # Connecting the same Google account on B links the source on the next sync.
    b.accounts._insert("google", "Personal Gmail", "Me@Gmail.com", {"access_token": "b-token"})
    res = b.sync("calendars")
    assert res["imported"]["linked_sources"] == 1
    [linked] = b.calendars.get(work["id"])["sources"]
    assert linked["remote_id"] == "primary" and linked["provider"] == "google"
    assert "b-token" not in sh(remote, "git", "log", "-p", "--all")

    # Changes travel both ways: B edits and deletes an event, A renames a calendar and adds an event.
    b.calendars.update_event(ev1["id"], {"title": "Dentist (moved)"})
    b.calendars.delete_event(ev2["id"])
    b.sync("calendars")
    a.calendars.create_event(personal["id"], {"title": "Gym", "start": when(5).isoformat(), "end": when(5, 1).isoformat()})
    a.sync("calendars")
    titles = sorted(e["title"] for e in all_events(a))
    assert titles == ["Cached remote meeting", "Dentist (moved)", "Gym", "Standup"]
    assert a.calendars.get(work["id"])["name"] == "Work stuff"
    assert [s["id"] for s in a.calendars.get(work["id"])["sources"]] == ["src1"]  # A's own source untouched
    b.sync("calendars")
    assert "Gym" in [e["title"] for e in all_events(b)]

    # Unchanged: no new commit.
    before = heads(remote)[CALS]
    a.sync("calendars")
    b.sync("calendars")
    assert heads(remote)[CALS] == before

    # A deletes a calendar: tombstoned, and removed from B, which synced it before.
    only_b = b.calendars.create("Only on B")  # never synced: must survive
    a.calendars.delete(personal["id"])
    a.sync("calendars")
    assert f"{personal['id']}.json" not in tree(remote, CALS)
    tomb = json.loads(show(remote, CALS, "tombstones.json"))["deleted"]
    assert tomb[personal["id"]]["name"] == "Personal"
    res = b.sync("calendars")
    assert personal["id"] in res["imported"]["removed"]
    ids = {c["id"] for c in b.calendars.list()}
    assert personal["id"] not in ids and only_b["id"] in ids and work["id"] in ids
    assert f"{only_b['id']}.json" in tree(remote, CALS)
    assert heads(remote)["main"] == main_before


def test_calendar_import_never_deletes_what_was_not_synced(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    mod = h.backup.modules["calendars"]
    cal = h.calendars.create("Mine")
    folder = tmp_path / "clone"
    folder.mkdir()
    (folder / "tombstones.json").write_text(json.dumps({"format": "brain2-calendar-tombstones", "version": 1,
                                                        "deleted": {cal["id"]: {"name": "Mine"}}}))
    assert mod.import_from(folder)["changed"] == 0
    assert [c["id"] for c in h.calendars.list()] == [cal["id"]]
    (folder / "bad.json").write_text("{ nope")
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)


def test_calendar_merge_hook_merges_events_key_by_key(tmp_path, terms):
    mod = Home(tmp_path, "h", terms).backup.modules["calendars"]
    base = {"format": "brain2-calendar", "calendar": {"id": "c1", "name": "C"}, "sources": {}, "events": {"e1": {"title": "x"}}}
    ours = json.loads(json.dumps(base))
    ours["events"]["e2"] = {"title": "mine"}
    theirs = json.loads(json.dumps(base))
    theirs["events"]["e3"] = {"title": "theirs"}
    theirs["calendar"]["name"] = "Renamed"
    enc = lambda d: json.dumps(d).encode()  # noqa: E731
    merged = json.loads(mod.merge("c1.json", enc(base), enc(ours), enc(theirs)))
    assert sorted(merged["events"]) == ["e1", "e2", "e3"] and merged["calendar"]["name"] == "Renamed"
    ours["calendar"]["name"] = "Other"
    assert mod.merge("c1.json", enc(base), enc(ours), enc(theirs)) is None
    tomb = mod.merge("tombstones.json", None, enc({"deleted": {"a": {}}}), enc({"deleted": {"b": {}}}))
    assert sorted(json.loads(tomb)["deleted"]) == ["a", "b"]


def test_boards_round_trip_through_a_bare_remote(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a = Home(tmp_path, "a", terms)
    local = a.boards.create("Sprint", "local", template="basic", icon="view_kanban")
    a.boards.save_content(local["id"], KANBAN)
    gh = a.boards.create("Roadmap", "github", {"owner": "acme", "number": 7, "field": "Status"})
    merged = a.boards.create("Everything", "merged", {"boards": [local["id"], gh["id"]]})
    va = a.vaults.create_vault("Notes", str(tmp_path / "notes-a"))
    a.db.execute("INSERT INTO boards(id, name, kind, icon, config, sort_order, created_at, updated_at) VALUES "
                 "('vboard1', 'Vault board', 'vault', NULL, ?, 3, 'now', 'now')",
                 (json.dumps({"vault_id": va["id"], "path": "Kanban.md"}),))

    a.backup.attach(url)
    a.sync("boards")
    assert tree(remote, BOARDS) == sorted(["boards.json", f"{local['id']}.md"])
    index = json.loads(show(remote, BOARDS, "boards.json"))["boards"]
    assert index[gh["id"]]["config"] == {"owner": "acme", "number": 7, "field": "Status"}
    assert index["vboard1"]["config"] == {"vault_name": "Notes", "path": "Kanban.md"}
    assert show(remote, BOARDS, f"{local['id']}.md") == KANBAN

    b = Home(tmp_path, "b", terms)
    vb = b.vaults.create_vault("Notes", str(tmp_path / "notes-b"))
    assert vb["id"] != va["id"]
    b.backup.attach(url)
    b.sync("boards")
    got = {x["id"]: x for x in b.boards.list()}
    assert got[local["id"]]["name"] == "Sprint" and got[local["id"]]["icon"] == "view_kanban"
    assert got[gh["id"]]["kind"] == "github" and got[gh["id"]]["config"]["number"] == 7
    assert got[merged["id"]]["config"] == {"boards": [local["id"], gh["id"]]}
    assert got["vboard1"]["config"] == {"vault_id": vb["id"], "path": "Kanban.md"}  # linked to B's own vault
    assert b.boards.content(local["id"])["content"] == KANBAN

    # Edits travel both ways and an unchanged sync doesn't commit.
    b.boards.save_content(local["id"], KANBAN.replace("Write spec", "Write the spec"))
    b.sync("boards")
    a.boards.update(gh["id"], name="Roadmap 2027")
    a.sync("boards")
    assert "Write the spec" in a.boards.content(local["id"])["content"]
    b.sync("boards")
    assert b.boards.get(gh["id"])["name"] == "Roadmap 2027"
    before = heads(remote)[BOARDS]
    a.sync("boards")
    b.sync("boards")
    assert heads(remote)[BOARDS] == before

    # Deletions: only boards B synced before go away.
    only_b = b.boards.create("Only on B", "local")
    a.boards.delete(local["id"])
    a.sync("boards")
    assert f"{local['id']}.md" not in tree(remote, BOARDS)
    res = b.sync("boards")
    assert local["id"] in res["imported"]["removed"]
    ids = {x["id"] for x in b.boards.list()}
    assert local["id"] not in ids and only_b["id"] in ids
    assert not (b.boards.dir / f"{local['id']}.md").exists()
    assert heads(remote)["main"] == main_before
    assert "token" not in show(remote, BOARDS, "boards.json").lower()


def test_boards_import_rejects_a_bad_index(tmp_path, terms):
    mod = Home(tmp_path, "h", terms).backup.modules["boards"]
    folder = tmp_path / "clone"
    folder.mkdir()
    assert mod.import_from(folder) == {"changed": 0, "keys": []}
    (folder / "boards.json").write_text(json.dumps({"format": "brain2-boards", "boards": {"x": {"kind": "weird", "name": "n"}}}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)


def test_vault_boards_keep_their_own_vault_when_names_repeat(terms, remote, tmp_path):
    """Vault names aren't unique: a board already linked to a vault of the exported name keeps its link."""
    url = f"file://{remote}"
    a = Home(tmp_path, "a", terms)
    v1 = a.vaults.create_vault("Notes", str(tmp_path / "notes-1"))
    v2 = a.vaults.create_vault("Notes", str(tmp_path / "notes-2"))
    for vid in (v1["id"], v2["id"]):
        a.db.execute("INSERT INTO boards(id, name, kind, icon, config, sort_order, created_at, updated_at) VALUES "
                     "(?, 'VB', 'vault', NULL, ?, 0, 'now', 'now')",
                     (f"vb_{vid}", json.dumps({"vault_id": vid, "path": "Kanban.md"})))
    a.backup.attach(url)
    a.sync("boards")
    a.sync("boards")
    for vid in (v1["id"], v2["id"]):
        assert a.boards.get(f"vb_{vid}")["config"] == {"vault_id": vid, "path": "Kanban.md"}

    # Another computer with the same duplicate names links each board to a vault of that name.
    b = Home(tmp_path, "b", terms)
    names = {b.vaults.create_vault(n, str(tmp_path / f"b-{n}-{i}"))["id"] for i, n in enumerate(("Notes", "Notes"))}
    b.backup.attach(url)
    b.sync("boards")
    for vid in (v1["id"], v2["id"]):
        assert b.boards.get(f"vb_{vid}")["config"]["vault_id"] in names


def test_boards_import_is_all_or_nothing(tmp_path, terms, monkeypatch):
    home = Home(tmp_path, "h", terms)
    mod = home.backup.modules["boards"]
    folder = tmp_path / "clone"
    folder.mkdir()
    entry = {"name": "B", "kind": "github", "config": {"owner": "o", "number": 1}}
    (folder / "boards.json").write_text(json.dumps({"format": "brain2-boards", "version": 1,
                                                    "boards": {"b1": entry, "b2": {**entry, "kind": "vault"}}}))
    real = mod._import_config

    def boom(kind, config, current):
        if kind == "vault":
            raise RuntimeError("disk gone")
        return real(kind, config, current)

    monkeypatch.setattr(mod, "_import_config", boom)
    with pytest.raises(RuntimeError):
        mod.import_from(folder)
    assert home.boards.list() == []
    monkeypatch.setattr(mod, "_import_config", real)
    assert sorted(mod.import_from(folder)["keys"]) == ["b1", "b2"]
