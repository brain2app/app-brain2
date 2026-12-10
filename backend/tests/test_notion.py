"""Notion as a vault: MCP client (OAuth registration, PKCE, rotating refresh, SSE) and the pull sync."""

import json
import time
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.notion import mcp as N
from brain2.notion import parse as NP
from brain2.notion.sync import NotionVaultSync

U = lambda pid: f"https://www.notion.so/{pid}"  # noqa: E731
P_WORK, P_MEET, P_DB, P_ROW, P_SOLO = "a" * 32, "b" * 32, "c" * 32, "d" * 32, "e" * 32


def page_text(pid, title, body, kind="page"):
    return (f'Here is the result of "view" for the Page with URL {U(pid)} as of 2026-11-30T10:00:00.000Z:\n'
            f'<{kind} url="{U(pid)}">\n<properties>\n{json.dumps({"title": title})}\n</properties>\n'
            f"<content>\n{body}\n</content>\n</{kind}>")


class FakeNotion:
    """Speaks just enough of Notion's OAuth + MCP Streamable HTTP for the tests."""

    def __init__(self):
        self.pages = {
            P_WORK: page_text(P_WORK, "Work", f'Intro text\n<page url="{U(P_MEET)}">Meeting notes</page>\n'
                                              f'<database url="{U(P_DB)}">Projects</database>\n'
                                              "![chart](https://prod-files-secure.s3.us-west-2.amazonaws.com/x/chart.png?sig=1)"),
            P_MEET: page_text(P_MEET, "Meeting notes", "- agenda\n- **decisions**"),
            P_DB: page_text(P_DB, "Projects", '<data-source url="collection://1234-abcd">Projects</data-source>', "database"),
            P_ROW: page_text(P_ROW, "Website redesign", "Row body"),
            P_SOLO: page_text(P_SOLO, "Reading list", "1. Book"),
        }
        self.refreshes, self.tokens_issued, self.calls = 0, 0, []

    def handler(self, req: httpx.Request) -> httpx.Response:
        path = req.url.path
        if req.url.host == "prod-files-secure.s3.us-west-2.amazonaws.com":
            return httpx.Response(200, content=b"PNG")
        if path == "/register":
            body = json.loads(req.content)
            assert body["token_endpoint_auth_method"] == "none"
            return httpx.Response(201, json={"client_id": "cid-1", "redirect_uris": body["redirect_uris"]})
        if path == "/token":
            form = parse_qs(req.content.decode())
            assert form["resource"] == [N.SERVER]
            if form["grant_type"] == ["refresh_token"]:
                self.refreshes += 1
                if form["refresh_token"] != [f"r{self.tokens_issued}"]:
                    return httpx.Response(400, json={"error": "invalid_grant"})
            else:
                assert form["code_verifier"][0]
            self.tokens_issued += 1
            return httpx.Response(200, json={"access_token": f"a{self.tokens_issued}",
                                             "refresh_token": f"r{self.tokens_issued}", "expires_in": 28800})
        if path == "/mcp":
            if req.method == "DELETE":
                return httpx.Response(200)
            assert req.headers["authorization"].startswith("Bearer a")
            msg = json.loads(req.content)
            if msg.get("method") == "notifications/initialized":
                return httpx.Response(202)
            if msg["method"] == "initialize":
                return httpx.Response(200, json={"jsonrpc": "2.0", "id": msg["id"], "result": {}},
                                      headers={"mcp-session-id": "s1"})
            assert req.headers.get("mcp-session-id") == "s1"
            name, args = msg["params"]["name"], msg["params"].get("arguments") or {}
            self.calls.append(name)
            result = self.tool(name, args)
            # Answer as an SSE stream, like the real server can.
            event = "event: message\ndata: " + json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n\n"
            return httpx.Response(200, text=event, headers={"content-type": "text/event-stream"})
        return httpx.Response(404)

    def tool(self, name, args):
        text = lambda t: {"content": [{"type": "text", "text": t}]}  # noqa: E731
        if name == "notion-list-private-pages":
            return text(json.dumps({"results": [{"type": "page", "url": U(P_WORK), "title": "Work"},
                                                {"type": "page", "url": U(P_SOLO), "title": "Reading list"}]}))
        if name == "notion-list-shared-pages":
            return text(json.dumps({"results": [{"type": "page", "url": U(P_WORK), "title": "Work"}]}))
        if name == "notion-fetch":
            return text(self.pages[NP.page_id(args["id"])])
        if name == "notion-query-data-sources":
            assert args["data_source_url"] == "collection://1234-abcd"
            return text(json.dumps({"results": [{"url": U(P_ROW), "Status": "In progress", "Owner": ["Ana"]}],
                                    "has_more": False}))
        return {"content": [{"type": "text", "text": "unknown tool"}], "isError": True}


