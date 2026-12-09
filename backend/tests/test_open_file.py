"""Open a file (do.open_file): data checks on save, the file must exist, links are http(s) only, one
workflow.notify event per step with what to open."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import openfile as O
from brain2.workflows import service as W


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    (root / "Daily").mkdir(parents=True)
    (root / "Daily" / "Today.md").write_text("# Today\n")
    (root / "report.pdf").write_bytes(b"%PDF-1.4\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "invoice.pdf").write_bytes(b"%PDF-1.4\n")
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.events = []
        publish = c.wf.publish

        def spy(ev):
            c.events.append(ev)
            publish(ev)

        c.wf.publish = spy
        c.root = root
        c.outside = outside
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        yield c


def make(env, data, name="Opener"):
    nodes = [{"id": "t", "type": "trigger.manual", "x": 0, "y": 0},
             {"id": "o", "type": "do.open_file", "x": 200, "y": 0, "data": data}]
    return env.post("/api/workflows", json={"name": name, "nodes": nodes, "edges": [{"source": "t", "target": "o"}]})


def notifies(env):
    return [e for e in env.events if e.get("type") == "workflow.notify"]


def run(env, data, payload=""):
    res = make(env, data)
    assert res.status_code in (200, 201), res.text
    return env.wf.start(res.json()["id"], payload=payload, wait=True)


def test_registry():
    assert W.category("do.open_file") == "do" and "do.open_file" not in W.RESERVED_TYPES
    assert W.exits("do.open_file") == ["out"]


def test_defaults_on_save(env):
    d = make(env, {}).json()["nodes"][1]["data"]
    assert d["target"] == "vault_file" and d["open_in"] == "brain2"
    d = make(env, {"target": "path"}).json()["nodes"][1]["data"]
    assert d["open_in"] == "os_default"
    # Links always open in the browser, whatever was stored.
    d = make(env, {"target": "url", "open_in": "brain2", "url": " https://example.com "}).json()["nodes"][1]["data"]
    assert d["open_in"] == "os_default" and d["url"] == "https://example.com"


@pytest.mark.parametrize("data, err", [
    ({"target": "printer"}, "Unknown target"),
    ({"open_in": "finder"}, "Unknown place"),
    ({"target": "url", "url": "file:///etc/passwd"}, "http"),
    ({"target": "url", "url": "javascript:alert(1)"}, "http"),
    ({"path": 12}, "text"),
    ({"target": "path", "file_path": "x" * 3000}, "too long"),
])
def test_invalid_data_rejected(env, data, err):
    res = make(env, data)
    assert res.status_code == 400 and err in res.json()["detail"]


def test_templated_url_saves_and_is_checked_when_run(env):
    assert make(env, {"target": "url", "url": "{{input}}"}).status_code == 201
    r = run(env, {"target": "url", "url": "{{input}}"}, payload="ftp://host/file")
    assert r["status"] == "error" and "http" in r["steps"][-1]["error"]
    assert not notifies(env)


def test_vault_note_opens_in_brain2(env):
    r = run(env, {"vault_id": env.vault["id"], "path": "/Daily/Today.md"})
    assert r["status"] == "done"
    step = r["steps"][-1]
    assert step["type"] == "do.open_file" and step["status"] == "done" and step["output"] == "Daily/Today.md"
    [ev] = notifies(env)
    assert ev["kind"] == "open" and ev["target"] == "vault_file" and ev["open_in"] == "brain2"
    assert ev["vault_id"] == env.vault["id"] and ev["path"] == "Daily/Today.md" and ev["name"] == "Today.md"
    assert ev["full_path"] == str(env.root / "Daily" / "Today.md")
    assert ev["workflow_name"] == "Opener" and ev["node_id"] == "o" and ev["run_id"] == r["id"] and ev["id"]


def test_vault_path_template(env):
    r = run(env, {"vault_id": env.vault["id"], "path": "Daily/{{input}}.md"}, payload="Today")
    assert r["status"] == "done"
    assert notifies(env)[0]["path"] == "Daily/Today.md"


def test_pdf_opens_with_default_app(env):
    r = run(env, {"vault_id": env.vault["id"], "path": "report.pdf", "open_in": "os_default"})
    assert r["status"] == "done"
    [ev] = notifies(env)
    assert ev["open_in"] == "os_default" and ev["full_path"] == str(env.root / "report.pdf")


def test_missing_vault_file_fails_clearly(env):
    r = run(env, {"vault_id": env.vault["id"], "path": "Daily/Nope.md"})
    assert r["status"] == "error"
    assert "File not found" in r["steps"][-1]["error"] and "Daily/Nope.md" in r["steps"][-1]["error"] and "Notes" in r["steps"][-1]["error"]
    assert r["steps"][-1]["status"] == "error"
    assert not notifies(env)


def test_unpicked_and_escaping_vault_paths(env):
    r = run(env, {"vault_id": env.vault["id"], "path": ""})
    assert r["status"] == "error" and "Pick the file" in r["steps"][-1]["error"]
    r = run(env, {"vault_id": env.vault["id"], "path": "../outside/invoice.pdf"})
    assert r["status"] == "error" and "Can't open" in r["steps"][-1]["error"]
    r = run(env, {"vault_id": "gone00000000", "path": "Daily/Today.md"})
    assert r["status"] == "error" and "removed" in r["steps"][-1]["error"]
    assert not notifies(env)


def test_full_path_with_default_app(env):
    pdf = env.outside / "invoice.pdf"
    r = run(env, {"target": "path", "file_path": str(pdf)})
    assert r["status"] == "done" and r["steps"][-1]["output"] == str(pdf.resolve())
    [ev] = notifies(env)
    assert ev["target"] == "path" and ev["open_in"] == "os_default" and ev["full_path"] == str(pdf.resolve())
    assert "vault_id" not in ev


def test_full_path_missing_or_relative(env):
    r = run(env, {"target": "path", "file_path": str(env.outside / "missing.pdf")})
    assert r["status"] == "error" and "File not found" in r["steps"][-1]["error"]
    r = run(env, {"target": "path", "file_path": "relative/file.pdf"})
    assert r["status"] == "error" and "full path" in r["steps"][-1]["error"]
    r = run(env, {"target": "path", "file_path": ""})
    assert r["status"] == "error" and "full path" in r["steps"][-1]["error"]


def test_full_path_in_brain2_needs_a_vault(env):
    inside = env.root / "Daily" / "Today.md"
    r = run(env, {"target": "path", "file_path": str(inside), "open_in": "brain2"})
    assert r["status"] == "done"
    [ev] = notifies(env)
    assert ev["vault_id"] == env.vault["id"] and ev["path"] == "Daily/Today.md"
    r = run(env, {"target": "path", "file_path": str(env.outside / "invoice.pdf"), "open_in": "brain2"})
    assert r["status"] == "error" and "isn't inside a vault" in r["steps"][-1]["error"]
    r = run(env, {"target": "path", "file_path": str(env.outside), "open_in": "brain2"})
    assert r["status"] == "error" and "folder" in r["steps"][-1]["error"]


def test_folder_opens_with_default_app(env):
    r = run(env, {"target": "path", "file_path": str(env.outside)})
    assert r["status"] == "done"


def test_url(env):
    r = run(env, {"target": "url", "url": "https://example.com/search?q={{input}}"}, payload="brain2")
    assert r["status"] == "done" and r["steps"][-1]["output"] == "https://example.com/search?q=brain2"
    [ev] = notifies(env)
    assert ev["target"] == "url" and ev["url"] == "https://example.com/search?q=brain2" and ev["open_in"] == "os_default"
    r = run(env, {"target": "url", "url": ""})
    assert r["status"] == "error" and "link" in r["steps"][-1]["error"]


def test_pure_rules():
    assert O.is_url("http://a.b") and O.is_url("HTTPS://x.y/z?q=1")
    assert not O.is_url("mailto:me@x.y") and not O.is_url("https://") and not O.is_url("https://a b")
    assert O.norm_path("\\Daily\\./Today.md") == "Daily/Today.md"
    assert O.open_in_of({"target": "path", "open_in": "brain2"}) == "brain2"
    assert O.output({"target": "url", "url": "https://x.y"}) == "https://x.y"
