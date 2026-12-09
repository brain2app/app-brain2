"""IF operator: the condition operators, the IF node's TRUE / FALSE routing, references and Convert to IF."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import conditions as C
from brain2.workflows import service as W


# ---------------------------------------------------------------- operator table
@pytest.mark.parametrize("left,op,right,cs,expected", [
    # contains / not_contains (case ignored unless case_sensitive; an empty right text is always contained)
    ("Hello World", "contains", "world", False, True),
    ("Hello World", "contains", "world", True, False),
    ("Hello World", "contains", "", False, True),
    ("Hello", "contains", "bye", False, False),
    ("Hello World", "not_contains", "WORLD", False, False),
    ("Hello World", "not_contains", "WORLD", True, True),
    ("Hello", "not_contains", "bye", False, True),
    # equals / not_equals (both sides trimmed)
    ("  done\n", "equals", "Done", False, True),
    ("done", "equals", "Done", True, False),
    ("done", "equals", "don", False, False),
    ("done", "not_equals", "DONE", False, False),
    ("done", "not_equals", "later", False, True),
    # starts_with / ends_with
    ("Report: ok\n", "starts_with", "report", False, True),
    ("Report: ok", "starts_with", "ok", False, False),
    ("Report: ok\n", "ends_with", "OK", False, True),
    ("Report: ok", "ends_with", "OK", True, False),
    # matches (regex search; ^/$ at line breaks; case ignored by default)
    ("order 1234 shipped", "matches", r"\d{4}", False, True),
    ("order shipped", "matches", r"\d{4}", False, False),
    ("first\nERROR: x", "matches", r"^error:", False, True),
    ("first\nERROR: x", "matches", r"^error:", True, False),
    # is_empty / not_empty (whitespace only = empty; right side ignored)
    ("", "is_empty", "", False, True),
    (" \n\t", "is_empty", "x", False, True),
    ("x", "is_empty", "", False, False),
    ("x", "not_empty", "", False, True),
    ("  ", "not_empty", "", False, False),
    # numbers
    ("10", "gt", "9", False, True),
    ("9", "gt", "10", False, False),
    ("9", "gt", "9", False, False),
    (" 3.5 ", "lt", "4", False, True),
    ("4", "lt", "4", False, False),
    ("4", "gte", "4", False, True),
    ("1,5", "gte", "1.5", False, True),
    ("-2", "lte", "-2", False, True),
    ("1e3", "gt", "999", False, True),
    ("abc", "gt", "1", False, False),  # not a number: false
    ("5", "lt", "", False, False),
    ("nan", "lte", "5", False, False),
])
def test_operator_table(left, op, right, cs, expected):
    assert C.compare(left, op, right, cs) is expected


def test_every_operator_is_in_the_table():
    assert set(C.OPS) == {"contains", "not_contains", "equals", "not_equals", "starts_with", "ends_with", "matches",
                          "is_empty", "not_empty", "gt", "lt", "gte", "lte"}
    assert not C.takes_right("is_empty") and not C.takes_right("not_empty") and C.takes_right("gt")


def test_operators_match_frontend():
    """The condition builder lists the same operators, labels and order (app/src/workflows/conditions.ts)."""
    import re
    from pathlib import Path
    src = (Path(__file__).resolve().parents[2] / "app" / "src" / "workflows" / "conditions.ts").read_text(encoding="utf-8")
    body = src[src.index("export const OPS"):src.index("const OP_INFO")]
    front = [(op, label, right == "true") for op, label, right in
             re.findall(r'op: "(\w+)", label: "([^"]+)", right: (true|false)', body)]
    assert front == [(op, label, right) for op, (label, right) in C.OPS.items()]


def test_aliases_and_bad_input():
    assert C.compare("5", ">", "3") and C.compare("a", "==", "A") and C.compare("a", "!=", "b")
    with pytest.raises(C.ConditionError):
        C.compare("x", "rocket", "y")
    with pytest.raises(C.ConditionError):
        C.compare("x", "matches", "(unclosed")


def test_normalize():
    d = {"title": "Check", "left": "{{trigger}}", "op": ">=", "right": 3}
    C.normalize(d)
    assert d == {"title": "Check", "match": "all",
                 "conditions": [{"left": "{{trigger}}", "op": "gte", "right": "3", "case_sensitive": False}]}
    d = {"conditions": [{"op": "is_empty"}], "match": "any"}
    assert C.normalize(d)["conditions"] == [{"left": "{{input}}", "op": "is_empty", "right": "", "case_sensitive": False}]
    assert C.normalize({})["conditions"] == []
    for bad in ({"match": "some"}, {"conditions": "x"}, {"conditions": [{"op": "nope"}]},
                {"conditions": [{"op": "matches", "right": "[a-"}]}, {"conditions": [{}] * 21},
                {"conditions": [{"left": {"x": 1}}]}):
        with pytest.raises(C.ConditionError):
            C.normalize(bad)
    # a pattern built from a template is checked when the IF runs, not on save
    assert C.normalize({"conditions": [{"op": "matches", "right": "{{var.P}}"}]})


def test_evaluate_all_and_any():
    data = {"match": "all", "conditions": [{"op": "contains", "right": "a"}, {"op": "contains", "right": "b"}]}
    render = lambda t: t.replace("{{input}}", "a only")  # noqa: E731
    ok, details = C.evaluate(data, render)
    assert ok is False and [d["result"] for d in details] == [True, False]
    assert C.evaluate({**data, "match": "any"}, render)[0] is True
    with pytest.raises(C.ConditionError):
        C.evaluate({"conditions": []}, render)
    with pytest.raises(C.ConditionError):
        C.evaluate({"conditions": [{"op": "matches", "right": "{{p}}"}]}, lambda t: "(" if t == "{{p}}" else t)


@pytest.mark.parametrize("data,op,right", [
    ({"contains": " go ", "negate": False}, "contains", "go"),
    ({"contains": "go", "negate": True}, "not_contains", "go"),
    ({"contains": "", "negate": False}, "not_empty", ""),
    ({"contains": "  ", "negate": True}, "is_empty", ""),
    ({}, "not_empty", ""),
])
def test_from_filter(data, op, right):
    out = C.from_filter({**data, "title": "Gate"})
    assert out == {"title": "Gate", "match": "all",
                   "conditions": [{"left": "{{input}}", "op": op, "right": right, "case_sensitive": False}]}


def test_describe():
    assert C.describe({"left": "{{input}}", "op": "contains", "right": "x"}) == "{{input}} contains “x”"
    assert C.describe({"left": "{{trigger}}", "op": "is_empty"}) == "{{trigger}} is empty"


# ---------------------------------------------------------------- the IF node in a workflow
class FakeEchoes:
    def run(self, echo_id, prompt, cwd=None, extra=None, wait=False, timeout=None):
        return {"kind": "api", "output": f"echo says {prompt}"}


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


def if_graph(vid, if_data):
    """Run manually -> IF -> TRUE: Yes.md, FALSE: No.md (both Write a doc, overwrite)."""
    nodes = [{"id": "t1", "type": "trigger.manual", "data": {"title": "Start"}},
             {"id": "if1", "type": "op.if", "data": if_data},
             {"id": "yes", "type": "vault.write", "data": {"vault_id": vid, "path": "Yes.md", "mode": "overwrite"}},
             {"id": "no", "type": "vault.write", "data": {"vault_id": vid, "path": "No.md", "mode": "overwrite"}}]
    edges = [{"source": "t1", "target": "if1"}, {"source": "if1", "target": "yes", "source_handle": "true"},
             {"source": "if1", "target": "no", "source_handle": "false"}]
    return {"nodes": nodes, "edges": edges}


def test_if_is_a_known_operator():
    assert W.category("op.if") == "operator" and "op.if" not in W.RESERVED_TYPES
    assert W.exits("op.if") == ["true", "false"]


def test_if_routes_true_or_false_only(env):
    g = if_graph(env.vault["id"], {"conditions": [{"left": "{{input}}", "op": "contains", "right": "x"}]})
    wf = env.post("/api/workflows", json={"name": "IF", **g}).json()
    assert wf["nodes"][1]["data"] == {"match": "all", "conditions": [
        {"left": "{{input}}", "op": "contains", "right": "x", "case_sensitive": False}]}
    run = env.wf.start(wf["id"], payload="a x b", wait=True)
    assert run["status"] == "done"
    assert [s["node_id"] for s in run["steps"]] == ["t1", "if1", "yes"]
    step = run["steps"][1]
    assert step["exit"] == "true" and step["output"] == "a x b"  # input passed on unchanged
    assert (env.root / "Yes.md").read_text() == "a x b" and not (env.root / "No.md").exists()
    (env.root / "Yes.md").unlink()
    run = env.wf.start(wf["id"], payload="y", wait=True)
    assert [s["node_id"] for s in run["steps"]] == ["t1", "if1", "no"]
    assert run["steps"][1]["exit"] == "false"
    assert (env.root / "No.md").read_text() == "y" and not (env.root / "Yes.md").exists()


def test_if_without_false_edge_just_ends_the_branch(env):
    g = if_graph(env.vault["id"], {"conditions": [{"op": "equals", "right": "go"}]})
    g["edges"] = g["edges"][:2]
    wf = env.post("/api/workflows", json={"name": "Half", **g}).json()
    run = env.wf.start(wf["id"], payload="stop", wait=True)
    assert run["status"] == "done" and [s["node_id"] for s in run["steps"]] == ["t1", "if1"]


def test_if_reads_earlier_nodes_vars_and_trigger(env):
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "a1", "type": "agent", "data": {"title": "Ask", "echo_id": "e1", "prompt": "{{input}}"}},
             {"id": "w1", "type": "vault.write", "data": {"title": "Log", "vault_id": vid, "path": "Log.md", "mode": "overwrite",
                                                          "content": "logged"}},
             {"id": "if1", "type": "op.if", "data": {"match": "all", "conditions": [
                 {"left": '{{node."ask"}}', "op": "starts_with", "right": "echo says"},
                 {"left": "{{node.w1.exit}}", "op": "equals", "right": "out"},
                 {"left": "{{trigger}}", "op": "matches", "right": "^go"},
                 {"left": "{{var.NEVER_SET}}", "op": "is_empty"},  # a variable never set reads as empty
                 {"left": "{{node.nope}}", "op": "is_empty"}]}},
             {"id": "yes", "type": "vault.write", "data": {"vault_id": vid, "path": "Yes.md", "mode": "overwrite"}}]
    edges = [{"source": "t1", "target": "a1"}, {"source": "a1", "target": "w1"}, {"source": "w1", "target": "if1"},
             {"source": "if1", "target": "yes", "source_handle": "true"}]
    wf = env.post("/api/workflows", json={"name": "Refs", "nodes": nodes, "edges": edges}).json()
    run = env.wf.start(wf["id"], payload="go now", wait=True)
    assert run["status"] == "done", run
    assert run["steps"][-1]["node_id"] == "yes"
    assert (env.root / "Yes.md").read_text() == "logged"  # the IF passed w1's output on


def test_if_with_a_bad_runtime_pattern_fails_the_run(env):
    g = if_graph(env.vault["id"], {"conditions": [{"op": "matches", "right": "{{trigger}}"}]})
    wf = env.post("/api/workflows", json={"name": "Bad", **g}).json()
    run = env.wf.start(wf["id"], payload="(", wait=True)
    assert run["status"] == "error" and "regular expression" in run["steps"][-1]["error"]


def test_if_validation_on_save(env):
    g = if_graph(env.vault["id"], {"conditions": [{"op": "matches", "right": "[a-"}]})
    res = env.post("/api/workflows", json={"name": "Bad", **g})
    assert res.status_code == 400 and "regular expression" in res.json()["detail"]
    g = if_graph(env.vault["id"], {"conditions": []})
    g["edges"].append({"source": "if1", "target": "no"})  # IF has no "out" exit
    res = env.post("/api/workflows", json={"name": "Bad", **g})
    assert res.status_code == 400 and "exit" in res.json()["detail"]


# ---------------------------------------------------------------- legacy filter + Convert to IF
def convert(wf):
    """What the editor's "Convert to IF" does: filter -> op.if (data from_filter), its edges leave from TRUE."""
    ids = {n["id"] for n in wf["nodes"] if n["type"] == "filter"}
    nodes = [{**n, "type": "op.if", "data": C.from_filter(n.get("data") or {})} if n["id"] in ids else n for n in wf["nodes"]]
    edges = [{**e, "source_handle": "true"} if e["source"] in ids else e for e in wf["edges"]]
    return nodes, edges


