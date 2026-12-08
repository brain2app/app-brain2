"""System config export / import: one JSON with every user setting and no secret."""

import json

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.configsync import ConfigImportError, export_config, import_config, scrub

SECRET = "s3cr3t-client-value-123"


def make_env(root, token=None):
    config = load_config(root)
    app = create_app(config, token=token, watch=False)
    events: list[dict] = []
    app.state.bus.subscribe(events.append)
    return config, app, events


@pytest.fixture
def env(tmp_path):
    config, app, events = make_env(tmp_path / "home")
    with TestClient(app) as c:
        c.config, c.app, c.events = config, app, events
        yield c


def seed(c):
    c.put("/api/settings", json={
        "skin": "minimal", "fontSize": 18, "colorScheme": "dark",
        "customThemes": [{"id": "t1", "name": "Mine", "base": "minimal", "light": {"accent": "#112233"}, "dark": {}}],
        "backgroundWorkflows": ["wf-1"],
        # suspicious keys someone (or an old build) put in settings.json
        "githubToken": "abc", "notion.api_key": "nk", "smtpPassword": "pw",
        "integrations": {"slack": {"webhook": "https://x", "clientSecret": "cs", "name": "team"}},
        "pastedToken": "ghp_" + "a" * 36,
    })
    assert c.post("/api/clocks", json={"name": "Tokyo", "tz": "Asia/Tokyo"}).status_code == 201
    accounts = c.app.state.accounts
    accounts.configure("google", {"client_id": "gid.apps", "client_secret": SECRET})
    accounts.configure("microsoft", {"client_id": "msid", "tenant": "contoso"})
    accounts.secrets.set("account:x:token", json.dumps({"access_token": "tok-zzz", "refresh_token": "ref-zzz"}))
    assert c.put("/api/git/signing/passphrase", json={"passphrase": "pass-yyy"}).status_code in (200, 400)


def test_export_contains_settings_and_no_secrets(env):
    seed(env)
    doc = env.get("/api/config/export").json()
    assert doc["format"] == "brain2-config" and doc["version"] == 1 and doc["exported_at"]
    s = doc["settings"]
    assert s["skin"] == "minimal" and s["fontSize"] == 18 and s["backgroundWorkflows"] == ["wf-1"]
    assert s["customThemes"][0]["light"] == {"accent": "#112233"}
    assert [c["tz"] for c in s["clocks"]] == ["Asia/Tokyo"]
    assert s["connectors.google"] == {"client_id": "gid.apps"}
    assert s["connectors.microsoft"] == {"client_id": "msid", "tenant": "contoso"}
    assert s["integrations"] == {"slack": {"webhook": "https://x", "name": "team"}}
    for k in ("githubToken", "notion.api_key", "smtpPassword", "pastedToken"):
        assert k not in s
    text = json.dumps(doc)
    for secret in (SECRET, "tok-zzz", "ref-zzz", "pass-yyy", "ghp_", '"abc"', '"cs"', '"pw"', '"nk"'):
        assert secret not in text


def test_scrub_nested_and_lists():
    data = {"a": [{"token": 1, "x": 2}, "sk-" + "b" * 20, "ok"], "API_KEY": "k", "b": {"Password": "p", "c": 3}}
    assert scrub(data) == {"a": [{"x": 2}, "ok"], "b": {"c": 3}}


def test_import_restores_settings_on_fresh_home(env, tmp_path):
    seed(env)
    doc = env.get("/api/config/export").json()

    config, app, events = make_env(tmp_path / "fresh")
    with TestClient(app) as fresh:
        preview = fresh.post("/api/config/import?dry_run=true", json=doc).json()
        assert preview["dry_run"] is True and "skin" in preview["added"] and preview["backup"] is None
        assert fresh.get("/api/settings").json() == {}
        assert not list(config.config_dir.glob("settings.backup-*.json"))

        r = fresh.post("/api/config/import", json=doc)
        assert r.status_code == 200, r.text
        body = r.json()
        backups = list(config.config_dir.glob("settings.backup-*.json"))
        assert len(backups) == 1 and body["backup"] == str(backups[0])
        assert json.loads(backups[0].read_text()) == {}
        got = fresh.get("/api/settings").json()
        assert got == doc["settings"]
        assert [c["tz"] for c in fresh.get("/api/clocks").json() if not c["builtin"]] == ["Asia/Tokyo"]
        assert {"type": "settings.changed"} in events and {"type": "clocks.changed"} in events
        assert {"type": "accounts.changed"} in events
        providers = {p["id"]: p for p in fresh.get("/api/connectors").json()["providers"]}
        assert providers["microsoft"]["config"] == {"client_id": "msid", "tenant": "contoso"}
        assert "client_secret" not in providers["google"]["config"]  # secrets never travel


