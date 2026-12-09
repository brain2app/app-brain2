"""Monitor schedule registry: monitor.json kept in sync with the workflows, rebuilt at startup."""

import json
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import INTERNAL_DIRS, load_config
from brain2.workflows import monitor as M
from brain2.workflows.service import WorkflowService

UTC = timezone.utc


@pytest.fixture
def env(tmp_path):
    home = tmp_path / "home"
    app = create_app(load_config(home), token=None, watch=False)
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.home = home
        yield c


def monitor_file(home):
    return home / "internal-monitor" / "monitor.json"


def stored(home):
    return json.loads(monitor_file(home).read_text(encoding="utf-8"))


TWO_SCHEDULES = [
    {"id": "m", "type": "trigger.manual"},
    {"id": "s1", "type": "trigger.schedule", "data": {"cron": "0 9 * * 1-5"}},
    {"id": "s2", "type": "trigger.schedule", "data": {"every": "daily", "time": "18:30", "clock": "tok1"}},
    {"id": "w", "type": "vault.write", "data": {}},
]


def test_internal_monitor_dir_created(env):
    assert "internal-monitor" in INTERNAL_DIRS
    assert (env.home / "internal-monitor").is_dir()
    assert stored(env.home) == {"version": 1, "schedules": []}


def test_two_schedules_registered_and_removed_on_delete(env):
    wf = env.post("/api/workflows", json={"name": "Two", "nodes": TWO_SCHEDULES}).json()
    data = stored(env.home)
    assert data["version"] == 1
    assert data["schedules"] == [
        {"id": f"{wf['id']}:s1", "workflow_id": wf["id"], "node_id": "s1", "kind": "schedule",
         "cron": "0 9 * * 1-5", "clock_id": "os", "enabled": False},
        {"id": f"{wf['id']}:s2", "workflow_id": wf["id"], "node_id": "s2", "kind": "schedule",
         "cron": "30 18 * * *", "clock_id": "tok1", "enabled": False},
    ]
    listed = env.get("/api/workflows").json()
    assert [w["schedule_count"] for w in listed] == [2]
    # schedule_count is computed, never written into the workflow file
    on_disk = json.loads((env.wf.root / f"{wf['id']}.json").read_text(encoding="utf-8"))
    assert "schedule_count" not in on_disk
    assert env.delete(f"/api/workflows/{wf['id']}").status_code == 200
    assert stored(env.home)["schedules"] == []


def test_update_and_enable_resync(env):
    wf = env.post("/api/workflows", json={"name": "Up", "nodes": TWO_SCHEDULES}).json()
    other = env.post("/api/workflows", json={"name": "Other", "nodes": [
        {"id": "c", "type": "trigger.calendar", "data": {"calendar_id": "cal1"}}]}).json()
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    entries = stored(env.home)["schedules"]
    assert [e["enabled"] for e in entries if e["workflow_id"] == wf["id"]] == [True, True]
    assert [e["enabled"] for e in entries if e["workflow_id"] == other["id"]] == [False]
    nodes = [TWO_SCHEDULES[0], {"id": "s1", "type": "trigger.schedule", "data": {"cron": "*/15 * * * *"}},
             {"id": "r", "type": "trigger.repo", "data": {"repo_id": "x", "watch_seconds": 120}}]
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": []})
    mine = [e for e in stored(env.home)["schedules"] if e["workflow_id"] == wf["id"]]
    assert [(e["node_id"], e["kind"], e.get("cron"), e.get("interval_seconds")) for e in mine] == [
        ("s1", "schedule", "*/15 * * * *", None), ("r", "repo", None, 120)]
    counts = {w["id"]: w["schedule_count"] for w in env.get("/api/workflows").json()}
    assert counts == {wf["id"]: 2, other["id"]: 1}
    # A failed update (bad CRON) leaves the registry as it was.
    bad = [{"id": "s9", "type": "trigger.schedule", "data": {"cron": "nope"}}]
    assert env.patch(f"/api/workflows/{wf['id']}", json={"nodes": bad, "edges": []}).status_code == 400
    assert [e for e in stored(env.home)["schedules"] if e["workflow_id"] == wf["id"]] == mine


def test_duplicate_registers_its_own_schedules(env):
    wf = env.post("/api/workflows", json={"name": "Orig", "nodes": TWO_SCHEDULES}).json()
    dup = env.post(f"/api/workflows/{wf['id']}/duplicate").json()
    entries = stored(env.home)["schedules"]
    assert sorted(e["id"] for e in entries) == sorted(
        [f"{wf['id']}:s1", f"{wf['id']}:s2", f"{dup['id']}:s1", f"{dup['id']}:s2"])
    env.delete(f"/api/workflows/{wf['id']}")
    assert [e["workflow_id"] for e in stored(env.home)["schedules"]] == [dup["id"], dup["id"]]