@pytest.mark.parametrize("filter_data", [{"contains": "go"}, {"contains": "GO", "negate": True}, {"contains": ""},
                                         {"contains": "", "negate": True}])
@pytest.mark.parametrize("payload", ["go now", "Let's GO", "stop", "", "   "])
def test_convert_to_if_preserves_behaviour(env, filter_data, payload):
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"}, {"id": "f1", "type": "filter", "data": dict(filter_data)},
             {"id": "w1", "type": "vault.write", "data": {"vault_id": vid, "path": "Out.md", "mode": "overwrite"}}]
    edges = [{"id": "e1", "source": "t1", "target": "f1"}, {"id": "e2", "source": "f1", "target": "w1"}]
    legacy = env.post("/api/workflows", json={"name": "Legacy", "nodes": nodes, "edges": edges}).json()
    old = env.wf.start(legacy["id"], payload=payload, wait=True)
    new_nodes, new_edges = convert(legacy)
    conv = env.post("/api/workflows", json={"name": "Converted", "nodes": new_nodes, "edges": new_edges}).json()
    new = env.wf.start(conv["id"], payload=payload, wait=True)
    assert old["status"] == new["status"] == "done"
    went_on = lambda r: any(s["node_id"] == "w1" for s in r["steps"])  # noqa: E731
    assert went_on(old) == went_on(new)


