"""Clocks: the OS clock, user clocks in other timezones, and their use by schedules and the monitor."""

import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows.clocks import ClockError, ClockService, format_offset, zone


@pytest.fixture
def env(tmp_path):
    config = load_config(tmp_path / "home")
    app = create_app(config, token=None, watch=False)
    with TestClient(app) as c:
        c.config = config
        c.app = app
        yield c


def test_os_clock_is_listed_first_and_builtin(env):
    clocks = env.get("/api/clocks").json()
    assert clocks[0]["id"] == "os" and clocks[0]["builtin"] is True
    assert clocks[0]["tz"] and clocks[0]["offset"].startswith("UTC") and len(clocks[0]["time"]) == 5
    assert datetime.fromisoformat(clocks[0]["now"]).tzinfo is not None


def test_crud_persists_in_settings_and_survives_restart(env, tmp_path):
    env.put("/api/settings", json={"skin": "minimal", "fontSize": 17})
    r = env.post("/api/clocks", json={"name": "  Tokyo ", "tz": "Asia/Tokyo"})
    assert r.status_code == 201
    tokyo = r.json()
    assert tokyo["name"] == "Tokyo" and tokyo["tz"] == "Asia/Tokyo" and tokyo["offset"] == "UTC+09:00"
    assert tokyo["builtin"] is False and tokyo["offset_minutes"] == 540
    stored = json.loads(env.config.settings_path.read_text())
    assert stored["clocks"] == [{"id": tokyo["id"], "name": "Tokyo", "tz": "Asia/Tokyo"}]
    assert stored["skin"] == "minimal" and stored["fontSize"] == 17  # other keys untouched

    r = env.patch(f"/api/clocks/{tokyo['id']}", json={"name": "Tokyo office"})
    assert r.status_code == 200 and r.json()["name"] == "Tokyo office" and r.json()["tz"] == "Asia/Tokyo"
    r = env.patch(f"/api/clocks/{tokyo['id']}", json={"tz": "America/Sao_Paulo"})
    assert r.json()["tz"] == "America/Sao_Paulo"
    env.patch(f"/api/clocks/{tokyo['id']}", json={"tz": "Asia/Tokyo"})

    # A fresh app on the same config sees the clock.
    app2 = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app2) as c2:
        ids = [c["id"] for c in c2.get("/api/clocks").json()]
        assert ids == ["os", tokyo["id"]]
        assert c2.get(f"/api/clocks/{tokyo['id']}").json()["name"] == "Tokyo office"

    assert env.delete(f"/api/clocks/{tokyo['id']}").json() == {"ok": True}
    assert [c["id"] for c in env.get("/api/clocks").json()] == ["os"]
    stored = json.loads(env.config.settings_path.read_text())
    assert stored["clocks"] == [] and stored["skin"] == "minimal"
    assert env.delete(f"/api/clocks/{tokyo['id']}").status_code == 404
    assert env.patch("/api/clocks/nope", json={"name": "x"}).status_code == 404
    assert env.get("/api/clocks/nope").status_code == 404


def test_validation(env):
    assert env.post("/api/clocks", json={"name": "Mars", "tz": "Mars/Olympus"}).status_code == 400
    assert env.post("/api/clocks", json={"name": "Bad", "tz": "../../etc/passwd"}).status_code == 400
    assert env.post("/api/clocks", json={"name": "Empty", "tz": ""}).status_code == 400
    assert env.post("/api/clocks", json={"name": "  ", "tz": "Europe/Paris"}).status_code == 400
    assert env.post("/api/clocks", json={"name": "x" * 61, "tz": "Europe/Paris"}).status_code == 400
    c = env.post("/api/clocks", json={"name": "Paris", "tz": "Europe/Paris"}).json()
    r = env.patch(f"/api/clocks/{c['id']}", json={"tz": "Nowhere/City"})
    assert r.status_code == 400 and "timezone" in r.json()["detail"].lower()
    assert env.get(f"/api/clocks/{c['id']}").json()["tz"] == "Europe/Paris"
    # The OS clock can't be changed or deleted.
    assert env.patch("/api/clocks/os", json={"name": "Mine"}).status_code == 400
    assert env.delete("/api/clocks/os").status_code == 400


def test_timezones_list(env):
    tzs = env.get("/api/clocks/timezones").json()
    names = [t["tz"] for t in tzs]
    assert "Asia/Tokyo" in names and "UTC" in names and "America/New_York" in names
    assert names == sorted(names)
    assert not any(n.startswith(("posix/", "right/")) for n in names)
    tokyo = next(t for t in tzs if t["tz"] == "Asia/Tokyo")
    assert tokyo["offset"] == "UTC+09:00" and tokyo["offset_minutes"] == 540


def test_unreadable_entries_are_skipped_not_lost(env):
    env.put("/api/settings", json={"clocks": [
        {"id": "aaaa1111", "name": "Tokyo", "tz": "Asia/Tokyo"},
        {"id": "bbbb2222", "name": "Broken", "tz": "Not/AZone"},
        "garbage",
        {"name": "No id", "tz": "UTC"},
    ]})
    assert [c["id"] for c in env.get("/api/clocks").json()] == ["os", "aaaa1111"]
    # Adding one keeps what was stored (the user may fix it by hand).
    env.post("/api/clocks", json={"name": "UTC", "tz": "UTC"})
    stored = json.loads(env.config.settings_path.read_text())["clocks"]
    assert len(stored) == 5 and stored[1]["tz"] == "Not/AZone"


