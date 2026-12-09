"""AGGREGATE TEXT operator: waits for every branch, combines the messages into one text."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import aggregate as A
from brain2.workflows import service as W

SEP = A.DEFAULT_SEPARATOR


class FakeEchoes:
    def __init__(self):
        self.calls = []

    def run(self, echo_id, prompt, cwd=None, extra=None, wait=False, timeout=None):
        self.calls.append({"echo": echo_id, "prompt": prompt})
        return {"kind": "api", "output": f"[{echo_id}] {prompt.splitlines()[0]}"}


# ---------------------------------------------------------------- model
def test_normalize_fills_defaults_and_is_idempotent():
    data = {"title": "All"}
    A.normalize(data)
    assert data == {"title": "All", "separator": SEP, "include_headers": False, "order": "connection", "template": ""}
    assert A.normalize(dict(data)) == data
    assert A.normalize({"separator": None})["separator"] == SEP
    assert A.normalize({"separator": ""})["separator"] == ""  # no separator at all is allowed


@pytest.mark.parametrize("data,msg", [
    ({"separator": 3}, "text"),
    ({"separator": "x" * (A.MAX_SEPARATOR + 1)}, "at most"),
    ({"include_headers": "yes"}, "on or off"),
    ({"order": "random"}, "connection"),
    ({"template": ["x"]}, "text"),
])
def test_normalize_rejects(data, msg):
    with pytest.raises(A.AggregateError, match=msg):
        A.normalize(data)


def test_combine_orders_headers_and_blank_parts():
    parts = [("b", "second\n"), ("a", "first"), ("c", "   "), ("a", "again")]
    names = {"a": "Alpha", "b": "Beta", "c": "Gamma"}
    text, n = A.combine(parts, {"separator": " | "}, ["a", "b", "c"], names)
    assert (text, n) == ("first | again | second", 3)  # connection order; same source keeps arrival order
    text, _ = A.combine(parts, {"separator": " | ", "order": "arrival"}, ["a", "b", "c"], names)
    assert text == "second | first | again"
    text, _ = A.combine(parts[:2], {"separator": "\n", "include_headers": True}, ["a", "b"], names)
    assert text == "## Alpha\n\nfirst\n## Beta\n\nsecond"
    assert A.combine([], {}, [], {}) == ("", 0)


def test_label_of():
    assert A.label_of({"id": "x", "type": "agent", "data": {"title": " Writer "}}) == "Writer"
    assert A.label_of({"id": "x", "type": "agent", "data": {}}) == "Ask an echo"
    assert A.label_of({"id": "x", "type": "weird"}) == "x"
    assert A.label_of(None, "gone") == "gone"


def test_aggregate_is_a_known_join_operator():
    assert W.category("op.aggregate") == "operator" and "op.aggregate" not in W.RESERVED_TYPES
    assert W.is_join("op.aggregate") and W.exits("op.aggregate") == ["out"]


# ---------------------------------------------------------------- the node in a workflow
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


def three_branches(vid, agg_data, gate_b="go"):
    """Run manually -> A (two steps), B (behind an IF on {{input}} == gate_b), C -> AGGREGATE -> Out.md.
    Connections into the aggregate are made A, B, C; they arrive C, A, B."""
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "a1", "type": "agent", "data": {"echo_id": "A", "prompt": "{{input}}", "title": "Alpha"}},
             {"id": "a2", "type": "agent", "data": {"echo_id": "A2", "prompt": "{{input}}", "title": "Alpha 2"}},
             {"id": "if", "type": "op.if", "data": {"conditions": [{"left": "{{input}}", "op": "equals", "right": gate_b}]}},
             {"id": "b1", "type": "agent", "data": {"echo_id": "B", "prompt": "{{input}}", "title": "Beta"}},
             {"id": "c1", "type": "agent", "data": {"echo_id": "C", "prompt": "{{input}}"}},
             {"id": "agg", "type": "op.aggregate", "data": {"title": "All", **agg_data}},
             {"id": "w", "type": "vault.write", "data": {"vault_id": vid, "path": "Out.md", "mode": "overwrite"}}]
    edges = [{"source": "t1", "target": "a1"}, {"source": "a1", "target": "a2"},
             {"source": "t1", "target": "if"}, {"source": "if", "target": "b1", "source_handle": "true"},
             {"source": "t1", "target": "c1"},
             {"source": "a2", "target": "agg"}, {"source": "b1", "target": "agg"}, {"source": "c1", "target": "agg"},
             {"source": "agg", "target": "w"}]
    return {"nodes": nodes, "edges": edges}


def test_three_branches_make_one_message_and_one_downstream_run(env):
    wf = env.post("/api/workflows", json={"name": "Agg", **three_branches(env.vault["id"], {})}).json()
    run = env.wf.start(wf["id"], payload="go", wait=True)
    assert run["status"] == "done", run
    ids = [s["node_id"] for s in run["steps"]]
    assert ids.count("agg") == 1 and ids.count("w") == 1
    expected = SEP.join(["[A2] [A] go", "[B] go", "[C] go"])
    assert (env.root / "Out.md").read_text() == expected
    assert next(s for s in run["steps"] if s["node_id"] == "agg")["output"] == expected


def test_skipped_branch_does_not_block_and_is_left_out(env):
    wf = env.post("/api/workflows", json={"name": "Skip", **three_branches(env.vault["id"], {}, gate_b="nope")}).json()
    run = env.wf.start(wf["id"], payload="go", wait=True)
    assert run["status"] == "done"
    assert "b1" not in [s["node_id"] for s in run["steps"]]
    assert (env.root / "Out.md").read_text() == SEP.join(["[A2] [A] go", "[C] go"])


def test_order_arrival_and_headers_use_node_names(env):
    g = three_branches(env.vault["id"], {"order": "arrival", "include_headers": True, "separator": "\n\n"})
    wf = env.post("/api/workflows", json={"name": "Arrival", **g}).json()
    env.wf.start(wf["id"], payload="go", wait=True)
    assert (env.root / "Out.md").read_text() == (
        "## Ask an echo\n\n[C] go\n\n## Alpha 2\n\n[A2] [A] go\n\n## Beta\n\n[B] go")


def test_template_wraps_the_combined_text(env):
    g = three_branches(env.vault["id"], {"separator": ", ", "template": "{{count}} parts for {{node.t1}}: {{inputs}}."})
    wf = env.post("/api/workflows", json={"name": "Tpl", **g}).json()
    env.wf.start(wf["id"], payload="go", wait=True)
    assert (env.root / "Out.md").read_text() == "3 parts for go: [A2] [A] go, [B] go, [C] go."


def test_settings_saved_reloaded_and_validated(env):
    g = three_branches(env.vault["id"], {"order": "arrival", "separator": " / ", "include_headers": True})
    wf = env.post("/api/workflows", json={"name": "Keep", **g}).json()
    saved = next(n for n in wf["nodes"] if n["id"] == "agg")["data"]
    assert saved == {"title": "All", "order": "arrival", "separator": " / ", "include_headers": True, "template": ""}
    again = env.get(f"/api/workflows/{wf['id']}").json()
    assert next(n for n in again["nodes"] if n["id"] == "agg")["data"] == saved
    bad = three_branches(env.vault["id"], {"order": "sideways"})
    res = env.post("/api/workflows", json={"name": "Bad", **bad})
    assert res.status_code == 400 and "All: Order" in res.json()["detail"]


def test_preview_uses_latest_run_and_placeholders(env):
    g = three_branches(env.vault["id"], {"separator": " | "})
    wf = env.post("/api/workflows", json={"name": "Prev", **g}).json()
    url = f"/api/workflows/{wf['id']}/aggregate/preview"
    before = env.post(url, json={"node_id": "agg"}).json()
    assert before["run_id"] is None and before["error"] is None
    assert before["text"] == "(the output of Alpha 2) | (the output of Beta) | (the output of Ask an echo)"
    assert all(p["sample"] for p in before["parts"])
    env.wf.start(wf["id"], payload="go", wait=True)
    after = env.post(url, json={"node_id": "agg", "data": {"separator": " | ", "order": "arrival",
                                                           "include_headers": True}}).json()
    assert after["run_id"] and not any(p["sample"] for p in after["parts"])
    assert after["text"] == "## Ask an echo\n\n[C] go | ## Alpha 2\n\n[A2] [A] go | ## Beta\n\n[B] go"
    bad = env.post(url, json={"node_id": "agg", "data": {"order": "x"}}).json()
    assert bad["error"] and bad["text"] == ""
