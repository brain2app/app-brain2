"""Workflows: graph storage, runs through agents / vault writes / filters, and automatic triggers."""

from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import service as W


class FakeEchoes:
    def __init__(self):
        self.calls = []

    def run(self, echo_id, prompt, cwd=None, extra=None, wait=False, timeout=None):
        self.calls.append({"echo": echo_id, "prompt": prompt, "cwd": cwd, "extra": extra})
        return {"kind": "api", "output": f"[{echo_id}] {prompt.splitlines()[0]}"}


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.wf.echoes = FakeEchoes()
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        yield c


def graph(vault_id):
    return {
        "nodes": [
            {"id": "t1", "type": "trigger.manual", "x": 0, "y": 0},
            {"id": "a1", "type": "agent", "x": 200, "y": 0, "data": {"echo_id": "e1", "prompt": "Summarize {{input}}",
                                                                     "folder": {"kind": "vault", "id": vault_id}}},
            {"id": "f1", "type": "filter", "x": 400, "y": 0, "data": {"contains": "summarize"}},
            {"id": "w1", "type": "vault.write", "x": 600, "y": 0, "data": {"vault_id": vault_id, "path": "Out/{{date}}", "mode": "append"}},
            {"id": "f2", "type": "filter", "x": 400, "y": 200, "data": {"contains": "never-there"}},
            {"id": "w2", "type": "vault.write", "x": 600, "y": 200, "data": {"vault_id": vault_id, "path": "Never.md"}},
        ],
        "edges": [{"source": "t1", "target": "a1"}, {"source": "a1", "target": "f1"}, {"source": "f1", "target": "w1"},
                  {"source": "a1", "target": "f2"}, {"source": "f2", "target": "w2"}],
    }


def test_crud_and_validation(env):
    wf = env.post("/api/workflows", json={"name": "Daily"}).json()
    assert wf["nodes"][0]["type"] == "trigger.manual" and wf["enabled"] is False
    assert env.post("/api/workflows", json={"name": " "}).status_code == 400
    bad = {"nodes": [{"id": "t", "type": "trigger.manual"}, {"id": "u", "type": "trigger.schedule"}], "edges": [{"source": "t", "target": "u"}]}
    assert env.patch(f"/api/workflows/{wf['id']}", json=bad).status_code == 400  # nothing flows into a trigger
    assert env.patch(f"/api/workflows/{wf['id']}", json={"nodes": [{"id": "x", "type": "rocket"}]}).status_code == 400
    env.patch(f"/api/workflows/{wf['id']}", json={"name": "Renamed", "enabled": True})
    dup = env.post(f"/api/workflows/{wf['id']}/duplicate").json()
    assert dup["name"] == "Renamed copy" and dup["enabled"] is False
    env.delete(f"/api/workflows/{wf['id']}")
    assert [w["name"] for w in env.get("/api/workflows").json()] == ["Renamed copy"]
    assert env.get("/api/workflows/abcdef123456").status_code == 404


def test_run_through_agent_filter_and_vault(env):
    wf = env.post("/api/workflows", json={"name": "Digest", **graph(env.vault["id"])}).json()
    run = env.wf.start(wf["id"], payload="today's notes", wait=True)
    status = {s["node_id"]: s["status"] for s in run["steps"]}
    assert run["status"] == "done"
    assert status == {"t1": "done", "a1": "done", "f1": "done", "w1": "done", "f2": "skipped"}
    call = env.wf.echoes.calls[0]
    assert call["prompt"] == "Summarize today's notes" and call["cwd"] == str(env.root)
    assert "Digest" in call["extra"]
    out = list((env.root / "Out").glob("*.md"))
    assert len(out) == 1 and out[0].read_text() == "[e1] Summarize today's notes"
    env.wf.start(wf["id"], payload="more", wait=True)  # append mode adds below
    assert out[0].read_text().endswith("\n\n[e1] Summarize more")
    assert not (env.root / "Never.md").exists()
    assert len(env.get(f"/api/workflows/{wf['id']}/runs").json()) == 2


