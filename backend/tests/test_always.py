"""Always on (trigger.always): sequential runs with a pause, no overlap, back-off after errors, stop on disable,
active window on any clock, monitor registry entry and API."""

import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import always as A
from brain2.workflows import monitor as M
from brain2.workflows.service import WorkflowError, WorkflowService

UTC = timezone.utc
TOKYO = ZoneInfo("Asia/Tokyo")


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


class FakeClocks:
    """The ClockService surface the scheduler uses: one user clock "tok" on Asia/Tokyo."""

    def resolve(self, clock_id):
        if (clock_id or "") in ("os", "local", ""):
            return None, True
        if clock_id == "tok":
            return {"id": "tok", "name": "Tokyo", "tz": "Asia/Tokyo"}, True
        return None, False

    def now(self, clock_id=None, base=None):
        c, _ = self.resolve(clock_id)
        return base.astimezone(ZoneInfo(c["tz"])) if c else base


def make(tmp_path, t, *, data=None, steps=None, enabled=True, clocks=None):
    clock = Clock(t)
    svc = WorkflowService(tmp_path / "home", lambda e: None, clock=clock, clocks=clocks)
    nodes = [{"id": "a", "type": "trigger.always", "x": 0, "y": 0, "data": data if data is not None else {"pause_seconds": 5}}]
    edges = []
    for i, st in enumerate(steps or []):
        nodes.append({"id": f"s{i}", "x": 200, "y": 0, **st})
        edges.append({"source": "a", "target": f"s{i}"})
    wf = svc.create({"name": "Loop", "nodes": nodes, "edges": edges})
    svc.update(wf["id"], {"enabled": enabled})
    return svc, wf, clock


def runs(svc, wf):
    svc.wait_idle()
    return svc.runs(wf["id"])


# ---------------------------------------------------------------- pure rules
def test_pause_defaults_and_minimum():
    assert A.pause_of({}) == 60
    assert A.pause_of({"pause_seconds": 1}) == 5
    assert A.pause_of({"pause_seconds": "90"}) == 90
    assert A.pause_of({"interval_seconds": 30}) == 30  # older drafts


def test_normalize():
    d = A.normalize({})
    assert d == {"pause_seconds": 60, "clock_id": "os"}
    d = A.normalize({"pause_seconds": 2, "window": {"from": "9:00", "to": "18:30", "weekdays": [5, 1, 7]}})
    assert d["pause_seconds"] == 5 and d["window"] == {"from": "09:00", "to": "18:30", "weekdays": [0, 1, 5]}
    assert "window" not in A.normalize({"window": None})
    assert "window" not in A.normalize({"window": {"enabled": False, "from": "09:00", "to": "10:00"}})
    for bad in ({"window": {"from": "25:00", "to": "10:00"}}, {"window": {"from": "09:00", "to": "10:00", "weekdays": []}},
                {"window": "always"}, {"pause_seconds": "soon"}):
        with pytest.raises(A.AlwaysError):
            A.normalize(bad)


def test_window_rules():
    w = A.window_of({"window": {"from": "09:00", "to": "17:00", "weekdays": [1, 2, 3, 4, 5]}})
    mon = datetime(2026, 6, 1, 9, 0, tzinfo=UTC)  # a Monday
    assert A.in_window(w, mon) and not A.in_window(w, mon.replace(hour=17)) and not A.in_window(w, mon.replace(hour=8, minute=59))
    assert not A.in_window(w, mon - timedelta(days=1))  # Sunday
    assert A.next_opening(w, mon.replace(hour=18)) == datetime(2026, 6, 2, 9, 0, tzinfo=UTC)
    assert A.next_opening(w, datetime(2026, 6, 5, 18, tzinfo=UTC)) == datetime(2026, 6, 8, 9, 0, tzinfo=UTC)  # Fri -> Mon
    # Overnight: Friday 22:00 -> Saturday 06:00 belongs to Friday.
    night = A.window_of({"window": {"from": "22:00", "to": "06:00", "weekdays": [5]}})
    fri = datetime(2026, 6, 5, 23, tzinfo=UTC)
    assert A.in_window(night, fri) and A.in_window(night, fri + timedelta(hours=6)) and not A.in_window(night, fri + timedelta(hours=7))
    assert not A.in_window(night, datetime(2026, 6, 5, 3, tzinfo=UTC))  # Friday early morning belongs to Thursday
    assert A.in_window(None, fri)


