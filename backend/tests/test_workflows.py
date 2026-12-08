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


# ---------------------------------------------------------------- node registry (WHEN / OPERATORS / DO)
LEGACY_TYPES = ["trigger.manual", "trigger.schedule", "trigger.vault", "trigger.repo", "trigger.calendar",
                "agent", "vault.write", "repo.command", "filter"]


def legacy_workflow(vault_id):
    """A workflow file as BRAIN2 wrote it before wave 4, with every node type it knew."""
    nodes = [{"id": f"n{i}", "type": t, "x": i * 100, "y": 0, "data": {"title": f"Node {i}"}} for i, t in enumerate(LEGACY_TYPES)]
    for n in nodes:
        if n["type"] == "vault.write":
            n["data"].update(vault_id=vault_id, path="Legacy.md", mode="overwrite", content="legacy {{input}}")
        if n["type"] == "filter":
            n["data"].update(contains="go")
    by = {n["type"]: n["id"] for n in nodes}
    edges = [{"id": "e1", "source": by["trigger.manual"], "target": by["filter"]},
             {"id": "e2", "source": by["filter"], "target": by["vault.write"]}]
    return {"id": "abc123def456", "name": "Legacy", "enabled": False, "nodes": nodes, "edges": edges,
            "sort_order": 0, "created_at": "2026-01-01T00:00:00+00:00", "updated_at": "2026-01-01T00:00:00+00:00"}


def test_registry_categories():
    assert W.CATEGORIES == ("when", "operator", "do")
    assert set(LEGACY_TYPES) <= set(W.NODE_TYPES)
    assert all(c in W.CATEGORIES for c in W.NODE_TYPES.values())
    assert [t for t in LEGACY_TYPES if W.is_when(t)] == LEGACY_TYPES[:5]
    assert W.category("filter") == "operator" and W.category("agent") == "do" and W.category("rocket") is None
    # Reserved ids are not implemented yet: they don't overlap the known types and are not "when" yet.
    assert not set(W.RESERVED_TYPES) & set(W.NODE_TYPES)
    assert not W.is_when("trigger.always")


def test_registry_matches_frontend_catalog():
    """The frontend catalog lists the same types, with the same categories."""
    import re
    from pathlib import Path
    src = (Path(__file__).resolve().parents[2] / "app" / "src" / "workflows" / "catalog.ts").read_text(encoding="utf-8")
    body = src[src.index("export const CATALOG"):src.index("export const COMING_SOON")]
    front = dict(re.findall(r'type: "([^"]+)",[^\n]*?group: "(\w+)"', body))
    assert front == W.NODE_TYPES


def test_node_types_endpoint(env):
    res = env.get("/api/workflows/node-types").json()
    assert res["categories"] == ["when", "operator", "do"]
    assert res["types"]["trigger.manual"] == "when" and res["types"]["filter"] == "operator"


def test_legacy_workflow_loads_saves_and_runs(env):
    wf = legacy_workflow(env.vault["id"])
    f = env.wf.root / f"{wf['id']}.json"
    f.parent.mkdir(parents=True, exist_ok=True)
    import json
    f.write_text(json.dumps(wf, indent=2), encoding="utf-8")
    listed = env.get("/api/workflows").json()
    assert [w["id"] for w in listed] == [wf["id"]]
    got = env.get(f"/api/workflows/{wf['id']}").json()
    assert [n["type"] for n in got["nodes"]] == LEGACY_TYPES
    # Saving it back keeps every stored type and node data untouched.
    saved = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": got["nodes"], "edges": got["edges"]})
    assert saved.status_code == 200
    on_disk = json.loads(f.read_text(encoding="utf-8"))
    assert [n["type"] for n in on_disk["nodes"]] == LEGACY_TYPES
    assert on_disk["nodes"] == wf["nodes"] and on_disk["edges"] == wf["edges"]
    # And it still runs: manual -> filter -> write a doc.
    run = env.wf.start(wf["id"], payload="go now", wait=True)
    assert run["status"] == "done"
    assert [s["type"] for s in run["steps"]] == ["trigger.manual", "filter", "vault.write"]
    assert (env.root / "Legacy.md").read_text() == "legacy go now"


