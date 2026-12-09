"""Google / Microsoft sign-ins are renewed when the app opens (refresh_all, POST /api/accounts/refresh)."""

import time

import httpx
import pytest
from fastapi.testclient import TestClient

from brain2.accounts import providers as P
from brain2.accounts.secrets import MemorySecrets
from brain2.accounts.service import AccountService
from brain2.api.app import create_app
from brain2.config import load_config
from brain2.db import Database


class FakeTokens:
    """Stands in for the providers' token endpoints."""

    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.revoked: set[str] = set()
        self.offline = False

    def __call__(self, provider, config, data, client=None):
        rt = data.get("refresh_token", "")
        self.calls.append((provider, rt))
        if self.offline:
            raise httpx.ConnectError("no network")
        if rt in self.revoked:
            raise P.ProviderError("The sign-in expired or was revoked — reconnect this account")
        return {"access_token": f"new-{rt}", "refresh_token": None, "expires_at": time.time() + 3540}


@pytest.fixture
def fake(monkeypatch):
    f = FakeTokens()
    monkeypatch.setattr(P, "_token_request", f)
    return f


@pytest.fixture
def svc(tmp_path):
    db = Database(tmp_path / "b.db", tmp_path / "settings.json")
    events: list[dict] = []
    s = AccountService(db, MemorySecrets(), events.append, http=lambda: httpx.Client())
    s.events = events
    s.db.update_settings({"connectors.google": {"client_id": "gid"}, "connectors.microsoft": {"client_id": "mid"}})
    s.secrets.set("provider:google:client_secret", "gsecret")
    yield s
    db.close()


def add(svc, provider, email, rt, expires_in=-10, **extra):
    tokens = {"access_token": f"old-{rt}", "refresh_token": rt, "expires_at": time.time() + expires_in, **extra}
    return svc._insert(provider, None, email, tokens)


def test_refresh_success_updates_tokens_and_publishes(svc, fake):
    g = add(svc, "google", "me@gmail.com", "g-rt", scope="https://www.googleapis.com/auth/calendar.readonly")
    m = add(svc, "microsoft", "me@outlook.com", "m-rt", expires_in=3000)  # still valid: force renews it anyway
    svc.events.clear()
    before = time.time()
    out = svc.refresh_all(force=True)
    assert out["refreshed"] == 2 and out["errors"] == 0
    assert sorted(fake.calls) == [("google", "g-rt"), ("microsoft", "m-rt")]
    tok = svc.secrets.get_json(f"account:{g['id']}")
    assert tok["access_token"] == "new-g-rt"
    assert tok["refresh_token"] == "g-rt"  # kept when the provider doesn't send a new one
    assert tok["scope"].endswith("calendar.readonly")  # other fields survive
    assert tok["expires_at"] > before + 3000
    assert svc.secrets.get_json(f"account:{m['id']}")["access_token"] == "new-m-rt"
    assert {"type": "accounts.changed"} in svc.events
    assert all(a["status"] == "ok" for a in svc.list_accounts())


def test_invalid_grant_marks_error_without_deleting(svc, fake):
    g = add(svc, "google", "me@gmail.com", "dead-rt")
    ok = add(svc, "google", "work@gmail.com", "live-rt")
    fake.revoked.add("dead-rt")
    svc.events.clear()
    out = svc.refresh_all()
    assert out["refreshed"] == 1 and out["errors"] == 1
    bad = svc.get(g["id"])
    assert bad["status"] == "error" and "reconnect" in bad["error"] and bad["reconnect"] is True
    assert svc.get(ok["id"])["status"] == "ok" and svc.get(ok["id"])["reconnect"] is False
    assert len(svc.list_accounts()) == 2
    assert svc.secrets.get_json(f"account:{g['id']}")["refresh_token"] == "dead-rt"  # credentials kept
    assert {"type": "accounts.changed"} in svc.events


def test_real_invalid_grant_message(svc, monkeypatch):
    """The real token request turns Google's invalid_grant into a reconnect error."""
    def handler(request):
        return httpx.Response(400, json={"error": "invalid_grant", "error_description": "Token has been expired or revoked."})

    svc.http = lambda: httpx.Client(transport=httpx.MockTransport(handler))
    g = add(svc, "google", "me@gmail.com", "rt")
    out = svc.refresh_all()
    assert out["errors"] == 1
    acc = svc.get(g["id"])
    assert acc["status"] == "error" and acc["reconnect"] and "expired or was revoked" in acc["error"]


def test_recovery_clears_error(svc, fake):
    g = add(svc, "google", "me@gmail.com", "rt")
    svc.set_status(g["id"], "The sign-in expired — reconnect this account")
    svc.refresh_all()
    assert svc.get(g["id"])["status"] == "ok" and svc.get(g["id"])["error"] is None


def test_offline_keeps_status(svc, fake):
    g = add(svc, "google", "me@gmail.com", "rt")
    fake.offline = True
    svc.events.clear()
    out = svc.refresh_all()
    assert out["accounts"][0]["state"] == "offline" and out["errors"] == 0
    assert svc.get(g["id"])["status"] == "ok"
    assert svc.events == []


def test_missing_credentials_and_other_providers(svc, fake):
    g = svc._insert("google", None, "x@gmail.com", {})
    key = svc._insert("openai", None, None, "sk-123")  # not OAuth: left alone
    out = svc.refresh_all()
    assert [a["id"] for a in out["accounts"]] == [g["id"]]
    assert svc.get(g["id"])["status"] == "error" and svc.get(g["id"])["reconnect"]
    assert svc.get(key["id"])["status"] == "ok"
    assert fake.calls == []


