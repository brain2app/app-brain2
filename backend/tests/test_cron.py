"""CRON engine: parsing, next times (incl. DST on non-OS clocks), legacy conversion and the scheduler tick."""

from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import cron as C
from brain2.workflows.service import WorkflowError, WorkflowService

UTC = timezone.utc
LIS = ZoneInfo("Europe/Lisbon")
NY = ZoneInfo("America/New_York")
TOKYO = ZoneInfo("Asia/Tokyo")


# ---------------------------------------------------------------- next times
NEXT_CASES = [
    # expr, after (UTC wall), expected next (UTC wall)
    ("* * * * *", (2026, 6, 1, 10, 0, 30), (2026, 6, 1, 10, 1)),
    ("* * * * *", (2026, 6, 1, 10, 0), (2026, 6, 1, 10, 1)),  # strictly after
    ("*/15 * * * *", (2026, 6, 1, 10, 7), (2026, 6, 1, 10, 15)),
    ("*/15 * * * *", (2026, 6, 1, 10, 45), (2026, 6, 1, 11, 0)),
    ("5,35 * * * *", (2026, 6, 1, 10, 10), (2026, 6, 1, 10, 35)),
    ("0 9-17/4 * * *", (2026, 6, 1, 10, 0), (2026, 6, 1, 13, 0)),
    ("0 9-17/4 * * *", (2026, 6, 1, 17, 0), (2026, 6, 2, 9, 0)),
    ("10/20 * * * *", (2026, 6, 1, 10, 31), (2026, 6, 1, 10, 50)),
    ("30 8 * * 1-5", (2026, 6, 5, 9, 0), (2026, 6, 8, 8, 30)),  # Fri after -> Mon
    ("30 8 * * MON-FRI", (2026, 6, 5, 9, 0), (2026, 6, 8, 8, 30)),
    ("0 0 * * SUN", (2026, 6, 1, 0, 0), (2026, 6, 7, 0, 0)),
    ("0 0 * * 7", (2026, 6, 1, 0, 0), (2026, 6, 7, 0, 0)),  # 7 is Sunday too
    ("0 12 1 jan,jul *", (2026, 6, 1, 0, 0), (2026, 7, 1, 12, 0)),
    ("0 0 13 * 5", (2026, 6, 1, 0, 0), (2026, 6, 5, 0, 0)),  # day 13 OR Friday
    ("0 0 */10 * *", (2026, 6, 1, 0, 0), (2026, 6, 11, 0, 0)),  # restricted dom with *: AND with dow=*
    ("0 0 29 2 *", (2026, 6, 1, 0, 0), (2028, 2, 29, 0, 0)),
    ("@hourly", (2026, 6, 1, 10, 30), (2026, 6, 1, 11, 0)),
    ("@daily", (2026, 6, 1, 10, 30), (2026, 6, 2, 0, 0)),
    ("@weekly", (2026, 6, 1, 10, 30), (2026, 6, 7, 0, 0)),
    ("@monthly", (2026, 6, 1, 10, 30), (2026, 7, 1, 0, 0)),
    ("@yearly", (2026, 6, 1, 10, 30), (2027, 1, 1, 0, 0)),
    ("59 23 31 12 *", (2026, 12, 31, 23, 59), (2027, 12, 31, 23, 59)),
]


@pytest.mark.parametrize("expr,after,expected", NEXT_CASES)
def test_next_after_table(expr, after, expected):
    got = C.next_after(expr, datetime(*after, tzinfo=UTC))
    assert got == datetime(*expected, tzinfo=UTC)


