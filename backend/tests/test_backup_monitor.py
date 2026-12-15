"""Sync & Backup: the monitor's schedules (brain2-monitor/main) between two homes."""

import json
import os
import subprocess

import pytest

from brain2.sync.branchsync import MAIN_README
from brain2.config import load_config
from brain2.db import Database
from brain2.sync.backup import BackupService
from brain2.sync.modules import ModuleImportError, ModuleSync
from brain2.sync.monitor_module import MonitorModule
from brain2.sync.workflows_module import WorkflowsModule
from brain2.terminals import TerminalManager
from brain2.workflows.clocks import ClockService
from brain2.workflows.service import WorkflowService

MON = "brain2-monitor/main"
WFS = "brain2-workflows/main"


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
        self.events: list[dict] = []
        self.wfs = WorkflowService(self.config.home, self.events.append)
        self.clocks = ClockService(self.db, self.events.append, usage=self.wfs.clock_usage)
        self.wfs.clocks = self.clocks
        self.backup = BackupService(self.config.home, self.db, terms, self.events.append)
        state = self.config.home / "internal-sync"
        self.backup.register(WorkflowsModule(self.wfs, state / "workflows.items.json"))
        self.backup.register(MonitorModule(self.wfs, self.clocks, state / "monitor.items.json"))

    def sync(self, module):
        res = self.backup.sync(module)["results"][module]
        assert res["state"] == "synced", res
        return res

    def schedules(self):
        return sorted((e["id"], e.get("cron"), e.get("interval_seconds"), e["clock_id"], e["enabled"])
                      for e in self.wfs.monitor_schedules())

    def planned(self):
        return sorted((p["workflow_id"], p["node_id"], p["at"])
                      for p in self.wfs.planned_range("2026-12-01T00:00:00+00:00", "2026-12-15T00:00:00+00:00"))


def scheduled(clock_id="os", cron="0 9 * * 1"):
    return {
        "nodes": [{"id": "t1", "type": "trigger.schedule", "x": 80, "y": 160,
                   "data": {"cron": cron, "clock_id": clock_id}},
                  {"id": "w1", "type": "trigger.file", "x": 80, "y": 300, "data": {"watch_seconds": 90}},
                  {"id": "s1", "type": "filter", "x": 300, "y": 160, "data": {"contains": "x"}}],
        "edges": [{"source": "t1", "target": "s1"}],
    }


def setup_a(tmp_path, terms, url):
    a = Home(tmp_path, "a", terms)
    tokyo = a.clocks.create("Tokyo", "Asia/Tokyo")
    a.clocks.create("Unused", "Europe/Paris")
    wf = a.wfs.create({"name": "Weekly", **scheduled(tokyo["id"])})
    wf = a.wfs.update(wf["id"], {"enabled": True})
    other = a.wfs.create({"name": "Daily", **scheduled(cron="30 7 * * *")})
    root = a.config.home / "internal-workflows"
    root.mkdir(parents=True, exist_ok=True)
    (root / "state.json").write_text(json.dumps({"fired": {f"{wf['id']}:t1": "2026-01-01T00:00"}}))
    a.backup.attach(url)
    return a, tokyo, wf, other


