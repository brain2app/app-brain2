"""Calendar event (trigger.calendar): any / picked event / date + hour, at the event's time (signed offset) or a
custom CRON time during the event's day, all-day events, legacy minutes_before nodes, dedupe across restarts,
planned entries for the monitor, validation."""

import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import calevent as C
from brain2.workflows import monitor as M
from brain2.workflows.service import WorkflowError, WorkflowService

UTC = timezone.utc
TOKYO = ZoneInfo("Asia/Tokyo")
T0 = datetime(2026, 3, 2, 9, 0, 0, tzinfo=UTC)


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t

    def set(self, t):
        self.t = t


class FakeClocks:
    def resolve(self, clock_id):
        if (clock_id or "") in ("os", "local", ""):
            return None, True
        if clock_id == "tok":
            return {"id": "tok", "name": "Tokyo", "tz": "Asia/Tokyo"}, True
        return None, False


def iso(dt):
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


class FakeCalendars:
    """The CalendarService surface the scheduler uses."""

    def __init__(self):
        self.items = []
        self.calls = 0

    def add(self, eid, start, end=None, cal="cal1", title=None, all_day=False, **extra):
        if all_day:
            ev = {"id": eid, "calendar_id": cal, "title": title or eid, "start": start, "end": end or start, "all_day": True}
        else:
            ev = {"id": eid, "calendar_id": cal, "title": title or eid, "start": iso(start),
                  "end": iso(end or start + timedelta(hours=1)), "all_day": False}
        ev.update(extra)
        self.items.append(ev)
        return ev

    def get(self, cid):
        return {"id": cid, "name": {"cal1": "Work", "cal2": "Home"}.get(cid, cid)}

    def events(self, start, end, calendars=None):
        self.calls += 1
        a = datetime.fromisoformat(start.replace("Z", "+00:00"))
        b = datetime.fromisoformat(end.replace("Z", "+00:00"))
        out = []
        for ev in self.items:
            if calendars and ev["calendar_id"] not in calendars:
                continue
            if ev["all_day"]:
                s = datetime.fromisoformat(ev["start"]).replace(tzinfo=UTC) - timedelta(hours=14)
                e = datetime.fromisoformat(ev["end"]).replace(tzinfo=UTC) + timedelta(hours=14)
            else:
                s = datetime.fromisoformat(ev["start"].replace("Z", "+00:00"))
                e = datetime.fromisoformat(ev["end"].replace("Z", "+00:00"))
            if s < b and e > a:
                out.append(dict(ev))
        return out


def make(tmp_path, data, cals=None, t=T0, enabled=True, home=None):
    clock = Clock(t)
    cals = cals or FakeCalendars()
    svc = WorkflowService(home or tmp_path / "home", lambda e: None, clock=clock, clocks=FakeClocks(), calendars=cals)
    wf = svc.create({"name": "Cal", "nodes": [{"id": "c", "type": "trigger.calendar", "x": 0, "y": 0, "data": data}],
                     "edges": []})
    svc.update(wf["id"], {"enabled": enabled})
    return svc, wf, clock, cals


def runs(svc, wf):
    svc.wait_idle()
    return svc.runs(wf["id"])


def tick_at(svc, clock, t):
    clock.set(t)
    svc.tick()


# ---------------------------------------------------------------- pure rules
def test_legacy_data_reads_as_any_event_before():
    s = C.spec_of({"calendar_id": "cal1", "minutes_before": 15})
    assert (s.match, s.run_at, s.offset, s.legacy, s.calendar_id) == ("any", "event", -15, True, "cal1")
    assert C.spec_of({}).offset == -10  # the old default
    assert C.spec_of({"minutes_before": 0}).offset == 0
    assert C.spec_of({"match": "any"}).offset == 0  # new nodes start at the event's time
    assert C.spec_of({"cron": "0 7 * * *"}).run_at == "custom"


