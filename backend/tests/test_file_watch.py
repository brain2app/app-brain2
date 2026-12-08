"""File changed (trigger.file): MD5 watch of one vault file on the monitor's watch time, baseline in state.json,
identical saves never fire, missing file = warning, no retrigger from the workflow's own writes."""

import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import filewatch as F
from brain2.workflows import monitor as M
from brain2.workflows import service as W

T0 = datetime(2026, 3, 2, 9, 0, 0, tzinfo=timezone.utc)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += timedelta(seconds=seconds)


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    (root / "Inbox").mkdir(parents=True)
    (root / "Inbox" / "Todo.md").write_text("first\n", encoding="utf-8")
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.clock = Clock(T0)
        c.wf.clock = c.clock
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        c.home = tmp_path / "home"
        yield c


def make(env, *, watch=60, path="Inbox/Todo.md", steps=None, enabled=True):
    nodes = [{"id": "f", "type": "trigger.file", "x": 0, "y": 0,
              "data": {"vault_id": env.vault["id"], "path": path, "watch_seconds": watch}}]
    edges = []
    for i, st in enumerate(steps or []):
        nodes.append({"id": f"s{i}", "x": 200, "y": 0, **st})
        edges.append({"source": "f", "target": f"s{i}"})
    wf = env.post("/api/workflows", json={"name": "Watch", "nodes": nodes, "edges": edges}).json()
    assert "id" in wf, wf
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": enabled})
    return wf


def runs(env, wf):
    env.wf.wait_idle()
    return env.wf.runs(wf["id"])


def tick(env, seconds=0):
    env.clock.advance(seconds)
    env.wf.tick()
    env.wf.wait_idle()


def write(env, text, path="Inbox/Todo.md"):
    (env.root / path).write_text(text, encoding="utf-8")


# ---------------------------------------------------------------- pure rules
def test_rules():
    assert F.watch_of({}) == 60
    assert F.watch_of({"watch_seconds": 1}) == 5
    assert F.watch_of({"watch_seconds": "90"}) == 90
    assert F.norm_path("/Inbox\\Todo.md") == "Inbox/Todo.md"
    assert F.target_of({"vault_id": "v", "path": ""}) is None
    assert F.target_of({"vault_id": "v", "path": "a.md"}) == ("v", "a.md")
    d = F.normalize({"vault_id": " v ", "path": "/a/b.md"})
    assert d == {"vault_id": "v", "path": "a/b.md", "watch_seconds": 60}
    for bad in ({"watch_seconds": "soon"}, {"watch_seconds": 0}, {"path": "../x.md"}, {"vault_id": 3}):
        with pytest.raises(F.FileWatchError):
            F.normalize(bad)
    assert F.describe({"vault_id": "v", "path": "a.md", "watch_seconds": 120}, "Notes") == "Checks Notes / a.md every 2 min"


def test_registered_in_monitor_with_watch_time(env):
    wf = make(env, watch=5)
    entries = env.get("/api/monitor/schedules", params={"workflow_id": wf["id"]}).json()
    assert len(entries) == 1
    assert entries[0]["kind"] == "file" and entries[0]["interval_seconds"] == 5
    assert W.is_when("trigger.file") and "trigger.file" not in W.RESERVED_TYPES
    assert M.SCHEDULE_KINDS["trigger.file"] == "file"


def test_bad_data_refused(env):
    nodes = [{"id": "f", "type": "trigger.file", "x": 0, "y": 0, "data": {"watch_seconds": "soon"}}]
    r = env.post("/api/workflows", json={"name": "Bad", "nodes": nodes})
    assert r.status_code == 400 and "watch time" in r.json()["detail"]