def test_merge_keeps_other_keys_and_replace_removes_them(env):
    env.put("/api/settings", json={"skin": "minimal", "fontSize": 14, "vimMode": True, "githubToken": "keep-me"})
    doc = {"format": "brain2-config", "version": 1, "settings": {"skin": "obsidian", "fontSize": 14, "spellcheck": False}}

    r = env.post("/api/config/import?mode=merge", json=doc).json()
    assert r["added"] == ["spellcheck"] and r["changed"] == ["skin"] and r["unchanged"] == ["fontSize"] and r["removed"] == []
    s = env.get("/api/settings").json()
    assert s == {"skin": "obsidian", "fontSize": 14, "vimMode": True, "spellcheck": False, "githubToken": "keep-me"}

    env.put("/api/settings", json={"vimMode": True})
    r = env.post("/api/config/import?mode=replace", json=doc).json()
    assert r["removed"] == ["vimMode"]
    # local secret-looking keys are never in an export, so replace keeps them
    assert env.get("/api/settings").json() == {"skin": "obsidian", "fontSize": 14, "spellcheck": False, "githubToken": "keep-me"}
    assert len(list(env.config.config_dir.glob("settings.backup-*.json"))) == 2


def test_import_never_accepts_secrets(env):
    doc = {"format": "brain2-config", "version": 1, "settings": {"skin": "minimal", "apiKey": "x", "n": None,
                                                                   "connectors.google": {"client_id": "a", "client_secret": "b"}}}
    env.post("/api/config/import", json=doc)
    assert env.get("/api/settings").json() == {"skin": "minimal", "connectors.google": {"client_id": "a"}}


@pytest.mark.parametrize("body", [
    b"not json{",
    b"[1, 2]",
    json.dumps({"format": "other", "version": 1, "settings": {}}).encode(),
    json.dumps({"format": "brain2-config", "version": 99, "settings": {}}).encode(),
    json.dumps({"format": "brain2-config", "version": "1", "settings": {}}).encode(),
    json.dumps({"format": "brain2-config", "version": 1, "settings": []}).encode(),
    json.dumps({"format": "brain2-config", "version": 1}).encode(),
    b"",
])
def test_bad_file_rejected_without_changes(env, body):
    env.put("/api/settings", json={"skin": "minimal"})
    before = env.config.settings_path.read_text()
    r = env.post("/api/config/import", content=body, headers={"Content-Type": "application/json"})
    assert r.status_code == 400 and r.json()["detail"]
    assert env.config.settings_path.read_text() == before
    assert not list(env.config.config_dir.glob("settings.backup-*.json"))


def test_unknown_mode_rejected(env):
    doc = {"format": "brain2-config", "version": 1, "settings": {"skin": "x"}}
    assert env.post("/api/config/import?mode=wipe", json=doc).status_code == 400
    assert env.get("/api/settings").json() == {}


def test_raw_file_upload_and_auth(tmp_path):
    config, app, _ = make_env(tmp_path / "h", token="t0k")
    with TestClient(app) as c:
        assert c.get("/api/config/export").status_code == 401
        assert c.post("/api/config/import", content=b"{}").status_code == 401
        doc = json.dumps({"format": "brain2-config", "version": 1, "settings": {"fontSize": 20}}).encode()
        r = c.post("/api/config/import", content=doc, headers={"Authorization": "Bearer t0k", "Content-Type": "application/octet-stream"})
        assert r.status_code == 200
        assert c.get("/api/settings", headers={"Authorization": "Bearer t0k"}).json() == {"fontSize": 20}


def test_service_functions_and_backup_names(tmp_path):
    config, app, _ = make_env(tmp_path / "s")
    db = app.state.db
    doc = export_config(db)
    assert doc["settings"] == {}
    with pytest.raises(ConfigImportError):
        import_config(db, doc, mode="nope")
    import_config(db, {**doc, "settings": {"a": 1}})
    import_config(db, {**doc, "settings": {"a": 2}})
    names = sorted(p.name for p in config.config_dir.glob("settings.backup-*.json"))
    assert len(names) == 2 and len(set(names)) == 2
    assert db.get_settings() == {"a": 2}
