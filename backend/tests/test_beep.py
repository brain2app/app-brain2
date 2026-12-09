"""Beep a sound (do.beep): data checks on save, one workflow.notify event per step, the step never waits."""

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import beep as B
from brain2.workflows import service as W


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    (root / "Sounds").mkdir(parents=True)
    (root / "Sounds" / "ding.mp3").write_bytes(b"ID3")
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.events = []
        publish = c.wf.publish

        def spy(ev):
            c.events.append(ev)
            publish(ev)

        c.wf.publish = spy
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        yield c


def make(env, data, name="Beeper"):
    nodes = [{"id": "t", "type": "trigger.manual", "x": 0, "y": 0},
             {"id": "b", "type": "do.beep", "x": 200, "y": 0, "data": data}]
    return env.post("/api/workflows", json={"name": name, "nodes": nodes, "edges": [{"source": "t", "target": "b"}]})


def notifies(env):
    return [e for e in env.events if e.get("type") == "workflow.notify"]


def test_registry():
    assert W.category("do.beep") == "do" and "do.beep" not in W.RESERVED_TYPES
    assert W.exits("do.beep") == ["out"]


def test_defaults_on_save(env):
    wf = make(env, {}).json()
    d = wf["nodes"][1]["data"]
    assert d["sound"] == "chime"
    assert B.repeat_of(d) == 1


@pytest.mark.parametrize("data, err", [
    ({"sound": "trumpet"}, "Unknown sound"),
    ({"repeat": 0}, "1 to 5"),
    ({"repeat": 6}, "1 to 5"),
    ({"repeat": "lots"}, "1 to 5"),
    ({"repeat": True}, "1 to 5"),
    ({"message": 12}, "text"),
    ({"sound": "custom", "vault_id": "v", "path": "Notes/todo.md"}, "audio file"),
])
def test_invalid_data_rejected(env, data, err):
    res = make(env, data)
    assert res.status_code == 400 and err in res.json()["detail"]


def test_long_message_cut_and_repeat_coerced(env):
    wf = make(env, {"repeat": "3", "message": "x" * 500}).json()
    d = wf["nodes"][1]["data"]
    assert d["repeat"] == 3 and len(d["message"]) == B.MAX_MESSAGE


def test_run_publishes_one_notify_event(env):
    wf = make(env, {"sound": "alert", "repeat": 2, "message": "Done: {{input}} in {{workflow}}"}).json()
    run = env.wf.start(wf["id"], payload="build", wait=True)
    assert run["status"] == "done"
    step = run["steps"][-1]
    assert step["type"] == "do.beep" and step["status"] == "done"
    assert step["output"] == "Done: build in Beeper"
    [ev] = notifies(env)
    assert ev["kind"] == "beep" and ev["sound"] == "alert" and ev["repeat"] == 2
    assert ev["message"] == "Done: build in Beeper"
    assert ev["workflow_id"] == wf["id"] and ev["workflow_name"] == "Beeper" and ev["node_id"] == "b"
    assert ev["run_id"] == run["id"] and ev["id"]
    assert "vault_id" not in ev


def test_run_without_message(env):
    wf = make(env, {"sound": "system", "repeat": 3}).json()
    run = env.wf.start(wf["id"], wait=True)
    assert run["steps"][-1]["output"] == "Beeped: System sound ×3"
    assert notifies(env)[0]["message"] == ""


def test_custom_sound_needs_a_file(env):
    wf = make(env, {"sound": "custom"}).json()  # saved fine: the file is picked later
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error" and "sound file" in run["steps"][-1]["error"]
    assert notifies(env) == []


def test_custom_sound_event_carries_the_file(env):
    wf = make(env, {"sound": "custom", "vault_id": env.vault["id"], "path": "/Sounds\\ding.mp3"}).json()
    assert wf["nodes"][1]["data"]["path"] == "Sounds/ding.mp3"
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "done"
    [ev] = notifies(env)
    assert ev["sound"] == "custom" and ev["vault_id"] == env.vault["id"] and ev["path"] == "Sounds/ding.mp3"
    assert run["steps"][-1]["output"] == "Beeped: Sounds/ding.mp3"


def test_each_run_has_its_own_event_id(env):
    wf = make(env, {}).json()
    env.wf.start(wf["id"], wait=True)
    env.wf.start(wf["id"], wait=True)
    a, b = notifies(env)
    assert a["id"] != b["id"]


def test_beep_passes_on_to_next_step(env):
    nodes = [{"id": "t", "type": "trigger.manual", "x": 0, "y": 0},
             {"id": "b", "type": "do.beep", "x": 200, "y": 0, "data": {"message": "hi {{input}}"}},
             {"id": "w", "type": "vault.write", "x": 400, "y": 0,
              "data": {"vault_id": env.vault["id"], "path": "Out.md", "mode": "overwrite", "content": "{{input}}"}}]
    wf = env.post("/api/workflows", json={"name": "Chain", "nodes": nodes,
                                          "edges": [{"source": "t", "target": "b"}, {"source": "b", "target": "w"}]}).json()
    run = env.wf.start(wf["id"], payload="you", wait=True)
    assert run["status"] == "done" and [s["type"] for s in run["steps"]] == ["trigger.manual", "do.beep", "vault.write"]
    assert run["steps"][-1]["output"] == "hi you"
