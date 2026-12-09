"""CASE operator: several labelled condition groups in one node, TRUE / FALSE exits, the matched label."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import cases as K
from brain2.workflows import service as W


def cond(op, right="", left="{{input}}"):
    return {"left": left, "op": op, "right": right}


THREE = [{"label": "Urgent", "conditions": [cond("contains", "urgent")]},
         {"label": "Bug", "mode": "any", "conditions": [cond("contains", "bug"), cond("contains", "crash")]},
         {"label": "Long", "conditions": [cond("matches", r"\w{12,}")]}]


# ---------------------------------------------------------------- model
def test_normalize_fills_labels_and_modes():
    data = {"title": "Triage", "cases": [{"conditions": [cond("contains", "x")]}, {"label": "  B ", "match": "any"}]}
    K.normalize(data)
    assert data == {"title": "Triage", "match": "first", "cases": [
        {"label": "Case 1", "mode": "all", "conditions": [{"left": "{{input}}", "op": "contains", "right": "x", "case_sensitive": False}]},
        {"label": "B", "mode": "any", "conditions": []}]}
    # idempotent: a saved configuration reloads identical
    again = K.normalize(dict(data))
    assert again == data


@pytest.mark.parametrize("data,msg", [
    ({"cases": "x"}, "list"),
    ({"cases": [], "match": "all"}, "first"),
    ({"cases": ["x"]}, "object"),
    ({"cases": [{"label": 3}]}, "text"),
    ({"cases": [{"mode": "most"}]}, "all"),
    ({"cases": [{"label": "R", "conditions": [cond("matches", "[a-")]}]}, "R: The pattern"),
    ({"cases": [{}] * (K.MAX_CASES + 1)}, "at most"),
])
def test_normalize_rejects(data, msg):
    with pytest.raises(K.CaseError, match=msg):
        K.normalize(data)


def test_evaluate_first_and_any():
    render = lambda s: s.replace("{{input}}", "urgent bug report")  # noqa: E731
    assert K.evaluate({"cases": THREE}, render)[0] == ["Urgent"]
    matched, details = K.evaluate({"cases": THREE, "match": "first"}, render)
    assert [d["label"] for d in details] == ["Urgent"]  # stops at the first match
    matched, details = K.evaluate({"cases": THREE, "match": "any"}, render)
    assert matched == ["Urgent", "Bug"] and [d["result"] for d in details] == [True, True, False]
    assert K.label_of(matched) == "Urgent, Bug"
    assert K.evaluate({"cases": THREE}, lambda s: s.replace("{{input}}", "fine"))[0] == []


def test_evaluate_errors():
    with pytest.raises(K.CaseError, match="Add a case"):
        K.evaluate({"cases": []}, str)
    with pytest.raises(K.CaseError, match="Empty: add a condition"):
        K.evaluate({"cases": [{"label": "Empty"}]}, str)
    # a case after the first match is never evaluated, so it can't fail the run
    assert K.evaluate({"cases": [{"label": "A", "conditions": [cond("not_empty")]}, {"label": "Empty"}]}, lambda s: "x")[0] == ["A"]


def test_case_is_a_known_operator():
    assert W.category("op.case") == "operator" and "op.case" not in W.RESERVED_TYPES
    assert W.exits("op.case") == ["true", "false"]


# ---------------------------------------------------------------- the CASE node in a workflow
@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        yield c


def case_graph(vid, case_data):
    """Run manually -> CASE "Triage" -> TRUE: Yes.md ("<label>: <input>"), FALSE: No.md."""
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "c1", "type": "op.case", "data": {"title": "Triage", **case_data}},
             {"id": "yes", "type": "vault.write", "data": {"vault_id": vid, "path": "Yes.md", "mode": "overwrite",
                                                           "content": '{{node."Triage".case}}|{{node.c1.case}}: {{input}}'}},
             {"id": "no", "type": "vault.write", "data": {"vault_id": vid, "path": "No.md", "mode": "overwrite",
                                                          "content": "none [{{node.c1.case}}] {{input}}"}}]
    edges = [{"source": "t1", "target": "c1"}, {"source": "c1", "target": "yes", "source_handle": "true"},
             {"source": "c1", "target": "no", "source_handle": "false"}]
    return {"nodes": nodes, "edges": edges}


def test_case_with_three_cases_exits_true_and_exposes_the_label(env):
    wf = env.post("/api/workflows", json={"name": "CASE", **case_graph(env.vault["id"], {"cases": THREE})}).json()
    run = env.wf.start(wf["id"], payload="app crash on start", wait=True)
    assert run["status"] == "done", run
    assert [s["node_id"] for s in run["steps"]] == ["t1", "c1", "yes"]
    step = run["steps"][1]
    assert step["exit"] == "true" and step["case"] == "Bug" and step["output"] == "app crash on start"
    assert (env.root / "Yes.md").read_text() == "Bug|Bug: app crash on start"
    run = env.wf.start(wf["id"], payload="supercalifragilistic", wait=True)
    assert run["steps"][1]["case"] == "Long"


def test_case_no_match_exits_false(env):
    wf = env.post("/api/workflows", json={"name": "CASE", **case_graph(env.vault["id"], {"cases": THREE})}).json()
    run = env.wf.start(wf["id"], payload="all good", wait=True)
    assert [s["node_id"] for s in run["steps"]] == ["t1", "c1", "no"]
    assert run["steps"][1]["exit"] == "false" and run["steps"][1]["case"] == ""
    assert (env.root / "No.md").read_text() == "none [] all good" and not (env.root / "Yes.md").exists()


def test_case_match_any_lists_every_label(env):
    g = case_graph(env.vault["id"], {"match": "any", "cases": THREE})
    wf = env.post("/api/workflows", json={"name": "Any", **g}).json()
    run = env.wf.start(wf["id"], payload="URGENT: bug", wait=True)
    assert run["steps"][1]["case"] == "Urgent, Bug"


def test_two_cases_route_to_two_docs(env):
    """CASE routing to two docs: an IF after the CASE reads its label (the e2e scenario of the card)."""
    vid = env.vault["id"]
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "c1", "type": "op.case", "data": {"title": "Kind", "cases": [
                 {"label": "Idea", "conditions": [cond("starts_with", "idea")]},
                 {"label": "Task", "conditions": [cond("starts_with", "todo")]}]}},
             {"id": "if1", "type": "op.if", "data": {"conditions": [cond("equals", "Idea", '{{node."Kind".case}}')]}},
             {"id": "ideas", "type": "vault.write", "data": {"vault_id": vid, "path": "Ideas.md", "mode": "append"}},
             {"id": "tasks", "type": "vault.write", "data": {"vault_id": vid, "path": "Tasks.md", "mode": "append"}}]
    edges = [{"source": "t1", "target": "c1"}, {"source": "c1", "target": "if1", "source_handle": "true"},
             {"source": "if1", "target": "ideas", "source_handle": "true"},
             {"source": "if1", "target": "tasks", "source_handle": "false"}]
    wf = env.post("/api/workflows", json={"name": "Route", "nodes": nodes, "edges": edges}).json()
    for p in ("idea: a", "todo: b", "nothing"):
        assert env.wf.start(wf["id"], payload=p, wait=True)["status"] == "done"
    assert "idea: a" in (env.root / "Ideas.md").read_text() and "todo" not in (env.root / "Ideas.md").read_text()
    assert "todo: b" in (env.root / "Tasks.md").read_text() and "nothing" not in (env.root / "Tasks.md").read_text()


def test_case_saved_and_reloaded_identical(env):
    g = case_graph(env.vault["id"], {"match": "any", "cases": THREE})
    wf = env.post("/api/workflows", json={"name": "Keep", **g}).json()
    saved = next(n for n in wf["nodes"] if n["id"] == "c1")["data"]
    assert [c["label"] for c in saved["cases"]] == ["Urgent", "Bug", "Long"] and saved["match"] == "any"
    again = env.patch(f"/api/workflows/{wf['id']}", json={"nodes": wf["nodes"], "edges": wf["edges"]}).json()
    assert next(n for n in again["nodes"] if n["id"] == "c1")["data"] == saved
    assert next(n for n in env.get(f"/api/workflows/{wf['id']}").json()["nodes"] if n["id"] == "c1")["data"] == saved


def test_case_validation_and_runtime_errors(env):
    g = case_graph(env.vault["id"], {"cases": [{"label": "R", "conditions": [cond("matches", "(")]}]})
    res = env.post("/api/workflows", json={"name": "Bad", **g})
    assert res.status_code == 400 and "Triage: R:" in res.json()["detail"]
    g = case_graph(env.vault["id"], {"cases": []})
    g["edges"].append({"source": "c1", "target": "no"})  # CASE has no "out" exit
    assert env.post("/api/workflows", json={"name": "Bad", **g}).status_code == 400
    wf = env.post("/api/workflows", json={"name": "Empty", **case_graph(env.vault["id"], {"cases": []})}).json()
    run = env.wf.start(wf["id"], payload="x", wait=True)
    assert run["status"] == "error" and "Add a case" in run["steps"][-1]["error"]


def test_case_label_reference_of_a_node_without_cases():
    ctx = W.RunContext("p")
    ctx.record({"id": "a", "data": {}}, "out")
    assert ctx.resolve("node.a.case") is None
    ctx.record({"id": "c", "data": {"title": "T"}}, "x", "true", {"case": "Bug"})
    assert ctx.resolve('node."T".case') == "Bug" and ctx.resolve("node.c.output") == "x"


# ---------------------------------------------------------------- live preview
def test_case_preview(env):
    wf = env.post("/api/workflows", json={"name": "Prev", **case_graph(env.vault["id"], {"cases": THREE})}).json()
    url = f"/api/workflows/{wf['id']}/conditions/preview"
    res = env.post(url, json={"node_id": "c1"}).json()
    assert res["run_id"] is None and res["result"] is False and res["case"] == "" and len(res["cases"]) == 3
    env.wf.start(wf["id"], payload="urgent crash", wait=True)
    res = env.post(url, json={"node_id": "c1"}).json()
    assert res["result"] is True and res["matched"] == ["Urgent"] and res["case"] == "Urgent" and res["match"] == "first"
    assert [c.get("skipped", False) for c in res["cases"]] == [False, True, True]
    assert res["cases"][1]["result"] is True  # still evaluated for the preview
    assert res["cases"][0]["conditions"][0] == {"left": "urgent crash", "op": "contains", "right": "urgent", "result": True}
    # unsaved data, any match, a test input
    res = env.post(url, json={"node_id": "c1", "data": {"match": "any", "cases": THREE}}).json()
    assert res["matched"] == ["Urgent", "Bug"] and res["case"] == "Urgent, Bug"
    res = env.post(url, json={"node_id": "c1", "data": {"cases": THREE}, "input": "nothing"}).json()
    assert res["result"] is False and res["matched"] == []
    # errors are reported: an empty case reached, no case, a bad shape
    res = env.post(url, json={"node_id": "c1", "data": {"cases": [{"label": "E"}]}}).json()
    assert res["result"] is None and "E: add a condition" in res["error"]
    assert "Add a case" in env.post(url, json={"node_id": "c1", "data": {"cases": []}}).json()["error"]
    assert env.post(url, json={"node_id": "c1", "data": {"cases": "x"}}).json()["error"]