def test_next_after_on_a_non_os_clock():
    # 09:00 in Tokyo is 00:00 UTC; asked at 12:00 UTC on May 31 -> 00:00 UTC on June 1.
    got = C.next_after("0 9 * * *", datetime(2026, 5, 31, 12, 0, tzinfo=UTC), tz=TOKYO)
    assert got.tzinfo == TOKYO and got.hour == 9
    assert got.astimezone(UTC) == datetime(2026, 6, 1, 0, 0, tzinfo=UTC)
    # Weekdays are the clock's weekdays: Monday 08:00 Tokyo is Sunday 23:00 UTC.
    got = C.next_after("0 8 * * 1", datetime(2026, 6, 6, 0, 0, tzinfo=UTC), tz=TOKYO)
    assert got.astimezone(UTC) == datetime(2026, 6, 7, 23, 0, tzinfo=UTC)


# ---------------------------------------------------------------- DST
def test_dst_spring_forward_new_york():
    # 2026-03-08: 02:00 EST jumps to 03:00 EDT. A daily 02:30 runs once, right after the jump.
    day = C.occurrences("30 2 * * *", datetime(2026, 3, 7, 12, tzinfo=NY), datetime(2026, 3, 9, 12, tzinfo=NY))
    assert [t.astimezone(UTC) for t in day] == [datetime(2026, 3, 8, 7, 30, tzinfo=UTC), datetime(2026, 3, 9, 6, 30, tzinfo=UTC)]
    assert day[0].astimezone(NY).hour == 3
    # A daily 09:00 stays 09:00 local on both sides of the change.
    nine = C.occurrences("0 9 * * *", datetime(2026, 3, 7, tzinfo=NY), datetime(2026, 3, 10, tzinfo=NY))
    assert [t.hour for t in nine] == [9, 9, 9]
    assert [t.astimezone(UTC).hour for t in nine] == [14, 13, 13]
    # Every 30 min: no duplicate instants across the gap.
    half = C.occurrences("*/30 * * * *", datetime(2026, 3, 8, 1, 0, tzinfo=NY), datetime(2026, 3, 8, 4, 0, tzinfo=NY))
    assert [t.strftime("%H:%M") for t in half] == ["01:00", "01:30", "03:00", "03:30"]


def test_dst_fall_back_new_york():
    # 2026-11-01: 02:00 EDT goes back to 01:00 EST. A fixed 01:30 runs once (the first one).
    once = C.occurrences("30 1 * * *", datetime(2026, 11, 1, tzinfo=NY), datetime(2026, 11, 2, tzinfo=NY))
    assert [t.astimezone(UTC) for t in once] == [datetime(2026, 11, 1, 5, 30, tzinfo=UTC)]
    # An every-hour job runs in both 01:xx hours.
    hourly = C.occurrences("30 * * * *", datetime(2026, 11, 1, 0, 0, tzinfo=NY), datetime(2026, 11, 1, 4, 0, tzinfo=NY))
    assert [t.astimezone(UTC).strftime("%H:%M") for t in hourly] == ["04:30", "05:30", "06:30", "07:30", "08:30"]
    # next_after walks through the repeated hour in order.
    a = C.next_after("30 * * * *", datetime(2026, 11, 1, 5, 40, tzinfo=UTC), tz=NY)
    assert a.astimezone(UTC) == datetime(2026, 11, 1, 6, 30, tzinfo=UTC) and a.fold == 1


def test_dst_lisbon():
    # 2026-03-29: 01:00 WET jumps to 02:00 WEST.
    t = C.next_after("30 1 * * *", datetime(2026, 3, 29, 0, 0, tzinfo=LIS))
    assert t.astimezone(UTC) == datetime(2026, 3, 29, 1, 30, tzinfo=UTC)  # = 02:30 WEST, right after the jump
    nine = C.occurrences("0 9 * * *", datetime(2026, 3, 28, tzinfo=LIS), datetime(2026, 3, 31, tzinfo=LIS))
    assert [t.astimezone(UTC).hour for t in nine] == [9, 8, 8]
    # 2026-10-25: 02:00 WEST goes back to 01:00 WET; a fixed 01:15 runs once.
    once = C.occurrences("15 1 * * *", datetime(2026, 10, 25, tzinfo=LIS), datetime(2026, 10, 26, tzinfo=LIS))
    assert len(once) == 1 and once[0].astimezone(UTC) == datetime(2026, 10, 25, 0, 15, tzinfo=UTC)
    # The day after, 09:00 is 09:00 UTC again.
    assert C.next_after("0 9 * * *", datetime(2026, 10, 25, 12, tzinfo=LIS)).astimezone(UTC) == datetime(2026, 10, 26, 9, tzinfo=UTC)