# ---------------------------------------------------------------- checks
def test_baseline_then_change_fires_once(env):
    wf = make(env, watch=60, steps=[{"type": "vault.write", "data": {"vault_id": env.vault["id"], "path": "Out.md",
                                                                      "mode": "overwrite",
                                                                      "content": "{{trigger.vault}}|{{trigger.path}}|{{trigger.content}}"}}])
    tick(env)  # first check: baseline, no run
    assert runs(env, wf) == []
    st = env.get(f"/api/workflows/{wf['id']}/watch").json()[0]
    assert st["state"] == "baseline" and st["md5"] == F.md5_text("first\n") and st["watch_seconds"] == 60
    write(env, "second\n")
    tick(env, 30)  # watch time not up yet
    assert runs(env, wf) == []
    tick(env, 30)
    rs = runs(env, wf)
    assert len(rs) == 1
    r = rs[0]
    assert r["origin"] == "automatic" and r["trigger_node"] == "f" and r["status"] == "done"
    assert r["trigger"] == "File changed: Inbox/Todo.md"
    assert r["trigger_data"] == {"vault": "Notes", "vault_id": env.vault["id"], "path": "Inbox/Todo.md"}
    assert r["steps"][0]["output"] == "second\n"
    assert (env.root / "Out.md").read_text() == "Notes|Inbox/Todo.md|second\n"
    # nothing changed: no more runs
    tick(env, 60)
    tick(env, 60)
    assert len(runs(env, wf)) == 1
    st = env.get(f"/api/workflows/{wf['id']}/watch").json()[0]
    assert st["state"] == "watching" and st["changed_at"]


def test_identical_content_does_not_fire(env):
    wf = make(env, watch=10)
    tick(env)
    write(env, "first\n")  # saved again, same bytes (mtime changes)
    tick(env, 10)
    tick(env, 10)
    assert runs(env, wf) == []


def test_watch_time_respected(env):
    wf = make(env, watch=120)
    tick(env)
    write(env, "x")
    for _ in range(5):
        tick(env, 20)  # 100 s
    assert runs(env, wf) == []
    tick(env, 20)
    assert len(runs(env, wf)) == 1


def test_scheduler_wakes_for_short_watch_times(env):
    make(env, watch=5)
    tick(env)
    assert env.wf._next_wake(20) <= 5


def test_missing_file_warns_and_never_fires(env):
    wf = make(env, watch=5, path="Inbox/Nope.md")
    tick(env)
    tick(env, 5)
    assert runs(env, wf) == []
    st = env.get(f"/api/workflows/{wf['id']}/watch").json()[0]
    assert st["state"] == "missing" and "doesn't exist" in st["warning"]
    day = env.get("/api/workflows/monitor", params={"day": "2026-03-02"}).json()
    lst = [x for x in day["listening"] if x["workflow_id"] == wf["id"]]
    assert lst[0]["state"] == "missing" and lst[0]["watch_seconds"] == 5 and lst[0]["label"].endswith("every 5 s")
    # the file appears: first sight is the baseline, a later change fires
    write(env, "hello", "Inbox/Nope.md")
    tick(env, 5)
    assert runs(env, wf) == []
    write(env, "hello again", "Inbox/Nope.md")
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_file_deleted_then_back_with_other_content_fires(env):
    wf = make(env, watch=5)
    tick(env)
    (env.root / "Inbox" / "Todo.md").unlink()
    tick(env, 5)
    assert env.get(f"/api/workflows/{wf['id']}/watch").json()[0]["state"] == "missing"
    write(env, "first\n")  # back as it was: no change
    tick(env, 5)
    assert runs(env, wf) == []
    (env.root / "Inbox" / "Todo.md").unlink()
    tick(env, 5)
    write(env, "other")
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_baseline_persisted_across_restart(env):
    wf = make(env, watch=5)
    tick(env)
    state = json.loads((env.home / "internal-workflows" / "state.json").read_text())
    key = f"{wf['id']}:f"
    assert state["watches"][key]["md5"] == F.md5_text("first\n")
    assert state["watches"][key]["path"] == "Inbox/Todo.md"
    # a new service (BRAIN2 restarted) on the same home: unchanged file = no fire, changed file = fire
    svc = W.WorkflowService(env.home, lambda e: None, vaults=env.wf.vaults, clock=Clock(T0 + timedelta(minutes=5)))
    svc.tick()
    svc.wait_idle()
    assert svc.runs(wf["id"]) == []
    write(env, "changed while closed")
    svc2 = W.WorkflowService(env.home, lambda e: None, vaults=env.wf.vaults, clock=Clock(T0 + timedelta(minutes=10)))
    svc2.tick()
    svc2.wait_idle()
    assert len(svc2.runs(wf["id"])) == 1