def test_errors_stop_the_run(env):
    wf = env.post("/api/workflows", json={"name": "Broken", "nodes": [
        {"id": "t1", "type": "trigger.manual"}, {"id": "a1", "type": "agent", "data": {}}], "edges": [{"source": "t1", "target": "a1"}]}).json()
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error" and "Pick the echo" in run["steps"][-1]["error"]


def test_vault_trigger_fires_and_ignores_own_writes(env):
    vid = env.vault["id"]
    wf = env.post("/api/workflows", json={"name": "Watch", "nodes": [
        {"id": "t1", "type": "trigger.vault", "data": {"vault_id": vid, "folder": "Inbox"}},
        {"id": "w1", "type": "vault.write", "data": {"vault_id": vid, "path": "Inbox/Log.md"}}],
        "edges": [{"source": "t1", "target": "w1"}]}).json()
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    started = []
    env.wf.start = lambda wid, tid=None, payload="", label="", wait=False: started.append((tid, payload))  # type: ignore[method-assign]
    env.wf.on_event({"type": "vault.changed", "vault_id": vid, "paths": ["Other/x.md"]})
    env.wf.on_event({"type": "vault.changed", "vault_id": vid, "paths": ["Inbox/new.md"]})
    assert started == [("t1", "Inbox/new.md")]
    env.wf._own_writes[(vid, "Inbox/Log.md")] = __import__("time").time()
    env.wf.on_event({"type": "vault.changed", "vault_id": vid, "paths": ["Inbox/Log.md"]})
    assert len(started) == 1  # a workflow's own write never re-triggers it


def test_schedules(env):
    wf = env.post("/api/workflows", json={"name": "Morning", "nodes": [
        {"id": "t1", "type": "trigger.schedule", "data": {"every": "daily", "time": "09:00"}}]}).json()
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    started = []
    env.wf.start = lambda wid, tid=None, payload="", label="", wait=False: started.append(label)  # type: ignore[method-assign]
    t = datetime(2026, 11, 27, 8, 59).astimezone()
    env.wf.clock = lambda: t
    env.wf.tick()
    assert started == []
    t = datetime(2026, 11, 27, 9, 1).astimezone()
    env.wf.tick()
    env.wf.tick()
    assert started == ["Daily at 09:00"]  # once per day


def test_render():
    assert W.render("Hi {{ input }} on {{date}} {{nope}}", {"input": "x", "date": "d"}) == "Hi x on d {{nope}}"


def test_monitor_past_runs_and_planned(env):
    wf = env.post("/api/workflows", json={"name": "Daily", "nodes": [
        {"id": "t1", "type": "trigger.manual", "x": 0, "y": 0},
        {"id": "t2", "type": "trigger.schedule", "data": {"every": "daily", "time": "23:59"}},
        {"id": "t3", "type": "trigger.schedule", "data": {"every": "minutes", "minutes": 30}},
        {"id": "t4", "type": "trigger.vault", "data": {"vault_id": env.vault["id"]}}]}).json()
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "done"
    today = datetime.now().astimezone().strftime("%Y-%m-%d")
    m = env.get("/api/workflows/monitor", params={"day": today}).json()
    assert m["today"] == today
    assert [r["id"] for r in m["runs"]] == [run["id"]] and m["runs"][0]["workflow"] == "Daily"
    # the finished run was written to the day's history file once
    hist = (env.wf.root / "history" / f"{today}.jsonl").read_text().splitlines()
    assert len(hist) == 1
    labels = [p["label"] for p in m["planned"]]
    assert "Every 30 min" in labels
    assert [x["label"] for x in m["listening"]] == ["When a note changes"]
    # a past day has no plans; a bad day is rejected
    past = env.get("/api/workflows/monitor", params={"day": "2020-01-01"}).json()
    assert past["runs"] == [] and past["planned"] == [] and past["listening"] == []
    assert env.get("/api/workflows/monitor", params={"day": "nope"}).status_code == 400
