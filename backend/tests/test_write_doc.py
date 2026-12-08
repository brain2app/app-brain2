"""Write a doc (vault.write): folder + name + content templates, if_exists behaviours, older path/mode nodes."""

import json

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import writedoc as D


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


def make(env, data, name="Writer"):
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "w", "type": "vault.write", "data": {"vault_id": env.vault["id"], **data}}]
    r = env.post("/api/workflows", json={"name": name, "nodes": nodes, "edges": [{"source": "t", "target": "w"}]})
    assert r.status_code == 201, r.text
    return r.json()


def run(env, wf, payload="hello"):
    return env.wf.start(wf["id"], payload=payload, wait=True)


def step(r, nid="w"):
    return next(s for s in r["steps"] if s["node_id"] == nid)


# ---------------------------------------------------------------- model
def test_normalize_fills_defaults_and_drops_old_keys():
    d = D.normalize({"vault_id": "v", "name": "Daily", "path": "old.md", "mode": "append"})
    assert d == {"vault_id": "v", "folder": "", "name": "Daily", "content": "{{input}}", "if_exists": "new_copy"}
    assert D.normalize(dict(d)) == d
    assert D.normalize({"name": "x", "folder": "/A\\B/"})["folder"] == "A/B"
    for data, msg in [({"name": "x", "if_exists": "merge"}, "If the note exists"), ({"name": 3}, "text"),
                      ({"name": "x", "folder": "../up"}, r"\.\."), ({"name": "x", "content": "x" * (D.MAX_CONTENT + 1)}, "at most")]:
        with pytest.raises(D.WriteDocError, match=msg):
            D.normalize(data)


def test_legacy_nodes_are_left_alone():
    old = {"vault_id": "v", "path": "Inbox/Log {{date}}.md", "mode": "append", "content": "x"}
    assert D.is_legacy(old) and D.normalize(dict(old)) == old
    assert D.is_legacy({}) and not D.is_legacy({"name": ""}) and not D.is_legacy({"if_exists": "fail"})
    assert D.from_legacy(old) == {"folder": "Inbox", "name": "Log {{date}}.md", "content": "x", "if_exists": "append",
                                  "older_append": True}
    assert D.from_legacy({"path": "Out.md", "mode": "overwrite"}) == {"folder": "", "name": "Out.md", "content": "{{input}}",
                                                                      "if_exists": "overwrite"}
    assert D.from_legacy({}) == {"folder": "", "name": "Workflow output {{date}}.md", "content": "{{input}}", "if_exists": "append",
                                 "older_append": True}
    assert D.from_legacy({"path": "x/data.csv", "mode": "overwrite"})["keep_ext"] is True
    assert "keep_ext" not in D.from_legacy({"path": "notes.txt"}) and "keep_ext" not in D.from_legacy({"path": "Log"})


def test_older_flags_are_kept_only_when_true():
    d = D.normalize({"name": "x", "if_exists": "fail", "older_append": True, "keep_ext": True})
    assert d["older_append"] is True and d["keep_ext"] is True
    d = D.normalize({"name": "x", "older_append": "yes", "keep_ext": False})
    assert "older_append" not in d and "keep_ext" not in d


def test_names_and_folders():
    assert D.file_name("Report 2026-12-08") == "Report 2026-12-08.md"
    assert D.file_name("Meeting 16:45") == "Meeting 16-45.md"
    assert D.file_name("a/b") == "a-b.md"
    assert D.file_name("notes.txt") == "notes.txt" and D.file_name("Note.MD") == "Note.md"
    assert D.file_name("photo.png") == "photo.png.md"  # only text extensions are kept
    assert D.file_name("v1.2") == "v1.2.md"  # an unknown extension stays part of the name
    assert D.file_name("  ..hidden ") == "hidden.md" and D.file_name("   ") == "Untitled.md"
    assert D.folder_path("Reports/ 2026 /./x:y") == "Reports/2026/x-y"
    assert D.folder_path("") == ""
    with pytest.raises(D.WriteDocError):
        D.folder_path("a/../../b")
    assert D.free_copy("A/N.md", lambda p: p in {"A/N 1.md"}) == "A/N 2.md"
    assert D.free_copy("data.csv", lambda p: False) == "data 1.csv"
    # keep_ext: the older rule (a name with a dot is written as is)
    assert D.file_name("data.csv", keep_ext=True) == "data.csv" and D.file_name("v1.2", keep_ext=True) == "v1.2"
    assert D.file_name("Log", keep_ext=True) == "Log.md" and D.file_name("a:b.csv", keep_ext=True) == "a-b.csv"


