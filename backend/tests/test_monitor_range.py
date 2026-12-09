"""The monitor's range API: GET /api/workflows/monitor?start=&end= (week / month views) and the older ?day=."""

import json
import time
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
        c.svc.clock = Clock(datetime(2026, 6, 1, 0, 0, tzinfo=UTC))  # Monday
        yield c


def sched(env, name, data, title=""):
    wf = env.post("/api/workflows", json={"name": name}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": {**data, "title": title}}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [], "enabled": True}).json()


def monitor(env, **params):
    r = env.get("/api/workflows/monitor", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def of(m, name):
    return [p for p in m["planned"] if p["workflow"] == name]


def test_week_plans_every_schedule_on_its_own_clock(env):
    tokyo = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    ny = env.post("/api/clocks", json={"name": "NY", "tz": "America/New_York"}).json()
    sched(env, "Tokyo report", {"cron": "0 9 * * 1-5", "clock_id": tokyo["id"]})
    sched(env, "NY report", {"cron": "0 9 * * *", "clock_id": ny["id"]})
    sched(env, "Local", {"cron": "30 12 * * 6"})
    m = monitor(env, start="2026-06-01", end="2026-06-07")
    assert (m["start"], m["end"], m["today"]) == ("2026-06-01", "2026-06-07", "2026-06-01")
    assert set(m) >= {"start", "end", "today", "runs", "planned", "listening", "always"}
    assert "day" not in m
    # 09:00 in Tokyo is 00:00 UTC (Monday's starts right now and counts); weekdays only
    assert [p["at"] for p in of(m, "Tokyo report")] == [f"2026-06-0{d}T00:00:00+00:00" for d in (1, 2, 3, 4, 5)]
    assert {p["clock"] for p in of(m, "Tokyo report")} == {"Tokyo"}
    # 09:00 in New York (EDT) is 13:00 UTC, every day of the week
    ny_plans = of(m, "NY report")
    assert [p["at"] for p in ny_plans] == [f"2026-06-0{d}T13:00:00+00:00" for d in range(1, 8)]
    assert [p["day"] for p in ny_plans] == [f"2026-06-0{d}" for d in range(1, 8)]
    assert ny_plans[0]["label"] == "Daily at 09:00 (NY)" and ny_plans[0]["clock_id"] == ny["id"]
    assert [(p["at"], p["clock"]) for p in of(m, "Local")] == [("2026-06-06T12:30:00+00:00", "OS clock")]
    assert [p["at"] for p in m["planned"]] == sorted(p["at"] for p in m["planned"])


def test_month_range_and_dst_on_a_clock(env):
    ny = env.post("/api/clocks", json={"name": "NY", "tz": "America/New_York"}).json()
    sched(env, "Twice a month", {"cron": "0 9 1,15 * *"})
    sched(env, "NY daily", {"cron": "0 9 * * *", "clock_id": ny["id"]})
    env.svc.clock = Clock(datetime(2026, 10, 26, 0, 0, tzinfo=UTC))
    # a six-week month grid: Oct 26 .. Dec 6 (42 days); NY leaves DST on Nov 1
    m = monitor(env, start="2026-10-26", end="2026-12-06")
    assert [p["at"] for p in of(m, "Twice a month")] == ["2026-11-01T09:00:00+00:00", "2026-11-15T09:00:00+00:00",
                                                          "2026-12-01T09:00:00+00:00"]
    hours = {p["day"]: datetime.fromisoformat(p["at"]).hour for p in of(m, "NY daily")}
    assert len(hours) == 42 and hours["2026-10-31"] == 13 and hours["2026-11-02"] == 14


def test_dense_schedules_collapse_per_day(env):
    sched(env, "Every 5", {"cron": "*/5 * * * *"})
    sched(env, "Hourly", {"cron": "0 * * * *"})
    sched(env, "Business", {"cron": "*/10 9-17 * * 1-5"})
    env.svc.clock = Clock(datetime(2026, 6, 1, 12, 0, 30, tzinfo=UTC))
    m = monitor(env, start="2026-06-01", end="2026-06-07")
    five = of(m, "Every 5")
    assert len(five) == 7 and [p["day"] for p in five] == [f"2026-06-0{d}" for d in range(1, 8)]
    # today starts from now (12:05 .. 23:55), later days are whole
    assert five[0]["at"] == "2026-06-01T12:05:00+00:00"
    assert five[0]["repeat"] == {"every": 5, "minutes": 5, "count": 143, "until": "2026-06-01T23:55:00+00:00"}
    assert five[1]["repeat"]["count"] == 288 and five[1]["at"] == "2026-06-02T00:00:00+00:00"
    # 24 a day is not dense: every run is listed
    hourly = of(m, "Hourly")
    assert len(hourly) == 11 + 24 * 6 and not any("repeat" in p for p in hourly)
    # 9:00 .. 17:50 every 10 min = 54 a weekday: collapsed; the weekend has none
    biz = of(m, "Business")
    assert [p["day"] for p in biz] == [f"2026-06-0{d}" for d in range(1, 6)]
    assert biz[1]["repeat"]["count"] == 54 and biz[1]["repeat"]["every"] == 10
    assert biz[1]["at"] == "2026-06-02T09:00:00+00:00" and biz[1]["repeat"]["until"] == "2026-06-02T17:50:00+00:00"
    assert biz[0]["repeat"]["count"] == 35  # Monday from now: 12:10 .. 17:50


def test_interval_schedule_is_planned_across_the_range(env):
    sched(env, "Every 2 h", {"every": "minutes", "minutes": 120})
    m = monitor(env, start="2026-06-01", end="2026-06-03")
    plans = of(m, "Every 2 h")
    assert len(plans) == 11 + 12 + 12 and not any("repeat" in p for p in plans)


def test_minute_schedule_over_42_days_is_fast(env):
    sched(env, "Every minute", {"cron": "* * * * *"})
    t = time.monotonic()
    m = monitor(env, start="2026-06-01", end="2026-07-12")
    assert time.monotonic() - t < 10
    plans = of(m, "Every minute")
    assert len(plans) == 42 and all(p["repeat"]["count"] == 1440 for p in plans)
    assert plans[0]["repeat"]["count"] == 1440  # 00:00 is now and counts, like any run due now


def test_range_limits(env):
    assert env.get("/api/workflows/monitor", params={"start": "2026-06-01", "end": "2026-07-12"}).status_code == 200
    r = env.get("/api/workflows/monitor", params={"start": "2026-06-01", "end": "2026-07-13"})
    assert r.status_code == 400 and "42 days" in r.text
    assert env.get("/api/workflows/monitor", params={"start": "2026-06-02", "end": "2026-06-01"}).status_code == 400
    assert env.get("/api/workflows/monitor", params={"start": "2026-6-1x", "end": "2026-06-01"}).status_code == 400
    assert env.get("/api/workflows/monitor").status_code == 400
    # start alone = that one day
    m = monitor(env, start="2026-06-03")
    assert m["start"] == m["end"] == "2026-06-03"


def test_past_range_has_no_plans_and_route_is_not_a_workflow_id(env):
    sched(env, "Daily", {"cron": "0 9 * * *"})
    env.svc.clock = Clock(datetime(2026, 6, 10, 0, 0, tzinfo=UTC))
    m = monitor(env, start="2026-06-01", end="2026-06-07")
    assert m["planned"] == [] and m["listening"] == [] and m["always"] == []


def test_legacy_day_param_still_works(env):
    sched(env, "Often", {"cron": "*/20 * * * *"})
    env.svc.clock = Clock(datetime(2026, 6, 1, 22, 0, 30, tzinfo=UTC))
    m = monitor(env, day="2026-06-01")
    assert m["day"] == "2026-06-01" and m["today"] == "2026-06-01" and "ongoing" in m
    assert m["start"] == m["end"] == "2026-06-01"
    plans = of(m, "Often")
    assert len(plans) == 1 and plans[0]["repeat"] == {"minutes": 20, "count": 5}  # the day view's own folding
    assert env.get("/api/workflows/monitor", params={"day": "nope"}).status_code == 400


def test_runs_in_range_with_origin_trigger_node_and_duration(env):
    wf = sched(env, "Report", {"cron": "0 9 * * *"}, title="Morning")
    hist = env.svc.root / "history"
    hist.mkdir(parents=True, exist_ok=True)

    def line(rid, day, started, finished, status, trigger="Every day", node="s1", origin=None):
        r = {"id": rid, "workflow_id": wf["id"], "workflow": "Old name", "trigger": trigger, "trigger_node": node,
             "status": status, "started_at": started, "finished_at": finished, "steps": 1, "error": None}
        if origin:
            r["origin"] = origin
        with (hist / f"{day}.jsonl").open("a") as fh:
            fh.write(json.dumps(r) + "\n")

    line("r1", "2026-06-02", "2026-06-02T09:00:00+00:00", "2026-06-02T09:00:12.5+00:00", "done", origin="automatic")
    line("r2", "2026-06-04", "2026-06-04T10:00:00+00:00", "2026-06-04T10:01:00+00:00", "error", trigger="Run now", node=None)
    line("r3", "2026-06-09", "2026-06-09T10:00:00+00:00", "2026-06-09T10:01:00+00:00", "done")  # outside
    (hist / "2026-06-03.jsonl").write_text("not json\n")
    m = monitor(env, start="2026-06-01", end="2026-06-07")
    assert [r["id"] for r in m["runs"]] == ["r2", "r1"]
    r2, r1 = m["runs"]
    assert r1["workflow"] == "Report" and r1["origin"] == "automatic" and r1["trigger_node"] == "s1"
    assert r1["trigger_node_name"] == "Morning" and r1["duration_seconds"] == 12.5 and r1["status"] == "done"
    assert r2["origin"] == "manual" and r2["trigger_node_name"] is None and r2["duration_seconds"] == 60
    assert r2["status"] == "error"