def test_occurrences_range_and_limit():
    occ = C.occurrences("0 * * * *", datetime(2026, 6, 1, tzinfo=UTC), datetime(2026, 6, 2, tzinfo=UTC))
    assert len(occ) == 24 and occ[0] == datetime(2026, 6, 1, tzinfo=UTC)  # start included, end excluded
    assert len(C.occurrences("* * * * *", datetime(2026, 6, 1, tzinfo=UTC), datetime(2026, 6, 30, tzinfo=UTC), limit=10)) == 10
    assert C.occurrences("* * * * *", datetime(2026, 6, 2, tzinfo=UTC), datetime(2026, 6, 1, tzinfo=UTC)) == []


# ---------------------------------------------------------------- parsing
@pytest.mark.parametrize("bad", ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *",
                                 "* * * 13 *", "* * * * 8", "*/0 * * * *", "5-1 * * * *", "a * * * *",
                                 "1,,2 * * * *", "? * * * *", "* * * FOO *", "0 0 30 2 *", "0 0 31 4,6,9,11 *"])
def test_invalid_expressions(bad):
    with pytest.raises(C.CronError):
        C.validate(bad)


def test_parse_normalizes_and_describes():
    assert C.validate("  0   9 * *  * ") == "0 9 * * *"
    assert C.parse("@daily").expr == "0 0 * * *"
    assert C.parse("0 9 ? * mon").dows == frozenset({1})
    assert C.describe("0 9 * * *") == "Daily at 09:00"
    assert C.describe("30 7 * * 1-5") == "Weekdays at 07:30"
    assert C.describe("*/15 * * * *") == "Every 15 min"
    assert C.describe("* * * * *") == "Every minute"
    assert C.describe("0 * * * *") == "Every hour"
    assert C.describe("0 9 1 * *") == "CRON 0 9 1 * *"


# ---------------------------------------------------------------- legacy conversion
@pytest.mark.parametrize("data,cron,interval", [
    ({"every": "daily", "time": "09:00"}, "0 9 * * *", None),
    ({"time": "18:45"}, "45 18 * * *", None),  # "daily" was the default
    ({}, "0 9 * * *", None),  # default time 09:00
    ({"every": "weekdays", "time": "07:05"}, "5 7 * * 1-5", None),
    ({"every": "minutes", "minutes": 15}, "*/15 * * * *", None),
    ({"every": "minutes", "minutes": 1}, "* * * * *", None),
    ({"every": "minutes", "minutes": 60}, "0 * * * *", None),
    ({"every": "minutes"}, "0 * * * *", None),
    ({"every": "minutes", "minutes": 45}, None, 45),  # can't be CRON: interval kept
    ({"every": "minutes", "minutes": 90}, None, 90),
    ({"every": "daily", "time": "25:00"}, None, None),
    ({"every": "daily", "time": "nope"}, None, None),
])
def test_legacy_conversion(data, cron, interval):
    spec = C.schedule_spec(data)
    if cron is None and interval is None:
        assert spec is None
        return
    assert spec.cron == cron and spec.interval == interval and spec.legacy and spec.clock_id == "os"


def test_spec_prefers_cron_and_clock_id():
    spec = C.schedule_spec({"cron": "0 7 * * *", "clock_id": "c1", "every": "minutes", "minutes": 5, "widget": {"x": 1}})
    assert spec.cron == "0 7 * * *" and spec.clock_id == "c1" and not spec.legacy
    assert C.schedule_spec({"every": "daily", "time": "09:00", "clock": "tok"}).clock_id == "tok"
    assert C.schedule_spec({"cron": "bad"}) is None  # unreadable hand-edited CRON never fires


