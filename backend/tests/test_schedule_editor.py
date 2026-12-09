"""On Schedule editor support: Nth / last weekday in CRON, the start date, and POST /api/workflows/cron/preview."""

from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import cron as C

UTC = timezone.utc
TOKYO = ZoneInfo("Asia/Tokyo")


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


def sched_wf(env, data, enabled=True):
    wf = env.post("/api/workflows", json={"name": "Sched"}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": data}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [], "enabled": enabled})


# ---------------------------------------------------------------- Nth / last weekday
@pytest.mark.parametrize("expr,after,expected", [
    ("0 9 * * 2#2", (2026, 6, 1), (2026, 6, 9, 9)),  # second Tuesday of June 2026
    ("0 9 * * TUE#2", (2026, 6, 10), (2026, 7, 14, 9)),
    ("0 9 * * 1#1", (2026, 6, 2), (2026, 7, 6, 9)),  # first Monday
    ("0 9 * * 5L", (2026, 6, 1), (2026, 6, 26, 9)),  # last Friday
    ("0 9 * * FRIL", (2026, 6, 27), (2026, 7, 31, 9)),
    ("0 9 * * 4#5", (2026, 6, 1), (2026, 7, 30, 9)),  # fifth Thursday: June 2026 has none
    ("0 9 * * 1#1,5L", (2026, 6, 2), (2026, 6, 26, 9)),
])
def test_nth_and_last_weekday(expr, after, expected):
    got = C.next_after(expr, datetime(*after, tzinfo=UTC))
    assert got == datetime(*expected, tzinfo=UTC)


@pytest.mark.parametrize("expr", ["0 9 * * 2#0", "0 9 * * 2#6", "0 9 * * 9#1", "0 9 * * XL"])
def test_nth_errors(expr):
    with pytest.raises(C.CronError):
        C.validate(expr)


# ---------------------------------------------------------------- start date
def test_schedule_spec_reads_start():
    assert C.schedule_spec({"cron": "0 9 * * *", "start": "2026-07-01"}).start == date(2026, 7, 1)
    assert C.schedule_spec({"cron": "0 9 * * *", "start": "nope"}).start is None
    assert C.schedule_spec({"every": "daily", "time": "09:00"}).start is None


def test_save_checks_start_and_keeps_widget(env):
    r = sched_wf(env, {"cron": "0 9 * * *", "start": "July 1st"})
    assert r.status_code == 400 and "start date" in r.json()["detail"]
    widget = {"freq": "day", "interval": 1, "times": ["09:00"]}
    r = sched_wf(env, {"cron": "0 9 * * *", "start": "2026-07-01", "widget": widget, "cron_manual": 0})
    assert r.status_code == 200
    d = r.json()["nodes"][0]["data"]
    assert d["start"] == "2026-07-01" and d["widget"] == widget and d["cron_manual"] is False
    r = sched_wf(env, {"cron": "0 9 * * *", "widget": "junk", "start": ""})
    d = r.json()["nodes"][0]["data"]
    assert "widget" not in d and "start" not in d


def test_invalid_cron_cannot_be_saved_enabled(env):
    r = sched_wf(env, {"cron": "61 9 * * *"}, enabled=True)
    assert r.status_code == 400 and "Minute" in r.json()["detail"]
    r = sched_wf(env, {"cron": "0 9 30 2 *"}, enabled=True)
    assert r.status_code == 400 and "never happens" in r.json()["detail"]


def test_start_date_holds_back_ticks_and_plans(env):
    c = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    wf = sched_wf(env, {"cron": "30 8 * * 1-5", "clock_id": c["id"], "start": "2026-06-03"}).json()
    svc = env.svc
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: started.append(payload)
    svc.clock = Clock(datetime(2026, 6, 1, 23, 30, 10, tzinfo=UTC))  # Tue 2026-06-02 08:30 Tokyo: before the start
    svc.tick()
    assert started == []
    svc.clock = Clock(datetime(2026, 6, 2, 23, 30, 10, tzinfo=UTC))  # Wed 2026-06-03 08:30 Tokyo
    svc.tick()
    assert started == ["Scheduled run at 2026-06-03 08:30"]
    plan = env.get("/api/workflows/planned", params={"start": "2026-06-01T00:00:00+00:00",
                                                     "end": "2026-06-06T00:00:00+00:00"}).json()
    assert [p["at"] for p in plan if p["workflow_id"] == wf["id"]] == [
        "2026-06-02T23:30:00+00:00", "2026-06-03T23:30:00+00:00", "2026-06-04T23:30:00+00:00"]
    sched = env.get("/api/monitor/schedules", params={"workflow_id": wf["id"]}).json()
    assert sched[0]["start"] == "2026-06-03"


# ---------------------------------------------------------------- POST /api/workflows/cron/preview
def test_cron_preview_post_on_tokyo_clock(env):
    env.svc.clock = Clock(datetime(2026, 6, 5, 12, 0, tzinfo=UTC))  # Fri 21:00 in Tokyo
    c = env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    r = env.post("/api/workflows/cron/preview", json={"cron": " 30  8 * * 1-5 ", "clock_id": c["id"]}).json()
    assert r["valid"] and r["cron"] == "30 8 * * 1-5" and r["clock"] == "Tokyo" and len(r["next"]) == 5
    nxt = [datetime.fromisoformat(x) for x in r["next"]]
    assert all(t.utcoffset().total_seconds() == 9 * 3600 and (t.hour, t.minute) == (8, 30) for t in nxt)
    assert [t.day for t in nxt] == [8, 9, 10, 11, 12]  # Mon..Fri, the weekend skipped


def test_cron_preview_post_with_start_and_errors(env):
    env.svc.clock = Clock(datetime(2026, 6, 1, 10, 0, tzinfo=UTC))
    r = env.post("/api/workflows/cron/preview", json={"cron": "0 0 * * *", "count": 2, "start": "2026-06-10"}).json()
    assert r["valid"] and r["start"] == "2026-06-10"
    assert [x[:10] for x in r["next"]] == ["2026-06-10", "2026-06-11"]
    bad = env.post("/api/workflows/cron/preview", json={"cron": "0 25 * * *"}).json()
    assert bad == {"valid": False, "error": "Hour must be between 0 and 23 (got 25)", "next": []}
    empty = env.post("/api/workflows/cron/preview", json={"cron": ""}).json()
    assert empty["valid"] is False and empty["error"]
    bad_start = env.post("/api/workflows/cron/preview", json={"cron": "0 9 * * *", "start": "soon"}).json()
    assert bad_start["valid"] is False and "start date" in bad_start["error"]
    unknown = env.post("/api/workflows/cron/preview", json={"cron": "0 9 * * *", "clock_id": "gone"}).json()
    assert unknown["valid"] and unknown.get("warning")


def test_interval_preview_matches_the_scheduler_and_the_monitor(env):
    """An older "every 45 minutes" (no CRON can say it): the editor's next runs are the interval from the last run,
    the same times the monitor plans, never the CRON */45 (:00 and :45 of each hour)."""
    t0 = datetime(2026, 6, 1, 1, 1, tzinfo=UTC)
    env.svc.clock = Clock(t0)
    wf = sched_wf(env, {"every": "minutes", "minutes": 45}).json()
    body = {"interval": 45, "workflow_id": wf["id"], "node_id": "s1", "count": 3}
    # never ran: counted from now
    r = env.post("/api/workflows/cron/preview", json=body).json()
    assert r["valid"] and r["interval"] == 45 and r["label"] == "Every 45 min" and "cron" not in r
    assert [datetime.fromisoformat(x) for x in r["next"]] == [datetime(2026, 6, 1, h, m, tzinfo=UTC)
                                                             for h, m in ((1, 46), (2, 31), (3, 16))]
    env.svc.start = lambda *a, **k: None
    env.svc.tick()  # the first tick anchors the interval at now
    env.svc.clock = Clock(datetime(2026, 6, 1, 1, 50, tzinfo=UTC))
    env.svc.tick()  # 01:46 fires
    r = env.post("/api/workflows/cron/preview", json=body).json()
    nxt = [datetime.fromisoformat(x) for x in r["next"]]
    assert nxt == [datetime(2026, 6, 1, h, m, tzinfo=UTC) for h, m in ((2, 31), (3, 16), (4, 1))]
    plan = env.get("/api/workflows/planned", params={"start": "2026-06-01T01:50:00+00:00",
                                                     "end": "2026-06-01T04:30:00+00:00"}).json()
    assert [datetime.fromisoformat(p["at"]) for p in plan if p["workflow_id"] == wf["id"]] == nxt
    # a start day holds the first run back; errors are reported
    r = env.post("/api/workflows/cron/preview", json={**body, "start": "2026-06-03"}).json()
    assert r["start"] == "2026-06-03" and datetime.fromisoformat(r["next"][0]) >= datetime(2026, 6, 3, tzinfo=UTC)
    assert env.post("/api/workflows/cron/preview", json={"interval": 0}).json()["valid"] is False
    assert env.post("/api/workflows/cron/preview", json={"interval": 45, "start": "soon"}).json()["valid"] is False