def test_api_lists_schedules_with_filter(env):
    a = env.post("/api/workflows", json={"name": "A", "nodes": [
        {"id": "s1", "type": "trigger.schedule", "data": {"cron": "0 8 * * *", "title": "Morning"}}]}).json()
    b = env.post("/api/workflows", json={"name": "B", "nodes": TWO_SCHEDULES}).json()
    every = env.get("/api/monitor/schedules").json()
    assert len(every) == 3
    only_a = env.get("/api/monitor/schedules", params={"workflow_id": a["id"]}).json()
    assert len(only_a) == 1 and only_a[0]["workflow"] == "A" and only_a[0]["node"] == "Morning"
    assert only_a[0]["cron"] == "0 8 * * *" and only_a[0]["kind"] == "schedule"
    assert {e["workflow_id"] for e in env.get("/api/monitor/schedules", params={"workflow_id": b["id"]}).json()} == {b["id"]}
    assert env.get("/api/monitor/schedules", params={"workflow_id": "nope"}).json() == []


def make_wf_file(home, wid, nodes, enabled=True):
    root = home / "internal-workflows"
    root.mkdir(parents=True, exist_ok=True)
    wf = {"id": wid, "name": f"WF {wid}", "enabled": enabled, "nodes": nodes, "edges": []}
    (root / f"{wid}.json").write_text(json.dumps(wf), encoding="utf-8")
    return wf


def test_rebuild_when_missing(tmp_path):
    home = tmp_path / "home"
    make_wf_file(home, "aaaaaa111111", TWO_SCHEDULES)
    make_wf_file(home, "bbbbbb222222", [{"id": "c", "type": "trigger.calendar", "data": {}}], enabled=False)
    assert not monitor_file(home).exists()
    svc = WorkflowService(home, lambda e: None)
    data = stored(home)
    assert [(e["workflow_id"], e["node_id"], e["kind"], e["enabled"]) for e in data["schedules"]] == [
        ("aaaaaa111111", "s1", "schedule", True), ("aaaaaa111111", "s2", "schedule", True),
        ("bbbbbb222222", "c", "calendar", False)]
    assert {w["id"]: w["schedule_count"] for w in svc.list()} == {"aaaaaa111111": 2, "bbbbbb222222": 1}


@pytest.mark.parametrize("content", ["{not json", "[]", '{"version": 1, "schedules": "x"}'])
def test_rebuild_when_corrupt(tmp_path, content):
    home = tmp_path / "home"
    make_wf_file(home, "aaaaaa111111", TWO_SCHEDULES)
    monitor_file(home).parent.mkdir(parents=True)
    monitor_file(home).write_text(content, encoding="utf-8")
    WorkflowService(home, lambda e: None)
    assert [e["node_id"] for e in stored(home)["schedules"]] == ["s1", "s2"]
    # the unreadable file is set aside, not lost
    assert (home / "internal-monitor" / "monitor.json.corrupt").read_text(encoding="utf-8") == content
    assert not list((home / "internal-monitor").glob(".*.tmp"))


def test_stale_entries_dropped_at_startup(tmp_path):
    home = tmp_path / "home"
    make_wf_file(home, "aaaaaa111111", TWO_SCHEDULES)
    monitor_file(home).parent.mkdir(parents=True)
    ghost = {"id": "ffffff000000:s", "workflow_id": "ffffff000000", "node_id": "s", "kind": "schedule",
             "cron": "* * * * *", "clock_id": "os", "enabled": True}
    monitor_file(home).write_text(json.dumps({"version": 1, "schedules": [ghost]}), encoding="utf-8")
    WorkflowService(home, lambda e: None)
    assert [e["workflow_id"] for e in stored(home)["schedules"]] == ["aaaaaa111111", "aaaaaa111111"]


def test_unchanged_registry_not_rewritten(tmp_path):
    home = tmp_path / "home"
    make_wf_file(home, "aaaaaa111111", TWO_SCHEDULES)
    WorkflowService(home, lambda e: None)
    f = monitor_file(home)
    before = f.stat().st_mtime_ns
    f.write_text(f.read_text(encoding="utf-8"), encoding="utf-8")  # same content, newer mtime
    mtime = f.stat().st_mtime_ns
    WorkflowService(home, lambda e: None)
    assert f.stat().st_mtime_ns == mtime and mtime >= before


def test_workflow_file_changed_on_disk_is_picked_up_by_the_scheduler(tmp_path):
    home = tmp_path / "home"
    t = datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC)
    svc = WorkflowService(home, lambda e: None, clock=lambda: t)
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: started.append((wid, nid))
    # A workflow arrives without going through the API (e.g. a sync): the next tick registers and fires it.
    make_wf_file(home, "cccccc333333", [{"id": "s", "type": "trigger.schedule", "data": {"cron": "* * * * *"}}])
    svc.tick()
    assert started == [("cccccc333333", "s")]
    assert [e["id"] for e in stored(home)["schedules"]] == ["cccccc333333:s"]


