"""Edge cases of the monitor's range API: day attribution on a non-UTC computer zone and DST days in the OS zone."""

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config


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
        yield c


def sched(env, name, data):
    wf = env.post("/api/workflows", json={"name": name}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": data}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [], "enabled": True}).json()


def of(m, name):
    return [p for p in m["planned"] if p["workflow"] == name]


def test_tokyo_morning_lands_on_the_previous_local_day(env):
    env.svc.clock = Clock(datetime(2026, 12, 7, 0, 0, tzinfo=ZoneInfo("America/Sao_Paulo")))
    tokyo = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    sched(env, "Tokyo 9", {"cron": "0 9 * * 1", "clock_id": tokyo["id"]})  # Mondays 09:00 in Tokyo
    m = env.get("/api/workflows/monitor", params={"start": "2026-12-07", "end": "2026-12-13"}).json()
    # Monday 14 Dec 09:00 JST = Sunday 13 Dec 21:00 in Sao Paulo
    assert [(p["at"], p["day"], p["clock"]) for p in of(m, "Tokyo 9")] == [
        ("2026-12-13T21:00:00-03:00", "2026-12-13", "Tokyo")]


def test_dense_counts_follow_os_zone_dst_days(env):
    ny = ZoneInfo("America/New_York")
    env.svc.clock = Clock(datetime(2026, 10, 31, 0, 0, tzinfo=ny))
    sched(env, "Every 5", {"cron": "*/5 * * * *"})
    m = env.get("/api/workflows/monitor", params={"start": "2026-10-31", "end": "2026-11-02"}).json()
    counts = {p["day"]: p["repeat"]["count"] for p in of(m, "Every 5")}
    assert counts == {"2026-10-31": 288, "2026-11-01": 300, "2026-11-02": 288}  # Nov 1 has 25 hours


def test_start_alone_is_one_day_and_today_is_local(env):
    env.svc.clock = Clock(datetime(2026, 12, 8, 23, 30, tzinfo=ZoneInfo("America/Sao_Paulo")))  # 02:30 UTC next day
    sched(env, "Hourly", {"cron": "0 * * * *"})
    m = env.get("/api/workflows/monitor", params={"start": "2026-12-09"}).json()
    assert (m["start"], m["end"], m["today"]) == ("2026-12-09", "2026-12-09", "2026-12-08")
    assert len(of(m, "Hourly")) == 24