def test_now_for_non_local_timezone():
    class DB:
        def __init__(self):
            self.s = {"clocks": [{"id": "tok", "name": "Tokyo", "tz": "Asia/Tokyo"},
                                 {"id": "ny", "name": "NY", "tz": "America/New_York"}]}

        def get_settings(self):
            return self.s

    base = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    svc = ClockService(DB(), base=lambda: base)
    t = svc.now("tok")
    assert (t.hour, t.minute, t.utcoffset()) == (21, 0, timedelta(hours=9))
    assert t == base
    ny = svc.now("ny")
    assert ny.hour == 8 and ny.utcoffset() == timedelta(hours=-4)  # daylight saving time
    assert svc.now("os") == base and svc.now(None) == base
    assert svc.now("missing") == base  # unknown clock: OS clock
    assert svc.resolve("missing") == (None, False) and svc.resolve("os") == (None, True)
    assert format_offset(datetime(2026, 1, 1, tzinfo=ZoneInfo("Asia/Kolkata"))) == "UTC+05:30"
    with pytest.raises(ClockError):
        zone("Mars/Olympus")


def schedule_wf(env, clock_id, name="Morning report", **data):
    wf = env.post("/api/workflows", json={"name": name}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0,
              "data": {"every": "daily", "time": "09:00", "clock": clock_id, **data}}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [], "enabled": True}).json()


def test_delete_refused_while_used_by_a_schedule(env):
    c = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    wf = schedule_wf(env, c["id"])
    schedule_wf(env, c["id"], name="Evening digest")
    r = env.delete(f"/api/clocks/{c['id']}")
    assert r.status_code == 400
    assert "Morning report" in r.json()["detail"] and "Evening digest" in r.json()["detail"]
    assert any(x["id"] == c["id"] for x in env.get("/api/clocks").json())
    # Renaming is still fine; once the schedules use another clock, deleting works.
    assert env.patch(f"/api/clocks/{c['id']}", json={"name": "JP"}).status_code == 200
    for w in env.get("/api/workflows").json():
        nodes = w["nodes"]
        nodes[0]["data"]["clock"] = "os"
        env.patch(f"/api/workflows/{w['id']}", json={"nodes": nodes, "edges": []})
    assert env.delete(f"/api/clocks/{c['id']}").status_code == 200
    assert wf["id"]


def test_schedule_fires_on_its_clock(env):
    c = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    wf = schedule_wf(env, c["id"])
    svc = env.app.state.workflows
    started = []
    svc.start = lambda wid, nid, payload="", label="", wait=False, origin=None, warnings=None: started.append(
        {"wid": wid, "label": label, "warnings": warnings})
    # 09:01 in Tokyo is 00:01 UTC; the computer's clock here is UTC.
    svc.clock = lambda: datetime(2026, 6, 1, 0, 1, tzinfo=timezone.utc)
    svc.tick()
    assert len(started) == 1 and started[0]["label"] == "Daily at 09:00 (Tokyo)" and not started[0]["warnings"]
    # 09:01 UTC is 18:01 in Tokyo: nothing.
    svc._fired.clear()
    started.clear()
    svc.clock = lambda: datetime(2026, 6, 1, 9, 1, tzinfo=timezone.utc)
    svc.tick()
    assert started == []
    # The monitor plans it at the right local time.
    svc.clock = lambda: datetime(2026, 5, 31, 12, 0, tzinfo=timezone.utc)
    day = svc.monitor("2026-05-31")
    planned = [p for p in day["planned"] if p["workflow_id"] == wf["id"]]
    assert planned == []  # 09:00 Tokyo on the 31st was 00:00 UTC, already past
    day = svc.monitor("2026-06-01")
    planned = [p for p in day["planned"] if p["workflow_id"] == wf["id"]]
    assert [p["at"] for p in planned] == ["2026-06-01T00:00:00+00:00"]
    assert planned[0]["label"] == "Daily at 09:00 (Tokyo)"


def test_unknown_clock_falls_back_to_os_with_warning(env):
    wf = schedule_wf(env, "gone1234")
    svc = env.app.state.workflows
    svc.clock = lambda: datetime(2026, 6, 1, 9, 1, tzinfo=timezone.utc)
    run = None
    real_start = svc.start

    def capture(*a, **k):
        nonlocal run
        k["wait"] = True
        run = real_start(*a, **k)
        return run

    svc.start = capture
    svc.tick()
    assert run is not None and run["workflow_id"] == wf["id"]
    assert run["warnings"] and "OS clock" in run["warnings"][0]
    stored = env.get(f"/api/workflows/{wf['id']}/runs").json()[0]
    assert stored["warnings"] == run["warnings"]


def test_clock_template_reference(env):
    c = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    svc = env.app.state.workflows
    svc.clock = lambda: datetime(2026, 6, 1, 0, 30, tzinfo=timezone.utc)
    assert svc._clock_value(c["id"], "time") == "09:30"
    assert svc._clock_value(c["id"], "date") == "2026-06-01"
    assert svc._clock_value("os", "time") == "00:30"
    assert svc._clock_value("missing", "time") is None