# ---------------------------------------------------------------- runs
def test_write_new_note_in_new_folder(env):
    wf = make(env, {"folder": "Reports/{{date}}", "name": "Daily {{workflow}}", "content": "# {{date}}\n\n{{input}}",
                    "if_exists": "fail"})
    r = run(env, wf, "all good")
    assert r["status"] == "done", r
    s = step(r)
    date = s["started_at"][:10]
    files = list((env.root / "Reports").rglob("*.md"))
    assert len(files) == 1
    rel = files[0].relative_to(env.root).as_posix()
    assert rel == f"Reports/{files[0].parent.name}/Daily Writer.md"
    assert files[0].read_text() == f"# {files[0].parent.name}\n\nall good"
    assert s["output"] == rel and s["path"] == rel and s["written"] == "created" and s["vault_id"] == env.vault["id"]
    assert len(date) == 10
    # indexed at once: the note is in the vault's file list / tree
    assert rel in [f["path"] for f in env.get(f"/api/vaults/{env.vault['id']}/files").json()]


def test_overwrite(env):
    (env.root / "Out.md").write_text("old")
    wf = make(env, {"name": "Out", "content": "{{input}}", "if_exists": "overwrite"})
    s = step(run(env, wf, "new"))
    assert (env.root / "Out.md").read_text() == "new" and s["written"] == "replaced" and s["output"] == "Out.md"


def test_new_copy(env):
    (env.root / "Out.md").write_text("keep me")
    wf = make(env, {"name": "Out", "if_exists": "new_copy"})
    assert step(run(env, wf, "one"))["output"] == "Out 1.md"
    s = step(run(env, wf, "two"))
    assert s["output"] == "Out 2.md" and s["written"] == "copy"
    assert (env.root / "Out.md").read_text() == "keep me"
    assert (env.root / "Out 1.md").read_text() == "one" and (env.root / "Out 2.md").read_text() == "two"


def test_fail_stops_the_run(env):
    (env.root / "Out.md").write_text("keep me")
    wf = make(env, {"name": "Out", "if_exists": "fail"})
    r = run(env, wf)
    assert r["status"] == "error" and "already exists" in step(r)["error"]
    assert (env.root / "Out.md").read_text() == "keep me"


def test_converted_append_node_appends(env):
    (env.root / "Log.md").write_text("first")
    wf = make(env, {"name": "Log", "if_exists": "append"})
    s = step(run(env, wf, "second"))
    assert (env.root / "Log.md").read_text() == "first\n\nsecond" and s["output"] == "second" and s["written"] == "appended"


def test_output_feeds_the_next_step(env):
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "w", "type": "vault.write", "data": {"vault_id": env.vault["id"], "name": "A", "if_exists": "overwrite"}},
             {"id": "w2", "type": "vault.write", "data": {"vault_id": env.vault["id"], "name": "B", "if_exists": "overwrite",
                                                         "content": "wrote {{input}} / {{node.w.path}}"}}]
    wf = env.post("/api/workflows", json={"name": "Chain", "nodes": nodes,
                                          "edges": [{"source": "t", "target": "w"}, {"source": "w", "target": "w2"}]}).json()
    assert run(env, wf)["status"] == "done"
    assert (env.root / "B.md").read_text() == "wrote A.md / A.md"


def test_rejects_bad_data_on_save(env):
    nodes = [{"id": "w", "type": "vault.write", "data": {"name": "x", "if_exists": "explode"}}]
    r = env.post("/api/workflows", json={"name": "Bad", "nodes": nodes})
    assert r.status_code == 400 and "If the note exists" in r.json()["detail"]