# ---------------------------------------------------------------- scheduler
class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def make(tmp_path, t, *, data=None, enabled=True, nodes=None):
    clock = Clock(t)
    svc = WorkflowService(tmp_path / "home", lambda e: None, clock=clock)
    wf = svc.create({"name": "Sched", "nodes": nodes or [
        {"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": data or {"cron": "*/5 * * * *"}}]})
    svc.update(wf["id"], {"enabled": enabled})
    return svc, wf, clock


def capture(svc):
    started = []
    svc.start = lambda wid, nid=None, payload="", label="", wait=False, origin=None, warnings=None: started.append(
        {"wid": wid, "node": nid, "payload": payload, "label": label, "origin": origin})
    return started


def test_tick_fires_each_minute_once(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, 5, 50, tzinfo=UTC), data={"cron": "*/10 * * * *"})
    started = capture(svc)
    svc.tick()
    assert started == []
    for sec in (0, 20, 40):
        clock.t = datetime(2026, 6, 1, 10, 10, sec, tzinfo=UTC)
        svc.tick()
    assert len(started) == 1 and started[0]["label"] == "Every 10 min" and started[0]["origin"] == "automatic"
    assert started[0]["payload"] == "Scheduled run at 2026-06-01 10:10"
    clock.t = datetime(2026, 6, 1, 10, 20, 10, tzinfo=UTC)
    svc.tick()
    svc.tick()
    assert len(started) == 2


def test_no_double_fire_across_restart(tmp_path):
    t = datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC)
    svc, wf, _ = make(tmp_path, t)
    started = capture(svc)
    svc.tick()
    assert len(started) == 1
    state = (tmp_path / "home" / "internal-workflows" / "state.json")
    assert state.is_file() and f"{wf['id']}:s1" in state.read_text()
    # A new backend process, same minute: nothing fires again.
    svc2 = WorkflowService(tmp_path / "home", lambda e: None, clock=Clock(datetime(2026, 6, 1, 10, 5, 40, tzinfo=UTC)))
    again = capture(svc2)
    svc2.tick()
    assert again == []
    # state.json is not a workflow
    assert [w["id"] for w in svc2.list()] == [wf["id"]]


def test_missed_runs_older_than_grace_are_skipped(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 9, 0, 10, tzinfo=UTC), data={"cron": "0 9 * * *"})
    started = capture(svc)
    clock.t = datetime(2026, 6, 1, 9, 6, 0, tzinfo=UTC)  # 6 min late (app was closed)
    svc.tick()
    assert started == []
    clock.t = datetime(2026, 6, 1, 9, 4, 0, tzinfo=UTC)  # within 5 min: runs late, once
    svc.tick()
    svc.tick()
    assert [s["label"] for s in started] == ["Daily at 09:00"]


def test_after_downtime_only_latest_minute_fires(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, 0, 5, tzinfo=UTC), data={"cron": "* * * * *"})
    started = capture(svc)
    svc.tick()
    clock.t = datetime(2026, 6, 1, 10, 3, 5, tzinfo=UTC)  # three minutes passed between ticks
    svc.tick()
    assert [s["payload"] for s in started] == ["Scheduled run at 2026-06-01 10:00", "Scheduled run at 2026-06-01 10:03"]


def test_disabled_workflows_never_fire(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC), enabled=False,
                          data={"cron": "* * * * *"})
    started = capture(svc)
    for m in range(5):
        clock.t = datetime(2026, 6, 1, 10, 5 + m, 5, tzinfo=UTC)
        svc.tick()
    assert started == []
    assert svc.planned(datetime(2026, 6, 1, tzinfo=UTC), datetime(2026, 6, 2, tzinfo=UTC)) == []