def test_scheduler_reads_registry(tmp_path):
    home = tmp_path / "home"
    t = datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC)
    svc = WorkflowService(home, lambda e: None, clock=lambda: t)
    wf = svc.create({"name": "R", "nodes": [{"id": "s", "type": "trigger.schedule", "data": {"cron": "* * * * *"}}]})
    svc.update(wf["id"], {"enabled": True})
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: started.append(nid)
    # An entry missing from the registry is not scheduled (as long as the files didn't change on disk).
    svc.registry.remove(wf["id"])
    svc.tick()
    assert started == []
    assert svc.planned(datetime(2026, 6, 1, 11, tzinfo=UTC), datetime(2026, 6, 1, 12, tzinfo=UTC)) == []
    svc.registry.sync(svc.get(wf["id"]))
    svc.tick()
    assert started == ["s"]


def test_entries_for_every_kind():
    wf = {"id": "abcdef123456", "enabled": True, "nodes": [
        {"id": "m", "type": "trigger.manual"},
        {"id": "s", "type": "trigger.schedule", "data": {"cron": "*/5  * * * *", "clock_id": "c1"}},
        {"id": "l", "type": "trigger.schedule", "data": {"every": "minutes", "minutes": 7}},
        {"id": "a", "type": "trigger.always", "data": {"interval_seconds": 30}},
        {"id": "f", "type": "trigger.file", "data": {}},
        {"id": "r", "type": "trigger.repo", "data": {"watch_seconds": "1"}},
        {"id": "c", "type": "trigger.calendar", "data": {"cron": "0 7 * * *"}},
        {"id": "v", "type": "trigger.vault", "data": {}},
        {"id": "x", "type": "agent", "data": {}},
    ]}
    got = {e["node_id"]: e for e in M.entries_for(wf)}
    assert list(got) == ["s", "l", "a", "f", "r", "c"]
    assert got["s"]["cron"] == "*/5 * * * *" and got["s"]["clock_id"] == "c1"
    assert got["l"]["interval_seconds"] == 420 and "cron" not in got["l"]
    assert got["a"] == {"id": "abcdef123456:a", "workflow_id": "abcdef123456", "node_id": "a", "kind": "always",
                        "interval_seconds": 30, "clock_id": "os", "enabled": True}
    assert got["f"]["interval_seconds"] == 60 and got["f"]["kind"] == "file"
    assert got["r"]["interval_seconds"] == M.MIN_INTERVAL_SECONDS
    assert got["c"]["cron"] == "0 7 * * *" and got["c"]["kind"] == "calendar"


@pytest.mark.parametrize("action", ["create", "update", "delete"])
def test_file_copied_in_survives_a_save_of_another_workflow(tmp_path, action):
    """A workflow file that appears on disk (sync, copy) is registered even when the app saves or deletes
    another workflow before the next scheduler tick: that save must not mark the new file as already seen."""
    home = tmp_path / "home"
    t = datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC)
    svc = WorkflowService(home, lambda e: None, clock=lambda: t)
    other = svc.create({"name": "Other"})
    svc.refresh_registry()
    make_wf_file(home, "0dd0dd0dd3aa", [
        {"id": "s1", "type": "trigger.schedule", "data": {"every": "weekdays", "time": "08:30"}},
        {"id": "s2", "type": "trigger.schedule", "data": {"cron": "* * * * *"}},
    ])
    if action == "create":
        svc.create({"name": "Probe wf"})
    elif action == "update":
        svc.update(other["id"], {"name": "Other renamed"})
    else:
        svc.delete(other["id"])
    counts = {w["id"]: w["schedule_count"] for w in svc.list()}
    assert counts["0dd0dd0dd3aa"] == 2
    assert [e["id"] for e in stored(home)["schedules"]] == ["0dd0dd0dd3aa:s1", "0dd0dd0dd3aa:s2"]
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: started.append((wid, nid))
    svc.tick()
    assert started == [("0dd0dd0dd3aa", "s2")]


def test_list_counts_schedules_of_a_file_that_appeared_on_disk(tmp_path):
    home = tmp_path / "home"
    svc = WorkflowService(home, lambda e: None)
    make_wf_file(home, "0dd0dd0dd2aa", TWO_SCHEDULES)
    assert {w["id"]: w["schedule_count"] for w in svc.list()} == {"0dd0dd0dd2aa": 2}


def test_own_saves_do_not_rebuild_the_registry(tmp_path):
    home = tmp_path / "home"
    svc = WorkflowService(home, lambda e: None)
    rebuilds = []
    real = svc.registry.rebuild
    svc.registry.rebuild = lambda wfs: rebuilds.append(1) or real(wfs)
    wf = svc.create({"name": "A", "nodes": TWO_SCHEDULES})
    svc.update(wf["id"], {"enabled": True})
    svc.list()
    svc.delete(svc.create({"name": "B"})["id"])
    svc.refresh_registry()
    assert rebuilds == []