def test_spec_waits_until_set_up():
    assert C.spec_of({"match": "event"}) is None
    assert C.spec_of({"match": "slot"}) is None
    assert C.spec_of({"match": "any", "run_at": "custom"}) is None
    assert C.spec_of({"match": "any", "run_at": "custom", "cron": "nope"}) is None
    assert C.spec_of({"match": "slot", "hour": "9"}).hour == (9, 0)


def test_normalize():
    d = {"match": "SLOT", "hour": "9:5", "date": "2026-03-02", "run_at": "event", "offset_minutes": "-30",
         "minutes_before": 10, "cron": ""}
    assert C.normalize(d) == {"match": "slot", "hour": "09:05", "date": "2026-03-02", "run_at": "event",
                              "offset_minutes": -30}
    legacy = {"calendar_id": "cal1", "minutes_before": 5}
    assert C.normalize(dict(legacy)) == legacy
    for bad in ({"match": "week"}, {"run_at": "later"}, {"hour": "25:00"}, {"date": "2026-13-01"},
                {"offset_minutes": "soon"}, {"offset_minutes": 20000}, {"cron": "61 * * * *"}, {"calendar_id": 3}):
        with pytest.raises(C.CalendarTriggerError):
            C.normalize(bad)
    assert C.normalize({"cron": " 0  8 * * * "})["cron"] == "0 8 * * *"


def test_slot_matches_overlapping_events_only():
    spec = C.spec_of({"match": "slot", "date": "2026-03-02", "hour": "10:00", "clock_id": "tok"})
    at = lambda h, m=0: datetime(2026, 3, 2, h, m, tzinfo=TOKYO)  # noqa: E731
    ev = lambda s, e: {"id": "x", "start": iso(s), "end": iso(e)}  # noqa: E731
    assert C.matches(spec, ev(at(10, 15), at(10, 45)), TOKYO)
    assert C.matches(spec, ev(at(9), at(12)), TOKYO)  # still going at 10:00
    assert not C.matches(spec, ev(at(9), at(10)), TOKYO)  # ends as the slot starts
    assert not C.matches(spec, ev(at(11), at(12)), TOKYO)
    assert not C.matches(spec, ev(at(10) + timedelta(days=1), at(11) + timedelta(days=1)), TOKYO)
    every_day = C.spec_of({"match": "slot", "hour": "10:00"})
    assert C.matches(every_day, ev(at(10) + timedelta(days=5), at(11) + timedelta(days=5)), TOKYO)


def test_describe_and_labels():
    assert C.describe({"minutes_before": 10}, "Work") == "Every event · Work · 10 min before the event"
    assert C.describe({"match": "event", "event_id": "e", "event_title": "Standup", "run_at": "event", "offset_minutes": 0}) \
        == "“Standup” · any calendar · at the event's time"
    assert C.describe({"match": "slot", "hour": "09:00", "run_at": "custom", "cron": "0 8 * * *", "calendar_id": "c"}) \
        == "Events at 09:00 every day · a calendar · custom time (Daily at 08:00)"
    assert C.describe_offset(90) == "90 min after the event"
    assert C.describe_offset(-120) == "2 h before the event"
    spec = C.spec_of({"match": "any", "offset_minutes": -5})
    assert C.run_label(spec, "Standup") == "5 min before “Standup”"