def test_legacy_schedules_keep_their_times(tmp_path):
    t0 = datetime(2026, 6, 1, 7, 50, tzinfo=UTC)  # a Monday
    svc, wf, clock = make(tmp_path, t0, nodes=[
        {"id": "d", "type": "trigger.schedule", "data": {"every": "daily", "time": "09:00"}},
        {"id": "w", "type": "trigger.schedule", "data": {"every": "weekdays", "time": "09:30"}},
        {"id": "m", "type": "trigger.schedule", "data": {"every": "minutes", "minutes": 20}}])
    started = capture(svc)
    fired = []
    t = t0
    while t < datetime(2026, 6, 8, 0, 0, tzinfo=UTC):  # a whole week, ticking every 20 s
        clock.t = t
        n = len(started)
        svc.tick()
        fired += [(s["node"], t.strftime("%a %H:%M")) for s in started[n:]]
        t += timedelta(seconds=20)
    daily = [f for n, f in fired if n == "d"]
    weekdays = [f for n, f in fired if n == "w"]
    minutes = [f for n, f in fired if n == "m"]
    assert daily == [f"{d} 09:00" for d in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")]
    assert weekdays == [f"{d} 09:30" for d in ("Mon", "Tue", "Wed", "Thu", "Fri")]
    assert minutes[:3] == ["Mon 08:00", "Mon 08:20", "Mon 08:40"] and len(minutes) == 7 * 72 - 24
    # the stored file is untouched: still legacy data
    stored = svc.get(wf["id"])["nodes"]
    assert "cron" not in stored[0]["data"] and stored[0]["data"]["every"] == "daily"


def test_legacy_interval_fallback(tmp_path):
    svc, wf, clock = make(tmp_path, datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC),
                          data={"every": "minutes", "minutes": 45})
    started = capture(svc)
    svc.tick()  # the first interval starts now
    clock.t = datetime(2026, 6, 1, 10, 44, 50, tzinfo=UTC)
    svc.tick()
    assert started == []
    clock.t = datetime(2026, 6, 1, 10, 45, 5, tzinfo=UTC)
    svc.tick()
    svc.tick()
    assert [s["label"] for s in started] == ["Every 45 min"]
    plan = svc.planned(datetime(2026, 6, 1, 11, 0, tzinfo=UTC), datetime(2026, 6, 1, 13, 0, tzinfo=UTC))
    assert [p["at"][11:16] for p in plan] == ["11:30", "12:15"] and plan[0]["interval"] == 45
    # restart: the interval continues from the persisted last run
    svc2 = WorkflowService(tmp_path / "home", lambda e: None, clock=Clock(datetime(2026, 6, 1, 11, 30, 5, tzinfo=UTC)))
    again = capture(svc2)
    svc2.tick()
    assert [s["label"] for s in again] == ["Every 45 min"]
    # a long downtime skips the missed runs instead of firing late
    svc3 = WorkflowService(tmp_path / "home", lambda e: None, clock=Clock(datetime(2026, 6, 1, 20, 0, 0, tzinfo=UTC)))
    late = capture(svc3)
    svc3.tick()
    assert late == []


def test_cron_validation_on_save(tmp_path):
    svc, wf, _ = make(tmp_path, datetime(2026, 6, 1, tzinfo=UTC))
    nodes = [{"id": "s1", "type": "trigger.schedule", "data": {"cron": "61 * * * *"}}]
    with pytest.raises(WorkflowError, match="Minute"):
        svc.update(wf["id"], {"nodes": nodes})
    nodes[0]["data"] = {"cron": " 0  9 * * 1-5 ", "clock_id": "os", "widget": {"freq": "weekly"}}
    saved = svc.update(wf["id"], {"nodes": nodes})["nodes"][0]["data"]
    assert saved == {"cron": "0 9 * * 1-5", "clock_id": "os", "widget": {"freq": "weekly"}}


