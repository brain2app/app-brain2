"""The Monitor's execution log: GET /api/workflows/history (filters, pagination, inferred origins)."""

import json
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config

UTC = ZoneInfo("UTC")


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


@pytest.fixture()
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        c.svc = app.state.workflows
        c.svc.clock = Clock(datetime(2026, 6, 10, 12, 0, tzinfo=UTC))
        yield c


def make(env, name):
    wf = env.post("/api/workflows", json={"name": name}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": {"cron": "0 9 * * *", "title": "Morning"}},
             {"id": "m1", "type": "trigger.manual", "x": 0, "y": 100, "data": {}}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": []}).json()


def line(env, wf, rid, started, status="done", trigger="Every day", node="s1", origin=None, finished=None):
    hist = env.svc.root / "history"
    hist.mkdir(parents=True, exist_ok=True)
    r = {"id": rid, "workflow_id": wf["id"], "workflow": wf["name"], "trigger": trigger, "trigger_node": node,
         "status": status, "started_at": started, "finished_at": finished, "steps": 2, "error": None}
    if origin:
        r["origin"] = origin
    with (hist / f"{started[:10]}.jsonl").open("a") as fh:
        fh.write(json.dumps(r) + "\n")


def history(env, **params):
    r = env.get("/api/workflows/history", params=params)
    assert r.status_code == 200, r.text
    return r.json()


@pytest.fixture()
def seeded(env):
    a, b = make(env, "Alpha"), make(env, "Beta")
    line(env, a, "a1", "2026-06-01T09:00:00+00:00", origin="automatic", finished="2026-06-01T09:00:04+00:00")
    line(env, a, "a2", "2026-06-02T10:00:00+00:00", status="error", trigger="Run now", node="m1", origin="manual")
    line(env, b, "b1", "2026-06-02T11:00:00+00:00", origin="automatic")
    # Lines written before origins existed: "Run now" is manual, anything else automatic.
    line(env, b, "b2", "2026-06-03T08:00:00+00:00", trigger="Run now", node=None)
    line(env, b, "b3", "2026-06-03T09:00:00+00:00", status="stopped", trigger="Every day")
    line(env, a, "old", "2026-05-20T09:00:00+00:00")  # outside the range
    (env.svc.root / "history" / "2026-06-02.jsonl").open("a").write("not json\n[1, 2]\n")
    return a, b


def test_lists_runs_newest_first_with_origin(env, seeded):
    h = history(env, start="2026-06-01", end="2026-06-07")
    assert [r["id"] for r in h["runs"]] == ["b3", "b2", "b1", "a2", "a1"]
    assert (h["start"], h["end"], h["total"], h["offset"], h["limit"]) == ("2026-06-01", "2026-06-07", 5, 0, 50)
    assert h["counts"] == {"all": 5, "manual": 2, "automatic": 3}
    by = {r["id"]: r for r in h["runs"]}
    assert by["b2"]["origin"] == "manual" and by["b3"]["origin"] == "automatic"  # inferred
    assert by["a1"]["trigger_node_name"] == "Morning" and by["a1"]["duration_seconds"] == 4
    assert by["a2"]["trigger_node"] == "m1" and by["a2"]["workflow"] == "Alpha"


def test_filters(env, seeded):
    a, b = seeded
    rng = {"start": "2026-06-01", "end": "2026-06-07"}
    assert [r["id"] for r in history(env, **rng, origin="manual")["runs"]] == ["b2", "a2"]
    assert [r["id"] for r in history(env, **rng, origin="automatic")["runs"]] == ["b3", "b1", "a1"]
    h = history(env, **rng, workflow_id=a["id"])
    assert [r["id"] for r in h["runs"]] == ["a2", "a1"] and h["counts"] == {"all": 2, "manual": 1, "automatic": 1}
    assert [r["id"] for r in history(env, **rng, status="error")["runs"]] == ["a2"]
    h = history(env, **rng, workflow_id=b["id"], origin="automatic", status="stopped")
    assert [r["id"] for r in h["runs"]] == ["b3"] and h["total"] == 1
    # counts ignore the origin filter, so the switch shows both numbers
    assert h["counts"] == {"all": 1, "manual": 0, "automatic": 1}
    # empty filters mean "any"
    assert history(env, **rng, origin="", status="", workflow_id="")["total"] == 5


def test_pagination(env, seeded):
    rng = {"start": "2026-06-01", "end": "2026-06-07"}
    p1 = history(env, **rng, limit=2)
    p2 = history(env, **rng, limit=2, offset=2)
    p3 = history(env, **rng, limit=2, offset=4)
    assert [r["id"] for r in p1["runs"] + p2["runs"] + p3["runs"]] == ["b3", "b2", "b1", "a2", "a1"]
    assert p1["total"] == p2["total"] == p3["total"] == 5
    assert history(env, **rng, limit=2, offset=10)["runs"] == []


def test_single_day_and_running_runs_from_run_lists(env, seeded):
    a, _ = seeded
    # A run still going is only in the workflow's run list (history is written when it ends).
    runs_file = env.svc.root / f"{a['id']}.runs.json"
    runs_file.write_text(json.dumps([{"id": "live", "workflow_id": a["id"], "trigger": "Run now", "origin": "manual",
                                      "trigger_node": "m1", "status": "running", "started_at": "2026-06-03T10:00:00+00:00",
                                      "finished_at": None, "steps": []}]))
    h = history(env, start="2026-06-03")
    assert [r["id"] for r in h["runs"]] == ["live", "b3", "b2"]
    assert h["runs"][0]["status"] == "running" and h["runs"][0]["duration_seconds"] is None
    assert [r["id"] for r in history(env, start="2026-06-03", status="running")["runs"]] == ["live"]


def test_validation(env):
    bad = [
        {"start": "nope"},
        {"start": "2026-06-07", "end": "2026-06-01"},
        {"start": "2025-01-01", "end": "2026-06-01"},
        {"start": "2026-06-01", "origin": "robot"},
        {"start": "2026-06-01", "status": "weird"},
        {"start": "2026-06-01", "limit": 0},
        {"start": "2026-06-01", "limit": 500},
        {"start": "2026-06-01", "offset": -1},
    ]
    for params in bad:
        assert env.get("/api/workflows/history", params=params).status_code == 400, params
    assert env.get("/api/workflows/history").status_code == 422  # start is required
    assert history(env, start="2026-06-01")["runs"] == []


def test_real_runs_are_logged_with_their_origin(env):
    wf = make(env, "Gamma")
    env.post(f"/api/workflows/{wf['id']}/run", json={})
    assert env.svc.wait_idle()
    env.svc.start(wf["id"], "s1", "", "Every day", wait=True, origin="automatic")
    today = datetime.now().astimezone().strftime("%Y-%m-%d")
    h = history(env, start=today, workflow_id=wf["id"])
    assert sorted(r["origin"] for r in h["runs"]) == ["automatic", "manual"]
    assert h["counts"] == {"all": 2, "manual": 1, "automatic": 1}