def test_backoff_delays():
    assert [A.delay_after(60, e) for e in range(0, 8)] == [60, 60, 60, 120, 240, 480, 960, 1800]
    assert A.delay_after(5, 30) == 1800
    assert A.delay_after(3600, 5) == 3600  # never shorter than the pause


def test_describe():
    assert A.describe({}) == "Always on · 1 min between runs"
    assert A.describe({"pause_seconds": 5, "window": {"from": "09:00", "to": "18:00", "weekdays": [1, 2, 3, 4, 5]}}, "Tokyo") \
        == "Always on · 5 s between runs · 09:00–18:00 weekdays (Tokyo)"


# ---------------------------------------------------------------- storage + registry
def test_saved_and_registered(tmp_path):
    svc, wf, _ = make(tmp_path, datetime(2026, 6, 1, 10, tzinfo=UTC), data={
        "pause_seconds": 2, "clock_id": "tok", "window": {"from": "09:00", "to": "18:00", "weekdays": [1, 2, 3, 4, 5]}})
    node = svc.get(wf["id"])["nodes"][0]
    assert node["data"]["pause_seconds"] == 5
    entry = svc.monitor_schedules(wf["id"])[0]
    assert entry["kind"] == "always" and entry["interval_seconds"] == 5 and entry["clock_id"] == "tok"
    assert entry["window"] == {"from": "09:00", "to": "18:00", "weekdays": [1, 2, 3, 4, 5]} and entry["enabled"] is True
    on_disk = json.loads((tmp_path / "home" / "internal-monitor" / "monitor.json").read_text())
    assert on_disk["schedules"][0]["kind"] == "always"
    assert M.entries_for({"id": "x", "enabled": False, "nodes": [{"id": "a", "type": "trigger.always", "data": {}}]})[0]["interval_seconds"] == 60


def test_invalid_window_refused(tmp_path):
    svc = WorkflowService(tmp_path / "home", lambda e: None)
    with pytest.raises(WorkflowError, match="at least one day"):
        svc.create({"name": "Bad", "nodes": [{"id": "a", "type": "trigger.always",
                                              "data": {"window": {"from": "09:00", "to": "10:00", "weekdays": []}}}]})


# ---------------------------------------------------------------- the loop
def test_sequential_runs_with_pause_and_no_overlap(tmp_path):
    t0 = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    svc, wf, clock = make(tmp_path, t0, data={"pause_seconds": 5})
    svc.tick()
    assert len(runs(svc, wf)) == 1
    first = runs(svc, wf)[0]
    assert first["trigger"] == "Always on" and first["origin"] == "automatic" and first["status"] == "done"
    svc.tick()  # pause not over yet
    clock.t = t0 + timedelta(seconds=4)
    svc.tick()
    assert len(runs(svc, wf)) == 1
    clock.t = t0 + timedelta(seconds=5)
    svc.tick()
    assert len(runs(svc, wf)) == 2
    clock.t = t0 + timedelta(seconds=10)
    svc.tick()
    assert len(runs(svc, wf)) == 3
    st = svc.always_status(wf["id"])[0]
    assert st["state"] == "waiting" and st["runs"] == 3 and st["errors"] == 0
    assert st["next_at"] == (t0 + timedelta(seconds=15)).isoformat()