def test_delete_forgets_scheduler_state(tmp_path):
    svc, wf, _ = make(tmp_path, datetime(2026, 6, 1, 10, 5, 5, tzinfo=UTC))
    capture(svc)
    svc.tick()
    svc.delete(wf["id"])
    assert wf["id"] not in (tmp_path / "home" / "internal-workflows" / "state.json").read_text()


# ---------------------------------------------------------------- with user clocks (app)
@pytest.fixture
def app_env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        c.svc = app.state.workflows
        yield c


def cron_wf(env, data, name="Tokyo report"):
    wf = env.post("/api/workflows", json={"name": name}).json()
    nodes = [{"id": "s1", "type": "trigger.schedule", "x": 0, "y": 0, "data": data}]
    return env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [], "enabled": True}).json()


def test_cron_on_user_clock_fires_and_plans(app_env):
    c = app_env.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).json()
    wf = cron_wf(app_env, {"cron": "0 9 * * 1-5", "clock_id": c["id"]})
    svc = app_env.svc
    started = capture(svc)
    # Monday 2026-06-01 09:00 Tokyo = 00:00 UTC
    svc.clock = Clock(datetime(2026, 6, 1, 0, 0, 20, tzinfo=UTC))
    svc.tick()
    assert [s["label"] for s in started] == ["Weekdays at 09:00 (Tokyo)"]
    assert started[0]["payload"] == "Scheduled run at 2026-06-01 09:00"
    # Saturday in Tokyo (Friday 2026-06-05 in UTC): nothing.
    svc.clock = Clock(datetime(2026, 6, 6, 0, 0, 20, tzinfo=UTC))
    svc.tick()
    assert len(started) == 1
    # planned() / the API list the week in UTC (the test's computer clock)
    svc.clock = Clock(datetime(2026, 6, 1, 1, 0, tzinfo=UTC))
    plan = app_env.get("/api/workflows/planned", params={"start": "2026-06-01T00:00:00+00:00",
                                                         "end": "2026-06-08T00:00:00+00:00"}).json()
    assert [p["at"] for p in plan] == [f"2026-06-0{d}T00:00:00+00:00" for d in (1, 2, 3, 4, 5)]
    assert plan[0]["workflow_id"] == wf["id"] and plan[0]["clock_id"] == c["id"] and plan[0]["cron"] == "0 9 * * 1-5"
    assert app_env.get("/api/workflows/planned", params={"start": "2026-06-02", "end": "2026-06-01"}).status_code == 400
    # The clock is in use (clock_id counts like the older "clock").
    assert app_env.delete(f"/api/clocks/{c['id']}").status_code == 400


def test_monitor_compresses_frequent_cron(app_env):
    cron_wf(app_env, {"cron": "*/20 * * * *"}, name="Often")
    svc = app_env.svc
    svc.clock = Clock(datetime(2026, 6, 1, 22, 0, 30, tzinfo=UTC))
    m = svc.monitor("2026-06-01")
    plans = [p for p in m["planned"] if p["workflow"] == "Often"]
    assert len(plans) == 1 and plans[0]["label"] == "Every 20 min"
    assert plans[0]["repeat"] == {"minutes": 20, "count": 5}  # 22:20 .. 23:40


def test_cron_preview_endpoint(app_env):
    app_env.svc.clock = Clock(datetime(2026, 6, 1, 10, 0, tzinfo=UTC))
    c = app_env.post("/api/clocks", json={"name": "NY", "tz": "America/New_York"}).json()
    r = app_env.get("/api/workflows/cron", params={"expr": "0 9 * * *", "clock": c["id"], "count": 2}).json()
    assert r["valid"] and r["label"] == "Daily at 09:00" and r["clock"] == "NY"
    assert [datetime.fromisoformat(x).astimezone(UTC).hour for x in r["next"]] == [13, 13]
    bad = app_env.get("/api/workflows/cron", params={"expr": "0 9 * *"}).json()
    assert bad["valid"] is False and "5 fields" in bad["error"]