def test_module_is_a_module_sync(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    assert isinstance(h.backup.modules["monitor"], ModuleSync)
    st = {m["id"]: m for m in h.backup.status()["modules"]}
    assert st["monitor"]["available"] and st["monitor"]["branch"] == MON


def test_monitor_round_trip_two_homes(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a, tokyo, wf, other = setup_a(tmp_path, terms, url)

    a.sync("workflows")
    a.sync("monitor")
    assert tree(remote, MON) == ["monitor.json"]
    doc = json.loads(show(remote, MON, "monitor.json"))
    assert doc["format"] == "brain2-monitor" and doc["version"] == 1
    assert sorted(doc["schedules"]) == sorted([f"{wf['id']}:t1", f"{wf['id']}:w1", f"{other['id']}:t1",
                                               f"{other['id']}:w1"])
    e = doc["schedules"][f"{wf['id']}:t1"]
    assert e["cron"] == "0 9 * * 1" and e["clock_id"] == tokyo["id"] and e["enabled"] is True
    assert doc["schedules"][f"{wf['id']}:w1"]["interval_seconds"] == 90
    # only the clocks the schedules use; never the fired state
    assert doc["clocks"] == {tokyo["id"]: {"name": "Tokyo", "tz": "Asia/Tokyo"}}
    log = sh(remote, "git", "log", "--all", "--name-only", "--format=")
    assert "state.json" not in log and "2026-01-01T00:00" not in show(remote, MON, "monitor.json")
    assert heads(remote)["main"] == main_before
    # nothing changed: no new commit
    before = heads(remote)[MON]
    assert a.sync("monitor")["imported"]["changed"] == 0
    assert heads(remote)[MON] == before

    # Second home: workflows then monitor -> same planned schedules, the Tokyo clock with the same id.
    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    b.sync("workflows")
    res = b.sync("monitor")
    assert res["imported"]["pending"] == [] and f"clock:{tokyo['id']}" in res["imported"]["keys"]
    assert b.clocks.resolve(tokyo["id"])[0] == {"id": tokyo["id"], "name": "Tokyo", "tz": "Asia/Tokyo"}
    assert not b.clocks.resolve([c for c in a.clocks.list() if c["name"] == "Unused"][0]["id"])[1]
    assert b.schedules() == a.schedules()
    assert b.planned() == a.planned() and b.planned()
    bstate = b.config.home / "internal-workflows" / "state.json"
    assert not bstate.exists() or "2026-01-01T00:00" not in bstate.read_text()
    assert heads(remote)[MON] == before  # B had nothing new to push

    # A change on B travels back to A (through both modules).
    b.wfs.update(other["id"], {"enabled": True})
    b.sync("workflows")
    b.sync("monitor")
    assert json.loads(show(remote, MON, "monitor.json"))["schedules"][f"{other['id']}:t1"]["enabled"] is True
    a.sync("workflows")
    a.sync("monitor")
    assert a.schedules() == b.schedules()

    # A deletes a workflow: its schedules leave the synced monitor, and B's.
    a.wfs.delete(wf["id"])
    a.sync("monitor")
    a.sync("workflows")
    assert not any(k.startswith(wf["id"]) for k in json.loads(show(remote, MON, "monitor.json"))["schedules"])
    b.sync("monitor")
    b.sync("workflows")
    assert b.wfs.monitor_schedules(wf["id"]) == []
    b.sync("monitor")
    assert not any(k.startswith(wf["id"]) for k in json.loads(show(remote, MON, "monitor.json"))["schedules"])


def test_monitor_before_workflows_is_order_independent(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, tokyo, wf, other = setup_a(tmp_path, terms, url)
    a.sync("monitor")  # A pushes the monitor first
    a.sync("workflows")

    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    res = b.sync("monitor")  # B gets the monitor before the workflows
    pending = sorted([f"{wf['id']}:t1", f"{wf['id']}:w1", f"{other['id']}:t1", f"{other['id']}:w1"])
    assert res["imported"]["pending"] == pending
    assert [e["id"] for e in b.backup.modules["monitor"].pending()] == pending
    assert b.clocks.resolve(tokyo["id"])[1]  # the clock is here already
    assert b.wfs.monitor_schedules() == []
    # syncing the monitor again while pending keeps the schedules in the synced file
    before = heads(remote)[MON]
    b.sync("monitor")
    assert heads(remote)[MON] == before
    assert sorted(json.loads(show(remote, MON, "monitor.json"))["schedules"]) == pending

    b.sync("workflows")  # the workflows arrive: registry rebuilt
    assert b.backup.modules["monitor"].pending() == []
    assert b.schedules() == a.schedules() and b.planned() == a.planned()
    b.sync("monitor")
    assert heads(remote)[MON] == before


def test_stale_workflows_never_revert_a_newer_schedule(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, _tokyo, wf, _other = setup_a(tmp_path, terms, url)
    a.sync("workflows")
    a.sync("monitor")
    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    b.sync("workflows")
    b.sync("monitor")

    nodes = a.wfs.get(wf["id"])["nodes"]
    nodes[0]["data"]["cron"] = "0 18 * * 5"
    a.wfs.update(wf["id"], {"nodes": nodes})
    a.sync("monitor")  # the monitor goes first; B's workflows are still the old ones
    b.sync("monitor")
    b.sync("monitor")
    assert json.loads(show(remote, MON, "monitor.json"))["schedules"][f"{wf['id']}:t1"]["cron"] == "0 18 * * 5"
    a.sync("workflows")
    b.sync("workflows")
    assert b.schedules() == a.schedules()


def test_import_rejects_bad_files_and_ignores_missing(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    mod = h.backup.modules["monitor"]
    folder = tmp_path / "clone"
    folder.mkdir()
    assert mod.import_from(folder)["changed"] == 0
    (folder / "monitor.json").write_text(json.dumps({"schedules": []}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    bad = {"format": "brain2-monitor", "version": 1,
           "schedules": {"abcdef123456:t1": {"workflow_id": "abcdef123456", "node_id": "t2", "kind": "schedule"}}}
    (folder / "monitor.json").write_text(json.dumps(bad))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    (folder / "monitor.json").write_text(json.dumps({"format": "brain2-monitor", "version": 99, "schedules": {}}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    # a clock with a timezone this computer doesn't know is skipped, never breaks the import
    ok = {"format": "brain2-monitor", "version": 1,
          "schedules": {"abcdef123456:t1": {"id": "abcdef123456:t1", "workflow_id": "abcdef123456", "node_id": "t1",
                                            "kind": "schedule", "cron": "0 9 * * *", "clock_id": "zz1",
                                            "enabled": True}},
          "clocks": {"zz1": {"name": "Nowhere", "tz": "Mars/Olympus"}}}
    (folder / "monitor.json").write_text(json.dumps(ok))
    res = mod.import_from(folder)
    assert res["clocks"] == [] and res["pending"] == ["abcdef123456:t1"]
    assert h.wfs.list() == []


def test_import_never_changes_an_existing_clock(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    mine = h.clocks.create("Home", "Europe/Rome")
    folder = tmp_path / "clone"
    folder.mkdir()
    doc = {"format": "brain2-monitor", "version": 1,
           "schedules": {"abcdef123456:t1": {"id": "abcdef123456:t1", "workflow_id": "abcdef123456", "node_id": "t1",
                                             "kind": "schedule", "cron": "0 9 * * *", "clock_id": mine["id"],
                                             "enabled": True}},
           "clocks": {mine["id"]: {"name": "Elsewhere", "tz": "Asia/Tokyo"}}}
    (folder / "monitor.json").write_text(json.dumps(doc))
    assert h.backup.modules["monitor"].import_from(folder)["clocks"] == []
    assert h.clocks.resolve(mine["id"])[0]["tz"] == "Europe/Rome"


def test_merge_keeps_both_sides_schedules():
    mod = MonitorModule.__new__(MonitorModule)
    base = {"format": "brain2-monitor", "version": 1, "clocks": {},
            "schedules": {"a:t1": {"id": "a:t1", "enabled": False}}}
    ours = json.loads(json.dumps(base))
    ours["schedules"]["b:t1"] = {"id": "b:t1", "enabled": True}
    theirs = json.loads(json.dumps(base))
    theirs["schedules"]["a:t1"]["enabled"] = True
    theirs["clocks"]["c1"] = {"name": "Tokyo", "tz": "Asia/Tokyo"}
    out = json.loads(mod.merge("monitor.json", *(json.dumps(d).encode() for d in (base, ours, theirs))))
    assert out["schedules"]["a:t1"]["enabled"] is True and "b:t1" in out["schedules"] and "c1" in out["clocks"]
    ours["schedules"]["a:t1"]["enabled"] = "x"
    assert mod.merge("monitor.json", *(json.dumps(d).encode() for d in (base, ours, theirs))) is None
    assert mod.merge("other.json", b"{}", b"{}", b"{}") is None