# ---------------------------------------------------------------- scheduler
def test_event_mode_fires_once_at_event_time_minus_offset(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0 + timedelta(minutes=30), title="Standup", location="Room 1", description="Daily sync")
    cals.add("e2", T0 + timedelta(minutes=30), title="Other")
    svc, wf, clock, _ = make(tmp_path, {"calendar_id": "cal1", "match": "event", "event_id": "e1", "run_at": "event",
                                        "offset_minutes": -10}, cals)
    tick_at(svc, clock, T0 + timedelta(minutes=19))
    assert runs(svc, wf) == []
    tick_at(svc, clock, T0 + timedelta(minutes=20, seconds=5))
    tick_at(svc, clock, T0 + timedelta(minutes=20, seconds=25))
    tick_at(svc, clock, T0 + timedelta(minutes=24))
    got = runs(svc, wf)
    assert len(got) == 1
    r = got[0]
    assert r["origin"] == "automatic" and r["trigger_node"] == "c"
    assert r["trigger"] == "10 min before “Standup”"
    assert r["trigger_data"]["title"] == "Standup" and r["trigger_data"]["location"] == "Room 1"
    assert r["trigger_data"]["description"] == "Daily sync" and r["trigger_data"]["calendar"] == "Work"
    assert r["trigger_data"]["start"] == iso(T0 + timedelta(minutes=30))
    assert r["trigger_data"]["end"] == iso(T0 + timedelta(minutes=90))
    assert "Event: Standup" in r["steps"][0]["output"]


def test_offset_after_the_event(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0, title="Review")
    svc, wf, clock, _ = make(tmp_path, {"match": "event", "event_id": "e1", "run_at": "event", "offset_minutes": 15}, cals)
    tick_at(svc, clock, T0 + timedelta(minutes=14))
    assert runs(svc, wf) == []
    tick_at(svc, clock, T0 + timedelta(minutes=15))
    assert [r["trigger"] for r in runs(svc, wf)] == ["15 min after “Review”"]


def test_missed_by_more_than_grace_is_skipped(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0, title="Gone")
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "event", "offset_minutes": 0}, cals)
    tick_at(svc, clock, T0 + timedelta(minutes=6))
    assert runs(svc, wf) == []


def test_slot_mode_fires_for_any_event_in_the_slot(tmp_path):
    cals = FakeCalendars()
    day = datetime(2026, 3, 2, tzinfo=TOKYO)
    cals.add("in1", day.replace(hour=10, minute=0), title="A")
    cals.add("in2", day.replace(hour=10, minute=30), title="B")
    cals.add("out", day.replace(hour=12), title="C")
    cals.add("other-cal", day.replace(hour=10), cal="cal2", title="D")
    svc, wf, clock, _ = make(tmp_path, {"calendar_id": "cal1", "match": "slot", "date": "2026-03-02", "hour": "10:00",
                                        "run_at": "event", "offset_minutes": 0, "clock_id": "tok"}, cals,
                             t=day.replace(hour=9))
    for h, m in ((10, 0), (10, 30), (12, 0)):
        tick_at(svc, clock, day.replace(hour=h, minute=m, second=10))
    assert sorted(r["trigger_data"]["title"] for r in runs(svc, wf)) == ["A", "B"]


def test_custom_time_runs_during_the_event_day(tmp_path):
    cals = FakeCalendars()
    day = datetime(2026, 3, 2, tzinfo=TOKYO)
    cals.add("e1", day.replace(hour=15), title="Demo")
    cals.add("x", (day + timedelta(days=1)).replace(hour=15), title="Tomorrow")
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "custom", "cron": "0 8 * * *", "clock_id": "tok"},
                             cals, t=day.replace(hour=7))
    tick_at(svc, clock, day.replace(hour=7, minute=59))
    assert runs(svc, wf) == []
    tick_at(svc, clock, day.replace(hour=8, second=15))
    tick_at(svc, clock, day.replace(hour=8, minute=1))
    got = runs(svc, wf)
    assert [r["trigger"] for r in got] == ["Daily at 08:00 on the day of “Demo” (Tokyo)"]
    # the next day's event fires the next day
    tick_at(svc, clock, (day + timedelta(days=1)).replace(hour=8, second=5))
    assert sorted(r["trigger_data"]["title"] for r in runs(svc, wf)) == ["Demo", "Tomorrow"]
    entry = next(e for e in svc.registry.list() if e["node_id"] == "c")
    assert entry["kind"] == "calendar" and entry["cron"] == "0 8 * * *" and entry["clock_id"] == "tok"