@pytest.mark.parametrize("target", LEGACY_TYPES[:5])
def test_edges_into_when_nodes_rejected(env, target):
    wf = env.post("/api/workflows", json={"name": "Edges"}).json()
    nodes = [{"id": "a", "type": "trigger.manual"}, {"id": "s", "type": "agent"}, {"id": "w", "type": target}]
    res = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [{"source": "s", "target": "w"}]})
    assert res.status_code == 400 and "WHEN" in res.json()["detail"]
    ok = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [{"source": "w", "target": "s"}]})
    assert ok.status_code == 200


def test_reserved_types_still_rejected(env):
    wf = env.post("/api/workflows", json={"name": "Reserved"}).json()
    for t in W.RESERVED_TYPES:
        res = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": [{"id": "x", "type": t}]})
        assert res.status_code == 400, t


def test_run_manually_with_node_name(env):
    wf = env.post("/api/workflows", json={"name": "Named", "nodes": [
        {"id": "t1", "type": "trigger.manual", "x": 0, "y": 0, "data": {"title": "Kick-off"}}]}).json()
    assert wf["nodes"][0]["data"]["title"] == "Kick-off"
    res = env.post(f"/api/workflows/{wf['id']}/run", json={"trigger_id": "t1"})
    assert res.status_code == 200 and res.json()["workflow_id"] == wf["id"]


# ---------------------------------------------------------------- exits (source handles) and fan-out
def test_exit_registry():
    assert W.exits("agent") == ["out"] and W.exits("trigger.manual") == ["out"] and W.exits("rocket") == ["out"]
    assert W.exits("op.if") == ["true", "false"] and W.exits("op.case") == ["true", "false"]


def test_node_types_endpoint_lists_exits(env):
    res = env.get("/api/workflows/node-types").json()
    assert set(res["exits"]) == set(W.NODE_TYPES)
    assert all(v == ["out"] for v in res["exits"].values())


def test_fan_out_from_one_exit_runs_every_target(env):
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"}] + [
        {"id": f"w{i}", "type": "vault.write", "data": {"vault_id": vid, "path": f"Fan{i}.md", "mode": "overwrite"}} for i in range(3)]
    edges = [{"id": f"e{i}", "source": "t1", "target": f"w{i}", "source_handle": "out"} for i in range(3)]
    wf = env.post("/api/workflows", json={"name": "Fan", "nodes": nodes, "edges": edges}).json()
    run = env.wf.start(wf["id"], payload="hello", wait=True)
    assert run["status"] == "done"
    assert sorted(s["node_id"] for s in run["steps"]) == ["t1", "w0", "w1", "w2"]
    for i in range(3):
        assert (env.root / f"Fan{i}.md").read_text() == "hello"


def test_source_handle_survives_patch_and_reload(env):
    wf = env.post("/api/workflows", json={"name": "Handles"}).json()
    nodes = [{"id": "t1", "type": "trigger.manual"}, {"id": "a", "type": "agent"}, {"id": "b", "type": "agent"}]
    edges = [{"id": "e1", "source": "t1", "target": "a", "source_handle": "out"}, {"id": "e2", "source": "t1", "target": "b"}]
    res = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": edges})
    assert res.status_code == 200
    got = env.get(f"/api/workflows/{wf['id']}").json()["edges"]
    assert got == [{"id": "e1", "source": "t1", "target": "a", "source_handle": "out"},
                   {"id": "e2", "source": "t1", "target": "b"}]  # a legacy edge keeps its stored shape
    # An exit the node type doesn't have is rejected.
    bad = env.patch(f"/api/workflows/{wf['id']}", json={"edges": [{"source": "t1", "target": "a", "source_handle": "true"}]})
    assert bad.status_code == 400 and "exit" in bad.json()["detail"]
    # The same exit connected twice to the same target is kept once.
    dup = env.patch(f"/api/workflows/{wf['id']}", json={"edges": [{"id": "x", "source": "t1", "target": "a"},
                                                                     {"id": "y", "source": "t1", "target": "a", "source_handle": "out"}]})
    assert [e["id"] for e in dup.json()["edges"]] == ["x"]