def test_own_writes_do_not_retrigger(env):
    wf = make(env, watch=5, steps=[{"type": "vault.write", "data": {"vault_id": env.vault["id"], "path": "Inbox/Todo.md",
                                                                     "mode": "append", "content": "seen"}}])
    tick(env)
    write(env, "user edit")
    tick(env, 5)
    rs = runs(env, wf)
    assert len(rs) == 1 and rs[0]["status"] == "done"
    assert (env.root / "Inbox" / "Todo.md").read_text() == "user edit\n\nseen"
    for _ in range(4):
        tick(env, 5)
    assert len(runs(env, wf)) == 1  # the workflow's own append never retriggers it
    # a manual run that writes the file doesn't either
    env.post(f"/api/workflows/{wf['id']}/run", json={"trigger_id": "f"})
    env.wf.wait_idle()
    tick(env, 5)
    tick(env, 5)
    assert len(runs(env, wf)) == 2
    # another workflow writing the same file does trigger it
    other = env.post("/api/workflows", json={"name": "Writer", "nodes": [
        {"id": "t", "type": "trigger.manual", "x": 0, "y": 0},
        {"id": "w", "type": "vault.write", "x": 1, "y": 0, "data": {"vault_id": env.vault["id"], "path": "Inbox/Todo.md",
                                                                     "mode": "overwrite", "content": "from elsewhere"}}],
        "edges": [{"source": "t", "target": "w"}]}).json()
    env.post(f"/api/workflows/{other['id']}/run", json={})
    env.wf.wait_idle()
    tick(env, 5)
    assert len(runs(env, wf)) == 3


def test_change_during_a_run_waits_for_the_run(env):
    wf = make(env, watch=5)
    tick(env)
    write(env, "edit")
    env.wf._live["fake-run"] = wf["id"]  # a run of the workflow is going
    try:
        tick(env, 5)
        assert env.get(f"/api/workflows/{wf['id']}/watch").json()[0]["state"] == "busy"
    finally:
        env.wf._live.pop("fake-run")
    assert runs(env, wf) == []
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_disable_drops_baseline_and_reenable_starts_fresh(env):
    wf = make(env, watch=5)
    tick(env)
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": False})
    tick(env, 5)
    assert env.get(f"/api/workflows/{wf['id']}/watch").json()[0]["state"] == "off"
    write(env, "edited while off")
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    tick(env, 5)  # fresh baseline
    assert runs(env, wf) == []
    write(env, "edited while on")
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_path_change_resets_baseline(env):
    wf = make(env, watch=5)
    tick(env)
    write(env, "b", "Inbox/Other.md")
    nodes = wf["nodes"]
    nodes[0]["data"]["path"] = "Inbox/Other.md"
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes})
    tick(env, 5)
    assert runs(env, wf) == []  # a new file: baseline
    assert env.get(f"/api/workflows/{wf['id']}/watch").json()[0]["md5"] == F.md5_text("b")


def test_manual_run_reads_the_file(env):
    wf = make(env, watch=5, enabled=False)
    r = env.post(f"/api/workflows/{wf['id']}/run", json={"trigger_id": "f"}).json()
    env.wf.wait_idle()
    r = env.wf.runs(wf["id"])[0]
    assert r["origin"] == "manual" and r["steps"][0]["output"] == "first\n"
    assert r["trigger_data"]["path"] == "Inbox/Todo.md"


def test_unset_node_waits(env):
    nodes = [{"id": "f", "type": "trigger.file", "x": 0, "y": 0, "data": {}}]
    wf = env.post("/api/workflows", json={"name": "Empty", "nodes": nodes}).json()
    assert wf["nodes"][0]["data"]["watch_seconds"] == 60
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    tick(env)
    assert runs(env, wf) == []
    assert env.get(f"/api/workflows/{wf['id']}/watch").json()[0]["state"] == "unset"


def test_delete_forgets_baseline(env):
    wf = make(env, watch=5)
    tick(env)
    env.delete(f"/api/workflows/{wf['id']}")
    state = json.loads((env.home / "internal-workflows" / "state.json").read_text())
    assert not [k for k in state["watches"] if k.startswith(wf["id"])]


def test_legacy_vault_trigger_still_runs(env):
    nodes = [{"id": "v", "type": "trigger.vault", "x": 0, "y": 0, "data": {"vault_id": env.vault["id"], "folder": "", "pattern": "*.md"}}]
    wf = env.post("/api/workflows", json={"name": "Legacy", "nodes": nodes}).json()
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    env.wf.on_event({"type": "vault.changed", "vault_id": env.vault["id"], "paths": ["Inbox/Todo.md"]})
    assert len(runs(env, wf)) == 1
