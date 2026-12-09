"""Settings → Boards: delete reuses BoardService.delete (local file removed, merged boards cleaned up)."""

from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config


def test_delete_local_board_from_settings_updates_merged(tmp_path):
    home = tmp_path / "home"
    app = create_app(load_config(home), token=None, watch=False, gh=lambda q, v: {})
    with TestClient(app) as c:
        a = c.post("/api/boards", json={"name": "A"}).json()
        b = c.post("/api/boards", json={"name": "B"}).json()
        d = c.post("/api/boards", json={"name": "D", "kind": "github", "config": {"owner": "acme", "number": 7}}).json()
        m = c.post("/api/boards", json={"name": "M", "kind": "merged", "config": {"boards": [a["id"], b["id"], d["id"]]}}).json()
        f = home / "internal-boards" / f"{a['id']}.md"
        assert f.exists()

        listed = {x["id"]: x for x in c.get("/api/boards").json()}
        assert listed[d["id"]]["kind"] == "github" and listed[d["id"]]["config"]["owner"] == "acme"
        assert listed[d["id"]]["config"]["number"] == 7

        assert c.delete(f"/api/boards/{a['id']}").json() == {"ok": True}
        assert not f.exists()
        listed = {x["id"]: x for x in c.get("/api/boards").json()}
        assert a["id"] not in listed
        assert listed[m["id"]]["config"]["boards"] == [b["id"], d["id"]]
        # The other local board keeps its file; the GitHub board is untouched.
        assert (home / "internal-boards" / f"{b['id']}.md").exists()
        assert listed[d["id"]]["config"] == {"owner": "acme", "number": 7, "field": None}