def test_all_day_events_fire_at_custom_time_only(tmp_path):
    cals = FakeCalendars()
    cals.add("hol", "2026-03-02", "2026-03-04", title="Holiday", all_day=True)
    day = datetime(2026, 3, 2, tzinfo=TOKYO)
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "event", "offset_minutes": 0, "clock_id": "tok"},
                             cals, t=day)
    for h in range(0, 24, 2):
        tick_at(svc, clock, day.replace(hour=h, minute=1))
    assert runs(svc, wf) == []
    svc2, wf2, clock2, _ = make(tmp_path, {"match": "any", "run_at": "custom", "cron": "30 9 * * *", "clock_id": "tok"},
                                cals, t=day, home=tmp_path / "home2")
    tick_at(svc2, clock2, day.replace(hour=9, minute=31))
    tick_at(svc2, clock2, (day + timedelta(days=1)).replace(hour=9, minute=31))
    tick_at(svc2, clock2, (day + timedelta(days=2)).replace(hour=9, minute=31))  # the event ended
    got = runs(svc2, wf2)
    assert len(got) == 2 and all(r["trigger_data"]["all_day"] == "yes" for r in got)


def test_legacy_minutes_before_keeps_working(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0 + timedelta(minutes=30), title="Legacy")
    svc, wf, clock, _ = make(tmp_path, {"calendar_id": "cal1", "minutes_before": 10}, cals)
    stored = json.loads((svc.root / f"{wf['id']}.json").read_text())
    assert stored["nodes"][0]["data"] == {"calendar_id": "cal1", "minutes_before": 10}  # file untouched
    tick_at(svc, clock, T0 + timedelta(minutes=20, seconds=3))
    assert [r["trigger"] for r in runs(svc, wf)] == ["10 min before “Legacy”"]
    # no minutes_before at all: 10 minutes before, as older BRAIN2 did
    svc2, wf2, clock2, _ = make(tmp_path, {}, cals, home=tmp_path / "home2")
    tick_at(svc2, clock2, T0 + timedelta(minutes=20, seconds=3))
    assert len(runs(svc2, wf2)) == 1


def test_dedupe_survives_restart(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0 + timedelta(minutes=1), title="Once")
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "event", "offset_minutes": 0}, cals)
    tick_at(svc, clock, T0 + timedelta(minutes=1, seconds=5))
    assert len(runs(svc, wf)) == 1
    state = json.loads((svc.root / "state.json").read_text())
    key = f"{wf['id']}:c:e1:{iso(T0 + timedelta(minutes=1))}"
    assert key in state["calendar"]
    svc.stop()
    again = WorkflowService(tmp_path / "home", lambda e: None, clock=Clock(T0 + timedelta(minutes=2)),
                            clocks=FakeClocks(), calendars=cals)
    again.tick()
    assert len(runs(again, wf)) == 1
    # a moved event (new start) is a new fire
    cals.items[0]["start"] = iso(T0 + timedelta(minutes=3))
    again.clock = Clock(T0 + timedelta(minutes=3, seconds=1))
    again.tick()
    assert len(runs(again, wf)) == 2


def test_disabled_or_unset_nodes_never_fire(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0, title="X")
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "event", "offset_minutes": 0}, cals, enabled=False)
    tick_at(svc, clock, T0 + timedelta(seconds=5))
    assert runs(svc, wf) == []
    svc2, wf2, clock2, _ = make(tmp_path, {"match": "event", "run_at": "event"}, cals, home=tmp_path / "h2")
    tick_at(svc2, clock2, T0 + timedelta(seconds=5))
    assert runs(svc2, wf2) == []


