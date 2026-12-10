"""Pause background workflows (W4-27, menu bar / tray): no automatic run starts while paused, what falls due
meanwhile is skipped (not run late on resume), manual runs still work, the state survives a restart and is
published as ``workflows.paused``."""

import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows.service import WorkflowService, WorkflowsPaused

UTC = timezone.utc


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def make(tmp_path, t, events=None):
    clock = Clock(t)
    svc = WorkflowService(tmp_path / "home", (events.append if events is not None else (lambda e: None)), clock=clock)
    wf = svc.create({"name": "Every minute", "nodes": [
        {"id": "s", "type": "trigger.schedule", "x": 0, "y": 0, "data": {"cron": "* * * * *", "clock_id": "os"}},
        {"id": "m", "type": "trigger.manual", "x": 0, "y": 100},
    ], "edges": []})
    svc.update(wf["id"], {"enabled": True})
    return svc, wf, clock


def runs(svc, wf):
    svc.wait_idle()
    return svc.runs(wf["id"])


def test_paused_skips_automatic_runs_and_resume_does_not_catch_up(tmp_path):
    events: list[dict] = []
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, 0, 30, tzinfo=UTC), events)
    svc.tick()
    assert [r["origin"] for r in runs(svc, wf)] == ["automatic"]

    state = svc.set_paused(True)
    assert state["paused"] is True and state["since"]
    assert events[-1]["type"] == "workflows.paused" and events[-1]["paused"] is True
    for minute in (1, 2, 3):
        clock.t = datetime(2026, 6, 1, 10, minute, 30, tzinfo=UTC)
        svc.tick()
    assert len(runs(svc, wf)) == 1  # nothing automatic while paused

    # manual runs still work
    svc.start(wf["id"], "m", origin="manual", wait=True)
    assert len(runs(svc, wf)) == 2

    last = svc.pause_state()["last"]
    assert last["workflow_id"] == wf["id"] and last["status"] == "done"
    svc.set_paused(False)
    assert events[-1] == {"type": "workflows.paused", "paused": False, "since": None}
    svc.tick()  # same minute (10:03) as the last paused tick: consumed, not run late
    assert len(runs(svc, wf)) == 2
    clock.t = datetime(2026, 6, 1, 10, 4, 30, tzinfo=UTC)
    svc.tick()
    assert [r["origin"] for r in runs(svc, wf)][0] == "automatic" and len(runs(svc, wf)) == 3


def test_direct_automatic_start_is_refused(tmp_path):
    svc, wf, _ = make(tmp_path, datetime(2026, 6, 1, 10, 0, 30, tzinfo=UTC))
    svc.set_paused(True)
    with pytest.raises(WorkflowsPaused):
        svc.start(wf["id"], "s", "x", "Scheduled", origin="automatic")
    # a vault change event doesn't start anything either (and doesn't raise)
    svc.on_event({"type": "vault.changed", "vault_id": "v", "paths": ["a.md"]})
    assert runs(svc, wf) == []


def test_pause_is_idempotent_and_survives_restart(tmp_path):
    events: list[dict] = []
    svc, wf, _ = make(tmp_path, datetime(2026, 6, 1, 10, 0, 30, tzinfo=UTC), events)
    first = svc.set_paused(True)
    n = len(events)
    again = svc.set_paused(True)
    assert again["since"] == first["since"] and len(events) == n  # no second event
    state = json.loads((tmp_path / "home" / "internal-workflows" / "state.json").read_text())
    assert state["paused"]["since"] == first["since"]

    svc2 = WorkflowService(tmp_path / "home", lambda e: None, clock=Clock(datetime(2026, 6, 1, 11, 0, 30, tzinfo=UTC)))
    assert svc2.is_paused() and svc2.pause_state()["since"] == first["since"]
    svc2.tick()
    assert runs(svc2, wf) == []
    svc2.set_paused(False)
    svc3 = WorkflowService(tmp_path / "home", lambda e: None)
    assert not svc3.is_paused()


def test_old_state_file_without_pause_loads_unpaused(tmp_path):
    root = tmp_path / "home" / "internal-workflows"
    root.mkdir(parents=True)
    (root / "state.json").write_text(json.dumps({"version": 1, "schedules": {"x:y": {"last": "2026-01-01T00:00:00+00:00"}}}))
    svc = WorkflowService(tmp_path / "home", lambda e: None)
    assert svc.pause_state() == {"paused": False, "since": None, "running": [], "last": None}
    svc.set_paused(True)
    state = json.loads((root / "state.json").read_text())
    assert state["schedules"] == {"x:y": {"last": "2026-01-01T00:00:00+00:00"}}  # other state kept


def test_always_on_waits_while_paused(tmp_path):
    t = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    clock = Clock(t)
    svc = WorkflowService(tmp_path / "home", lambda e: None, clock=clock)
    wf = svc.create({"name": "Loop", "nodes": [
        {"id": "a", "type": "trigger.always", "x": 0, "y": 0, "data": {"pause_seconds": 5}}], "edges": []})
    svc.update(wf["id"], {"enabled": True})
    svc.set_paused(True)
    svc.tick()
    assert runs(svc, wf) == []
    assert svc._next_wake(20) >= 0.5
    svc.set_paused(False)
    clock.t = t + timedelta(seconds=10)
    svc.tick()
    assert len(runs(svc, wf)) == 1


@pytest.fixture
def client(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token="secret", watch=False)
    with TestClient(app) as c:
        c.headers["Authorization"] = "Bearer secret"
        yield c


def test_api_and_live_event(client):
    assert client.get("/api/workflows/pause").json() == {"paused": False, "since": None, "running": [], "last": None}
    assert client.get("/api/workflows/pause", headers={"Authorization": "Bearer wrong"}).status_code == 401
    with client.websocket_connect("/api/events?token=secret") as ws:
        r = client.put("/api/workflows/pause", json={"paused": True})
        assert r.status_code == 200 and r.json()["paused"] is True
        ev = ws.receive_json()
        assert ev["type"] == "workflows.paused" and ev["paused"] is True and ev["since"]
    assert client.get("/api/workflows/pause").json()["paused"] is True
    assert client.put("/api/workflows/pause", json={"paused": "nope"}).status_code == 422
    assert client.put("/api/workflows/pause", json={"paused": False}).json()["paused"] is False
    # the workflow list still works (the route doesn't shadow /api/workflows/{id})
    assert client.get("/api/workflows").status_code == 200