def test_folder_above_vault_fails_at_run(env):
    wf = make(env, {"folder": "{{input}}", "name": "x", "if_exists": "overwrite"})
    r = run(env, wf, "../../etc")
    assert r["status"] == "error" and ".." in step(r)["error"]


def test_missing_vault_fails(env):
    wf = make(env, {"name": "x"})
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": [
        {"id": "t", "type": "trigger.manual"}, {"id": "w", "type": "vault.write", "data": {"name": "x"}}]})
    r = run(env, env.get(f"/api/workflows/{wf['id']}").json())
    assert r["status"] == "error" and "Pick the vault" in step(r)["error"]


def test_own_write_is_suppressed(env):
    wf = make(env, {"name": "Own", "if_exists": "overwrite"})
    run(env, wf)
    assert (env.vault["id"], "Own.md") in env.wf._own_writes


# ---------------------------------------------------------------- older nodes
def test_legacy_append_unchanged(env):
    wf = make(env, {"path": "Inbox/Log", "mode": "append"})
    first = step(run(env, wf, "one"))
    step2 = step(run(env, wf, "two"))
    assert (env.root / "Inbox/Log.md").read_text() == "one\n\ntwo"
    assert first["output"] == "one" and step2["output"] == "two"  # the written text, as before
    stored = json.loads(json.dumps(env.get(f"/api/workflows/{wf['id']}").json()))
    data = stored["nodes"][1]["data"]
    assert data["path"] == "Inbox/Log" and data["mode"] == "append" and "name" not in data  # never rewritten


def test_legacy_overwrite_and_default_mode(env):
    wf = make(env, {"path": "Out.md", "mode": "overwrite", "content": "v={{input}}"})
    run(env, wf, "1")
    s = step(run(env, wf, "2"))
    assert (env.root / "Out.md").read_text() == "v=2" and s["output"] == "v=2"
    wf2 = make(env, {}, name="Bare")  # no path / mode: appends to "Workflow output <date>.md"
    run(env, wf2, "a")
    run(env, wf2, "b")
    out = list(env.root.glob("Workflow output *.md"))
    assert len(out) == 1 and out[0].read_text() == "a\n\nb"


def test_edited_older_node_writes_the_same_file(env):
    """An older node with a non-text extension writes the same file before and after it is saved in the new form."""
    wf = make(env, {"path": "Inbox/data.csv", "mode": "overwrite", "content": "a,b"})
    run(env, wf)
    assert (env.root / "Inbox/data.csv").read_text() == "a,b"
    converted = {"vault_id": env.vault["id"], **D.from_legacy({"path": "Inbox/data.csv", "mode": "overwrite", "content": "c,d"})}
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": [
        {"id": "t", "type": "trigger.manual"}, {"id": "w", "type": "vault.write", "data": converted}]})
    s = step(run(env, env.get(f"/api/workflows/{wf['id']}").json()))
    assert s["output"] == "Inbox/data.csv" and (env.root / "Inbox/data.csv").read_text() == "c,d"
    assert not (env.root / "Inbox/data.csv.md").exists()


def test_edited_older_append_node_keeps_appending(env):
    wf = make(env, {"path": "Inbox/Log2.md", "mode": "append", "content": "{{input}}"})
    run(env, wf, "one")
    converted = {"vault_id": env.vault["id"], **D.from_legacy({"path": "Inbox/Log2.md", "mode": "append", "content": "{{input}}"})}
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": [
        {"id": "t", "type": "trigger.manual"}, {"id": "w", "type": "vault.write", "data": converted}]})
    stored = env.get(f"/api/workflows/{wf['id']}").json()
    assert stored["nodes"][1]["data"]["older_append"] is True
    run(env, stored, "two")
    assert (env.root / "Inbox/Log2.md").read_text() == "one\n\ntwo"
    assert not (env.root / "Inbox/Log2 1.md").exists()
