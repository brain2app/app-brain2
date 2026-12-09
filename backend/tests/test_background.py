"""Background mode (W4-21): the setting the Electron main process reads at startup, and the live events its
bridge listens to (settings.changed, workflow.run) over the token-protected WebSocket."""

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from brain2.api.app import create_app
from brain2.config import load_config


@pytest.fixture
def client(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token="secret", watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.headers["Authorization"] = "Bearer secret"
        c.app_state = app.state
        c.root = root
        yield c


def test_setting_round_trip_keeps_other_settings(client):
    client.put("/api/settings", json={"skin": "minimal", "fontSize": 17})
    assert "backgroundWorkflows" not in client.get("/api/settings").json()  # absent = OFF (default)
    client.put("/api/settings", json={"backgroundWorkflows": True})
    s = client.get("/api/settings").json()
    assert s["backgroundWorkflows"] is True and s["skin"] == "minimal" and s["fontSize"] == 17
    client.put("/api/settings", json={"backgroundWorkflows": False})
    assert client.get("/api/settings").json()["backgroundWorkflows"] is False


def test_main_process_reads_setting_with_bearer_token(client):
    client.put("/api/settings", json={"backgroundWorkflows": True})
    assert client.get("/api/settings", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.get("/api/settings", headers={"Authorization": "Bearer secret"}).json()["backgroundWorkflows"] is True


def test_event_stream_needs_the_token(client):
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("/api/events?token=wrong") as ws:
            ws.receive_json()
    assert exc.value.code == 4401


def test_bridge_receives_settings_and_workflow_runs(client):
    vault = client.post("/api/vaults", json={"name": "Notes", "path": str(client.root)}).json()
    wf = client.post("/api/workflows", json={"name": "Bg", "nodes": [
        {"id": "t1", "type": "trigger.manual", "x": 0, "y": 0},
        {"id": "w1", "type": "vault.write", "x": 200, "y": 0,
         "data": {"vault_id": vault["id"], "path": "Bg.md", "content": "hello", "mode": "replace"}},
    ], "edges": [{"source": "t1", "target": "w1"}]}).json()
    with client.websocket_connect("/api/events?token=secret") as ws:
        client.put("/api/settings", json={"backgroundWorkflows": True})
        assert ws.receive_json()["type"] == "settings.changed"
        client.app_state.workflows.start(wf["id"], payload="", wait=True)
        statuses = []
        while not statuses or statuses[-1] == "running":
            ev = ws.receive_json()
            if ev["type"] == "workflow.run":
                assert ev["workflow_id"] == wf["id"] and ev["run"]["workflow_id"] == wf["id"]
                statuses.append(ev["run"]["status"])
    assert statuses[0] == "running" and statuses[-1] == "done"
    assert (client.root / "Bg.md").read_text() == "hello"