def test_recent_and_unforced_skip(svc, fake):
    add(svc, "google", "me@gmail.com", "rt")
    svc.refresh_all()
    assert len(fake.calls) == 1
    svc.refresh_all(force=True)  # app start + window shown: no second round trip within a minute
    svc.refresh_all(force=False)  # token still valid
    assert len(fake.calls) == 1


def test_no_accounts_no_network(svc, fake):
    svc.events.clear()
    assert svc.refresh_all() == {"refreshed": 0, "errors": 0, "accounts": []}
    assert fake.calls == [] and svc.events == []


def test_calendar_access_after_refresh_needs_no_lazy_refresh(svc, fake):
    g = add(svc, "google", "me@gmail.com", "rt")
    svc.refresh_all()
    with httpx.Client() as c:
        assert svc.access_token(g["id"], c) == "new-rt"
    assert len(fake.calls) == 1


def test_start_refresh_thread(svc, fake):
    g = add(svc, "google", "me@gmail.com", "rt")
    svc.start_refresh(delay=0).join(5)
    assert svc.secrets.get_json(f"account:{g['id']}")["access_token"] == "new-rt"


def test_refresh_endpoint(tmp_path, fake):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False, secret_store=MemorySecrets(),
                     http=lambda: httpx.Client())
    with TestClient(app) as c:
        svc = app.state.accounts
        svc.db.update_settings({"connectors.google": {"client_id": "gid", "client_secret": "s"}})
        g = add(svc, "google", "me@gmail.com", "rt")
        fake.revoked.add("rt")
        r = c.post("/api/accounts/refresh")
        assert r.status_code == 200 and r.json()["errors"] == 1
        acc = next(a for a in c.get("/api/connectors").json()["accounts"] if a["id"] == g["id"])
        assert acc["status"] == "error" and acc["reconnect"] is True


def test_unconfigured_provider_errors_but_others_refresh(tmp_path, monkeypatch):
    """A Microsoft account with tokens but no client_id (user cleared it, no built-in client) must not
    stop the loop: it gets a reconnect error, Google is still renewed, and the endpoint answers 200."""
    from brain2.accounts import service as S

    monkeypatch.setattr(S, "builtin_client", lambda provider: {})

    def handler(request):
        return httpx.Response(200, json={"access_token": "fresh", "expires_in": 3600})

    app = create_app(load_config(tmp_path / "home"), token=None, watch=False, secret_store=MemorySecrets(),
                     http=lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    with TestClient(app) as c:
        svc = app.state.accounts
        svc.db.update_settings({"connectors.google": {"client_id": "gid"}, "connectors.microsoft": {}})
        m = add(svc, "microsoft", "me@outlook.com", "m-rt")  # created first: used to stop the loop
        time.sleep(0.01)
        g = add(svc, "google", "me@gmail.com", "g-rt")
        out = svc.refresh_all(force=True)
        assert out["refreshed"] == 1 and out["errors"] == 1
        accs = {a["id"]: a for a in svc.list_accounts()}
        assert accs[g["id"]]["status"] == "ok"
        assert accs[m["id"]]["status"] == "error" and accs[m["id"]]["reconnect"] is True
        assert "not configured" in accs[m["id"]]["error"]
        assert svc.secrets.get_json(f"account:{m['id']}")["refresh_token"] == "m-rt"  # tokens kept
        assert svc.secrets.get_json(f"account:{g['id']}")["access_token"] == "fresh"
        r = c.post("/api/accounts/refresh")
        assert r.status_code == 200 and r.json()["errors"] == 1


def test_unexpected_error_is_contained(svc, monkeypatch):
    calls = []

    def boom(provider, config, data, client=None):
        calls.append(provider)
        if provider == "microsoft":
            raise KeyError("client_id")
        return {"access_token": "new", "refresh_token": None, "expires_at": time.time() + 3540}

    monkeypatch.setattr(P, "_token_request", boom)
    m = add(svc, "microsoft", "me@outlook.com", "m-rt")
    time.sleep(0.01)
    g = add(svc, "google", "me@gmail.com", "g-rt")
    out = svc.refresh_all(force=True)
    assert out["refreshed"] == 1 and out["errors"] == 1
    assert svc.get(m["id"])["status"] == "error" and svc.get(m["id"])["reconnect"] is True
    assert svc.get(g["id"])["status"] == "ok"
    assert len(svc.list_accounts()) == 2


@pytest.mark.parametrize("code", [500, 503, 429])
def test_server_error_is_transient(svc, code):
    def handler(request):
        return httpx.Response(code, text="Service Unavailable")

    svc.http = lambda: httpx.Client(transport=httpx.MockTransport(handler))
    g = add(svc, "google", "me@gmail.com", "rt")
    svc.events.clear()
    out = svc.refresh_all()
    assert out["accounts"][0]["state"] == "offline" and out["errors"] == 0 and out["refreshed"] == 0
    assert f"({code})" in out["accounts"][0]["error"]
    assert svc.get(g["id"])["status"] == "ok" and svc.get(g["id"])["reconnect"] is False
    assert svc.events == []
    # access_token() still reports it as a ProviderError (unchanged for calendar sync callers).
    with svc.http() as c, pytest.raises(P.ProviderError):
        svc.access_token(g["id"], c)
