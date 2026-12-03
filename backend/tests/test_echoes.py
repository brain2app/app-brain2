"""Echoes: agents stored as files, OpenAI-compatible API agents (mocked) and terminal agent commands."""

import json

import httpx
import pytest
from fastapi.testclient import TestClient

from brain2.accounts.secrets import MemorySecrets
from brain2.api.app import create_app
from brain2.config import load_config
from brain2.echoes import service as E


def fake_api(request: httpx.Request) -> httpx.Response:
    if request.headers.get("authorization") != "Bearer good":
        return httpx.Response(401, json={"error": {"message": "bad key"}})
    if request.url.path.endswith("/models"):
        return httpx.Response(200, json={"data": [{"id": "gpt-b"}, {"id": "gpt-a"}]})
    if request.url.path.endswith("/chat/completions"):
        body = json.loads(request.content)
        system = body["messages"][0]["content"]
        return httpx.Response(200, json={"choices": [{"message": {"content": f"{body['model']}|{system.count('## ')}|{body['messages'][1]['content']}"}}]})
    return httpx.Response(404)


@pytest.fixture
def env(tmp_path):
    secrets = MemorySecrets()
    http = lambda: httpx.Client(transport=httpx.MockTransport(fake_api))  # noqa: E731
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False, secret_store=secrets, http=http)
    with TestClient(app) as c:
        c.home = tmp_path / "home"
        c.secrets = secrets
        yield c


def test_api_agent_lifecycle(env):
    assert env.post("/api/echoes/validate", json={"base_url": "https://x.test/v1", "api_key": "bad"}).status_code == 400
    models = env.post("/api/echoes/validate", json={"base_url": "https://x.test/v1/", "api_key": "good"}).json()["models"]
    assert models == ["gpt-a", "gpt-b"]

    e = env.post("/api/echoes", json={"name": "Scribe", "kind": "api", "base_url": "https://x.test/v1/chat/completions",
                                      "model": "gpt-a", "api_key": "good", "purpose": "Write **notes**"}).json()
    assert e["base_url"] == "https://x.test/v1" and e["has_key"] and "api_key" not in e
    folder = env.home / "internal-echoes" / e["id"]
    assert (folder / "purpose.md").read_text() == "Write **notes**"
    assert "good" not in (folder / "echo.json").read_text()  # the key lives in the keychain only

    env.patch(f"/api/echoes/{e['id']}", json={"personality": "Calm", "guidelines": "Be brief"})
    out = env.post(f"/api/echoes/{e['id']}/run", json={"prompt": "hi"}).json()
    assert out == {"kind": "api", "output": "gpt-a|3|hi"}
    opts = env.get(f"/api/echoes/{e['id']}/models").json()
    assert opts["models"] == ["gpt-a", "gpt-b"] and opts["efforts"] == E.API_EFFORTS

    c = env.post(f"/api/echoes/{e['id']}/copy").json()
    assert c["name"] == "Scribe copy" and c["has_key"] and c["personality"] == "Calm"
    env.delete(f"/api/echoes/{e['id']}")
    assert [x["name"] for x in env.get("/api/echoes").json()] == ["Scribe copy"]
    assert not folder.exists() and env.secrets.get(f"echo:{e['id']}:api_key") is None


def test_validation(env):
    assert env.post("/api/echoes", json={"name": "", "kind": "api", "base_url": "https://x"}).status_code == 400
    assert env.post("/api/echoes", json={"name": "x" * 101, "kind": "api", "base_url": "https://x"}).status_code == 400
    assert env.post("/api/echoes", json={"name": "A", "kind": "robot"}).status_code == 400
    assert env.post("/api/echoes", json={"name": "A", "kind": "terminal", "cli": "vim"}).status_code == 400
    assert env.post("/api/echoes", json={"name": "A", "kind": "api", "base_url": "ftp://x"}).status_code == 400
    t = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude"}).json()
    assert t["model"] == "default" and "base_url" not in t
    assert env.get("/api/echoes/nope").status_code == 404
    clis = {c["id"]: c for c in env.get("/api/echoes/clis").json()}
    assert set(clis) == {"claude", "codex", "opencode"} and "sonnet" in clis["claude"]["models"]


def test_cli_commands_run_with_full_permissions(tmp_path):
    svc = E.EchoService(tmp_path, None, MemorySecrets())
    claude = svc.cli_command({"cli": "claude", "model": "sonnet"}, "/p.md", "/s.md", "posix")
    assert claude == 'claude -p "$(cat /p.md)" --append-system-prompt "$(cat /s.md)" --dangerously-skip-permissions --model sonnet'
    codex = svc.cli_command({"cli": "codex", "model": "default"}, "/p.md", "/s.md", "posix")
    assert codex.startswith("codex exec --dangerously-bypass-approvals-and-sandbox") and codex.endswith('"$(cat /p.md)"')
    oc = svc.cli_command({"cli": "opencode", "model": "anthropic/x"}, "/p.md", "/s.md", "powershell")
    assert oc == "opencode run --model 'anthropic/x' (Get-Content -Raw -LiteralPath '/p.md')"


def test_system_prompt_skips_empty_sections():
    p = E.system_prompt({"name": "Ada", "purpose": "Plan", "personality": " ", "guidelines": ""}, "Work in /tmp")
    assert "You are Ada" in p and "## Purpose\n\nPlan" in p and "Personality" not in p and p.endswith("Work in /tmp")


def test_versions_and_effort(env):
    clis = {c["id"]: c for c in env.get("/api/echoes/clis").json()}
    opus = next(f for f in clis["claude"]["families"] if f["family"] == "Opus")
    assert [v["id"] for v in opus["versions"]][:2] == ["opus", "claude-opus-5-5"]
    assert clis["claude"]["efforts"] == ["low", "medium", "high", "xhigh", "max"] and clis["opencode"]["efforts"] == []
    t = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude", "model": "claude-opus-4-8", "effort": "xhigh"}).json()
    assert (t["model"], t["effort"]) == ("claude-opus-4-8", "xhigh")
    assert env.post("/api/echoes", json={"name": "X", "kind": "terminal", "cli": "opencode", "effort": "high"}).status_code == 400
    assert env.patch(f"/api/echoes/{t['id']}", json={"effort": "turbo"}).status_code == 400
    opts = env.get(f"/api/echoes/{t['id']}/models").json()
    assert opts["families"][0]["family"] == "Default" and "claude-haiku-4-5" in opts["models"]

    svc = E.EchoService(env.home, None, MemorySecrets())
    cmd = svc.cli_command({"cli": "claude", "model": "claude-opus-4-8", "effort": "max"}, "/p", "/s", "posix")
    assert cmd.endswith("--model claude-opus-4-8 --effort max")
    codex = svc.cli_command({"cli": "codex", "model": "default", "effort": "high"}, "/p", "/s", "posix")
    assert "-c model_reasoning_effort=high" in codex