def test_never_starts_while_a_run_is_going(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, tzinfo=UTC))
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: (
        started.append(nid) or {"id": f"r{len(started)}", "workflow_id": wid})
    svc.tick()
    assert started == ["a"]
    for s in range(1, 60, 10):  # the run never finishes: nothing else starts
        clock.t = datetime(2026, 6, 1, 10, 0, s, tzinfo=UTC)
        svc.tick()
    assert started == ["a"]
    assert svc.always_status(wf["id"])[0]["state"] == "running"
    # The run ends: the next one starts after the pause.
    svc._always_done({"id": "r1", "workflow_id": wf["id"], "trigger_node": "a", "status": "done"})
    svc.tick()
    assert started == ["a"]
    clock.t += timedelta(seconds=5)
    svc.tick()
    assert started == ["a", "a"]


def test_waits_for_a_manual_run_of_the_workflow(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, tzinfo=UTC))
    with svc._runs_lock:
        svc._live["manual1"] = wf["id"]  # a run started by hand is still going
    svc.tick()
    assert svc.runs(wf["id"]) == [] and svc.always_status(wf["id"])[0]["state"] == "busy"
    with svc._runs_lock:
        svc._live.pop("manual1")
    svc.tick()
    assert len(runs(svc, wf)) == 1


def test_backoff_after_three_errors_and_reset(tmp_path):
    t0 = datetime(2026, 6, 1, 10, tzinfo=UTC)
    # An Ask an echo step without an echo fails every run.
    svc, wf, clock = make(tmp_path, t0, data={"pause_seconds": 10}, steps=[{"type": "agent", "data": {}}])
    delays = []
    nxt = t0
    for _ in range(6):
        clock.t = nxt
        svc.tick()
        svc.wait_idle()
        st = svc.always_status(wf["id"])[0]
        nxt = datetime.fromisoformat(st["next_at"])
        delays.append(int((nxt - clock.t).total_seconds()))
    assert all(r["status"] == "error" for r in runs(svc, wf))
    assert delays == [10, 10, 20, 40, 80, 160]
    st = svc.always_status(wf["id"])[0]
    assert st["state"] == "backoff" and st["errors"] == 6 and st["backoff_seconds"] == 160
    # Waiting less than the back-off starts nothing.
    clock.t += timedelta(seconds=159)
    svc.tick()
    assert len(runs(svc, wf)) == 6
    # Fix the workflow: the next good run resets the back-off.
    nodes = svc.get(wf["id"])["nodes"][:1]
    svc.update(wf["id"], {"nodes": nodes, "edges": []})
    clock.t += timedelta(seconds=1)
    svc.tick()
    svc.wait_idle()
    st = svc.always_status(wf["id"])[0]
    assert st["errors"] == 0 and st["state"] == "waiting" and st["last_status"] == "done"


def test_backoff_caps_at_30_minutes():
    assert A.delay_after(60, 50) == A.MAX_BACKOFF_SECONDS == 1800


def test_disable_stops_the_loop(tmp_path):
    t0 = datetime(2026, 6, 1, 10, tzinfo=UTC)
    svc, wf, clock = make(tmp_path, t0)
    svc.tick()
    assert len(runs(svc, wf)) == 1
    svc.update(wf["id"], {"enabled": False})
    for s in range(5, 120, 5):
        clock.t = t0 + timedelta(seconds=s)
        svc.tick()
    assert len(runs(svc, wf)) == 1
    assert svc.always_status(wf["id"])[0]["state"] == "off"
    assert svc._always == {}
    assert svc.monitor_schedules(wf["id"])[0]["enabled"] is False
    # On again: the loop starts over at once.
    svc.update(wf["id"], {"enabled": True})
    svc.tick()
    assert len(runs(svc, wf)) == 2