@pytest.fixture
def env(tmp_path):
    fake = FakeNotion()
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        store = {}
        http = lambda: httpx.Client(transport=httpx.MockTransport(fake.handler))  # noqa: E731
        tokens = N.exchange_code(http(), {"client_id": "cid-1"}, "code", "verifier", "http://127.0.0.1:1/callback")
        store.update(tokens)
        accounts = app.state.accounts if hasattr(app.state, "accounts") else None
        vault = c.post("/api/vaults", json={"name": "Notion"}).json()
        vaults = app.state.vaults
        sync = NotionVaultSync(vaults, accounts, client=lambda aid: N.NotionMCP(store, store.update, http=http()),
                               downloader=http)
        vaults.update_vault(vault["id"], connections={"notion": ["acc1", ""]})
        c.fake, c.sync, c.vault, c.root, c.store = fake, sync, vault, vaults.root(vault["id"]), store
        yield c


def test_parse_fetch_text_form():
    p = NP.fetched({"text": FakeNotion().pages[P_WORK], "data": None}, U(P_WORK))
    assert p.title == "Work" and p.id == P_WORK and p.edited.startswith("2026-11-30")
    assert [(c.kind, c.title) for c in p.children] == [("page", "Meeting notes"), ("database", "Projects")]
    assert NP.page_id("https://www.notion.so/team/My-Page-" + "f" * 32 + "?v=1") == "f" * 32


def test_oauth_pieces():
    url = N.authorize_url("cid", "http://127.0.0.1:5/callback", "st", "ch")
    q = parse_qs(urlparse(url).query)
    assert q["code_challenge_method"] == ["S256"] and q["resource"] == [N.SERVER] and q["client_id"] == ["cid"]
    fake = FakeNotion()
    with httpx.Client(transport=httpx.MockTransport(fake.handler)) as http:
        assert N.register_client("http://127.0.0.1:5/callback", http) == {"client_id": "cid-1"}


def test_refresh_rotates_and_is_saved(env):
    saved = []
    tokens = {**env.store, "expires_at": time.time() - 1}
    with N.NotionMCP(tokens, saved.append, http=httpx.Client(transport=httpx.MockTransport(env.fake.handler))) as m:
        m.call("notion-list-shared-pages")
    assert env.fake.refreshes == 1 and saved and saved[-1]["refresh_token"] == "r2"


def test_pull_builds_folders_and_respects_local_work(env):
    s = env.sync.pull(env.vault["id"])
    root = env.root
    assert s["created"] == 5
    work = (root / "Work" / "Work.md").read_text()
    assert "[[Work/Meeting notes|Meeting notes]]" in work and "[[Work/Projects/Projects|Projects]]" in work
    assert "notion-url: https://www.notion.so/" + P_WORK in work
    assert "![[chart-" in work and len(list((root / "attachments").glob("chart-*.png"))) == 1
    row = (root / "Work" / "Projects" / "Website redesign.md").read_text()
    assert 'Status: "In progress"' in row and "Row body" in row
    assert "[[Work/Projects/Website redesign|Website redesign]]" in (root / "Work" / "Projects" / "Projects.md").read_text()
    assert (root / "Reading list.md").exists()

    # Local edit is kept; when Notion also changes, Notion's text lands next to it.
    meet = root / "Work" / "Meeting notes.md"
    meet.write_text(meet.read_text() + "\nmy local line\n")
    assert env.sync.pull(env.vault["id"])["kept_local"] == 1
    env.fake.pages[P_MEET] = page_text(P_MEET, "Meeting notes", "- agenda v2")
    s = env.sync.pull(env.vault["id"])
    assert s["conflicts"] == 1 and "my local line" in meet.read_text()
    assert "agenda v2" in (root / "Work" / "Meeting notes (Notion).md").read_text()
    assert env.sync.pull(env.vault["id"])["kept_local"] == 1 and "my local line" in meet.read_text()  # never overwritten

    # Untouched files follow Notion; deleted files stay deleted until Notion changes them.
    env.fake.pages[P_SOLO] = page_text(P_SOLO, "Reading list", "1. Book\n2. Another")
    assert env.sync.pull(env.vault["id"])["updated"] == 1
    (root / "Reading list.md").unlink()
    env.sync.pull(env.vault["id"])
    assert not (root / "Reading list.md").exists()


def test_status_and_attach_validation(env):
    st = env.sync.status(env.vault["id"])
    assert st["connection"] == {"account_id": "acc1", "root": None} and st["pages"] == 0