def test_legacy_filter_still_runs(env):
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"}, {"id": "f1", "type": "filter", "data": {"contains": "go"}},
             {"id": "w1", "type": "vault.write", "data": {"vault_id": vid, "path": "Out.md", "mode": "overwrite"}}]
    wf = env.post("/api/workflows", json={"name": "Old", "nodes": nodes, "edges": [
        {"source": "t1", "target": "f1"}, {"source": "f1", "target": "w1"}]}).json()
    run = env.wf.start(wf["id"], payload="nope", wait=True)
    assert [s["status"] for s in run["steps"]] == ["done", "skipped"]
    run = env.wf.start(wf["id"], payload="go", wait=True)
    assert [s["node_id"] for s in run["steps"]] == ["t1", "f1", "w1"]


# ---------------------------------------------------------------- live preview
def test_preview_uses_the_latest_run(env):
    g = if_graph(env.vault["id"], {"conditions": [{"op": "contains", "right": "x"}]})
    g["nodes"][0]["data"]["title"] = "Start"
    wf = env.post("/api/workflows", json={"name": "Preview", **g}).json()
    url = f"/api/workflows/{wf['id']}/conditions/preview"
    # no run yet: evaluated with an empty input
    res = env.post(url, json={"node_id": "if1"}).json()
    assert res["run_id"] is None and res["input"] == "" and res["result"] is False
    run = env.wf.start(wf["id"], payload="has x", wait=True)
    res = env.post(url, json={"node_id": "if1"}).json()
    assert res["run_id"] == run["id"] and res["input"] == "has x" and res["result"] is True
    assert res["conditions"] == [{"left": "has x", "op": "contains", "right": "x", "result": True}]
    # unsaved data from the editor, reading another node by name, any match, an unknown reference
    data = {"match": "any", "conditions": [{"left": '{{node."start"}}', "op": "equals", "right": "nope"},
                                           {"left": "{{node.ghost}}", "op": "is_empty"}]}
    res = env.post(url, json={"node_id": "if1", "data": data}).json()
    assert res["result"] is True and res["match"] == "any"
    assert res["conditions"][0]["left"] == "has x" and res["conditions"][0]["result"] is False
    assert res["conditions"][1]["missing"] == ["node.ghost"]
    # an input typed by the user wins; errors are reported, not raised
    assert env.post(url, json={"node_id": "if1", "input": "nothing"}).json()["result"] is False
    bad = env.post(url, json={"node_id": "if1", "data": {"conditions": [{"op": "matches", "right": "("}]}}).json()
    assert bad["result"] is None and "regular expression" in bad["error"]
    assert env.post(url, json={"node_id": "if1", "data": {"conditions": []}}).json()["error"]
    assert env.post(url, json={"node_id": "zzz"}).status_code == 400


def test_preview_falls_back_to_the_incoming_node(env):
    """An IF just added after a node that already ran: the preview reads that node's output as {{input}}."""
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "w1", "type": "vault.write", "data": {"vault_id": vid, "path": "x.md", "mode": "overwrite",
                                                          "content": "written {{input}}"}}]
    wf = env.post("/api/workflows", json={"name": "Fallback", "nodes": nodes,
                                          "edges": [{"source": "t1", "target": "w1"}]}).json()
    env.wf.start(wf["id"], payload="hello", wait=True)
    nodes.append({"id": "if1", "type": "op.if", "data": {"conditions": [{"op": "starts_with", "right": "written"}]}})
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": [
        {"source": "t1", "target": "w1"}, {"source": "w1", "target": "if1"}]})
    res = env.post(f"/api/workflows/{wf['id']}/conditions/preview", json={"node_id": "if1"}).json()
    assert res["input"] == "written hello" and res["result"] is True