def test_active_window_on_a_tokyo_clock(tmp_path):
    # Window 09:00–10:00 Tokyo on weekdays. 23:59 UTC Sunday = 08:59 Monday in Tokyo.
    t0 = datetime(2026, 5, 31, 23, 59, tzinfo=UTC)
    svc, wf, clock = make(tmp_path, t0, clocks=FakeClocks(), data={
        "pause_seconds": 60, "clock_id": "tok", "window": {"from": "09:00", "to": "10:00", "weekdays": [1, 2, 3, 4, 5]}})
    svc.tick()
    assert svc.runs(wf["id"]) == []
    st = svc.always_status(wf["id"])[0]
    assert st["state"] == "outside_window" and st["clock"] == "Tokyo"
    assert datetime.fromisoformat(st["next_at"]) == datetime(2026, 6, 1, 9, 0, tzinfo=TOKYO)
    assert "(Tokyo)" in st["label"]
    clock.t = datetime(2026, 6, 1, 0, 0, tzinfo=UTC)  # 09:00 Monday Tokyo
    svc.tick()
    got = runs(svc, wf)
    assert len(got) == 1 and got[0]["trigger"] == "Always on (Tokyo)"
    clock.t = datetime(2026, 6, 1, 1, 0, tzinfo=UTC)  # 10:00 Tokyo: window closed
    svc.tick()
    assert len(runs(svc, wf)) == 1
    # Friday 09:30 Tokyo runs; Saturday 09:30 Tokyo (= Friday 00:30 UTC + 1 day) doesn't.
    clock.t = datetime(2026, 6, 5, 0, 30, tzinfo=UTC)
    svc.tick()
    assert len(runs(svc, wf)) == 2
    clock.t = datetime(2026, 6, 6, 0, 30, tzinfo=UTC)
    svc.tick()
    assert len(runs(svc, wf)) == 2
    assert svc.clock_usage("tok") == ["Loop"]


def test_missing_window_clock_uses_os_clock_with_warning(tmp_path):
    t0 = datetime(2026, 6, 1, 9, 30, tzinfo=UTC)
    svc, wf, _ = make(tmp_path, t0, clocks=FakeClocks(), data={
        "clock_id": "gone", "window": {"from": "00:00", "to": "00:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]}})
    svc.tick()
    got = runs(svc, wf)
    assert len(got) == 1 and "doesn't exist" in got[0]["warnings"][0]


def test_monitor_lists_it_as_ongoing(tmp_path):
    t0 = datetime.now().astimezone()
    svc, wf, _ = make(tmp_path, t0)
    day = svc.monitor(t0.strftime("%Y-%m-%d"))
    assert [o["node_id"] for o in day["ongoing"]] == ["a"]
    assert day["ongoing"][0]["workflow"] == "Loop" and day["ongoing"][0]["state"] == "starting"
    assert day["planned"] == []
    svc.update(wf["id"], {"enabled": False})
    assert svc.monitor(t0.strftime("%Y-%m-%d"))["ongoing"] == []


def test_api(tmp_path, monkeypatch):
    monkeypatch.setenv("BRAIN2_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("BRAIN2_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("BRAIN2_SECRETS", "memory")
    app = create_app(load_config(), token="t")
    with TestClient(app) as c:
        h = {"Authorization": "Bearer t"}
        wf = c.post("/api/workflows", headers=h, json={"name": "Loop", "nodes": [
            {"id": "a", "type": "trigger.always", "x": 0, "y": 0, "data": {"pause_seconds": 30}}]}).json()
        res = c.get(f"/api/workflows/{wf['id']}/always", headers=h).json()
        assert res[0]["node_id"] == "a" and res[0]["state"] == "off" and res[0]["pause_seconds"] == 30
        bad = c.patch(f"/api/workflows/{wf['id']}", headers=h, json={"nodes": [
            {"id": "a", "type": "trigger.always", "data": {"window": {"from": "x", "to": "10:00"}}}]})
        assert bad.status_code == 400 and "window" in bad.json()["detail"]


def test_scheduler_wakes_when_a_loop_is_due(tmp_path):
    t0 = datetime(2026, 6, 1, 10, tzinfo=UTC)
    svc, wf, clock = make(tmp_path, t0, data={"pause_seconds": 7})
    assert svc._next_wake(20) == 20
    svc.tick()
    svc.wait_idle()
    assert svc._next_wake(20) == 7
    clock.t = t0 + timedelta(seconds=6, milliseconds=900)
    assert svc._next_wake(20) == 0.5  # never a busy loop