@pytest.fixture
def two_exit(monkeypatch):
    """A fake operator with exits yes/no: routes "yes" when the input contains "ok"."""
    monkeypatch.setitem(W.NODE_TYPES, "test.branch", W.OPERATOR)
    monkeypatch.setitem(W.NODE_EXITS, "test.branch", ["yes", "no"])
    real = W.WorkflowService._run_node

    def run_node(self, wf, node, data, payload):
        if node["type"] == "test.branch":
            return data.upper(), ("yes" if "ok" in data else "no")
        return real(self, wf, node, data, payload)

    monkeypatch.setattr(W.WorkflowService, "_run_node", run_node)


def branch_graph(vid):
    nodes = [{"id": "t1", "type": "trigger.manual"}, {"id": "b", "type": "test.branch"}] + [
        {"id": n, "type": "vault.write", "data": {"vault_id": vid, "path": f"{n}.md", "mode": "overwrite"}} for n in ("y1", "y2", "n1")]
    edges = [{"source": "t1", "target": "b"}, {"source": "b", "target": "y1", "source_handle": "yes"},
             {"source": "b", "target": "y2", "source_handle": "yes"}, {"source": "b", "target": "n1", "source_handle": "no"}]
    return {"nodes": nodes, "edges": edges}


def test_executor_follows_only_the_chosen_exit(env, two_exit):
    vid = env.vault["id"]
    wf = env.post("/api/workflows", json={"name": "Branch", **branch_graph(vid)}).json()
    assert {e["target"]: e.get("source_handle") for e in wf["edges"]} == {"b": None, "y1": "yes", "y2": "yes", "n1": "no"}
    run = env.wf.start(wf["id"], payload="ok go", wait=True)
    assert run["status"] == "done"
    assert sorted(s["node_id"] for s in run["steps"]) == ["b", "t1", "y1", "y2"]
    assert next(s for s in run["steps"] if s["node_id"] == "b")["exit"] == "yes"
    assert (env.root / "y1.md").read_text() == "OK GO" and not (env.root / "n1.md").exists()
    run = env.wf.start(wf["id"], payload="nope", wait=True)
    assert sorted(s["node_id"] for s in run["steps"]) == ["b", "n1", "t1"]
    assert (env.root / "n1.md").read_text() == "NOPE"


def test_multi_exit_node_rejects_default_exit(env, two_exit):
    g = branch_graph(env.vault["id"])
    g["edges"].append({"source": "b", "target": "n1"})  # no handle = "out", which test.branch doesn't have
    res = env.post("/api/workflows", json={"name": "Bad", **g})
    assert res.status_code == 400


def test_legacy_edges_without_handle_still_run(env):
    wf = legacy_workflow(env.vault["id"])
    assert all("source_handle" not in e for e in wf["edges"])
    created = env.post("/api/workflows", json={"name": "Old", "nodes": wf["nodes"], "edges": wf["edges"]}).json()
    run = env.wf.start(created["id"], payload="go", wait=True)
    assert [s["type"] for s in run["steps"]] == ["trigger.manual", "filter", "vault.write"]


def test_exits_match_frontend_catalog():
    import re
    from pathlib import Path
    src = (Path(__file__).resolve().parents[2] / "app" / "src" / "workflows" / "catalog.ts").read_text(encoding="utf-8")
    body = src[src.index("export const NODE_EXITS"):src.index("export const exitsOf")]
    front = {t: re.findall(r'"([^"]+)"', v) for t, v in re.findall(r'"([^"]+)":\s*\[([^\]]*)\]', body)}
    assert front == W.NODE_EXITS
    assert 'DEFAULT_EXIT = "out"' in src and W.DEFAULT_EXIT == "out"