def test_planned_lists_coming_fires(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0 + timedelta(hours=2), title="Plan me")
    cals.add("e2", T0 + timedelta(hours=5), title="Me too")
    cals.add("e3", T0 + timedelta(days=3), title="Later")
    svc, wf, clock, _ = make(tmp_path, {"match": "any", "run_at": "event", "offset_minutes": -15}, cals)
    got = svc.planned(T0, T0 + timedelta(days=1))
    assert [(p["event_title"], datetime.fromisoformat(p["at"])) for p in got] == [
        ("Plan me", T0 + timedelta(hours=1, minutes=45)), ("Me too", T0 + timedelta(hours=4, minutes=45))]
    assert got[0]["label"] == "15 min before “Plan me”" and got[0]["kind"] == "calendar"
    day = svc.monitor(T0.astimezone(svc._os_zone()).strftime("%Y-%m-%d"))
    assert any(p.get("event_title") == "Plan me" for p in day["planned"]) or \
        any(p.get("event_title") == "Me too" for p in day["planned"])


def test_manual_run_uses_picked_event(tmp_path):
    cals = FakeCalendars()
    cals.add("e1", T0 + timedelta(days=2), title="Picked")
    svc, wf, clock, _ = make(tmp_path, {"match": "event", "event_id": "e1", "run_at": "event", "offset_minutes": 0}, cals)
    svc.start(wf["id"], "c", wait=True)
    r = runs(svc, wf)[0]
    assert r["origin"] == "manual" and r["trigger_data"]["title"] == "Picked"


def test_invalid_data_is_rejected_on_save(tmp_path):
    svc = WorkflowService(tmp_path / "home", lambda e: None, calendars=FakeCalendars())
    with pytest.raises(WorkflowError, match="Calendar event"):
        svc.create({"name": "Bad", "nodes": [{"id": "c", "type": "trigger.calendar", "data": {"hour": "nope"}}],
                    "edges": []})


def test_registry_cron_only_for_custom_time():
    wf = {"id": "abcdef123456", "enabled": True, "nodes": [
        {"id": "a", "type": "trigger.calendar", "data": {"run_at": "event", "cron": "0 7 * * *"}},
        {"id": "b", "type": "trigger.calendar", "data": {"run_at": "custom", "cron": "0 7 * * *", "clock_id": "tok"}},
        {"id": "c", "type": "trigger.calendar", "data": {"minutes_before": 5}}]}
    got = {e["node_id"]: e for e in M.entries_for(wf)}
    assert "cron" not in got["a"] and got["b"]["cron"] == "0 7 * * *" and "cron" not in got["c"]


def test_api_with_real_calendar_service(tmp_path):
    """End to end on the real CalendarService: a local event 3 minutes ahead fires once, automatically."""
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        wfs = app.state.workflows
        cal = c.post("/api/calendars", json={"name": "Mine"}).json()
        now = datetime.now(UTC).replace(microsecond=0)
        start = now + timedelta(minutes=3)
        ev = c.post(f"/api/calendars/{cal['id']}/events", json={"title": "Soon", "start": iso(start),
                                                                 "end": iso(start + timedelta(minutes=30))}).json()
        wf = c.post("/api/workflows", json={"name": "Cal", "nodes": [
            {"id": "c", "type": "trigger.calendar", "x": 0, "y": 0,
             "data": {"calendar_id": cal["id"], "match": "event", "event_id": ev["id"], "run_at": "event",
                      "offset_minutes": -2}}], "edges": []}).json()
        c.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
        assert wf["nodes"][0]["data"]["offset_minutes"] == -2
        planned = c.get("/api/workflows/planned", params={"start": iso(now), "end": iso(now + timedelta(hours=1))}).json()
        assert [p["event_title"] for p in planned] == ["Soon"]
        wfs.clock = lambda: start - timedelta(minutes=2) + timedelta(seconds=4)
        wfs.tick()
        wfs.tick()
        wfs.wait_idle()
        got = c.get(f"/api/workflows/{wf['id']}/runs").json()
        assert len(got) == 1 and got[0]["origin"] == "automatic" and got[0]["trigger_data"]["title"] == "Soon"
