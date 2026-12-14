"""Sync & Backup: modules on brain2-<module>/main of one repository (configs module end to end)."""

import json
import os
import subprocess

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.db import Database
from brain2.sync import SyncError
from brain2.sync.backup import BackupService
from brain2.sync.branchsync import MAIN_README
from brain2.sync.configs_module import ConfigsModule
from brain2.sync.modules import ModuleImportError, ModuleSync
from brain2.sync.branchsync import MAIN_README
from brain2.terminals import TerminalManager
from brain2.vaults.gitsync import VaultGitSync
from brain2.vaults.service import VaultService

CONFIGS = "brain2-configs/main"


@pytest.fixture(autouse=True)
def git_identity(tmp_path_factory, monkeypatch):
    cfg = tmp_path_factory.mktemp("gitcfg") / "gitconfig"
    cfg.write_text("[user]\n\tname = Test User\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n"
                   "[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    import brain2.gitcli as g

    monkeypatch.setattr(g, "_env", None)


def sh(cwd, *args):
    return subprocess.run(list(args), cwd=cwd, check=True, capture_output=True, text=True).stdout


def heads(bare) -> dict[str, str]:
    out = sh(bare, "git", "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
    return dict(line.split() for line in out.splitlines())


def show(bare, ref, path):
    return sh(bare, "git", "show", f"{ref}:{path}")


def tree(bare, ref):
    return sorted(sh(bare, "git", "ls-tree", "-r", "--name-only", ref).split())


@pytest.fixture
def terms():
    m = TerminalManager(shell=[os.environ.get("B2_TEST_SH", "/bin/sh")])
    yield m
    m.close_all()


@pytest.fixture
def remote(tmp_path):
    """A bare remote with one commit on main (a repository somebody already uses)."""
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    seed = tmp_path / "seed"
    sh(tmp_path, "git", "clone", str(bare), str(seed))
    (seed / "README.md").write_text(MAIN_README)  # main is already a BRAIN2 backup README
    sh(seed, "git", "add", "-A")
    sh(seed, "git", "commit", "-m", "seed")
    sh(seed, "git", "push", "origin", "main")
    return bare


class Home:
    def __init__(self, tmp_path, name, terms):
        self.config = load_config(tmp_path / name)
        self.db = Database(self.config.db_path, self.config.settings_path)
        self.vaults = VaultService(self.db, self.config)
        self.events: list[dict] = []
        self.backup = BackupService(self.config.home, self.db, terms, self.events.append, vaults=self.vaults)
        self.backup.register(ConfigsModule(self.db, self.events.append))


def test_configs_module_is_a_module_sync(tmp_path):
    h = Database(tmp_path / "x.db", tmp_path / "settings.json")
    assert isinstance(ConfigsModule(h), ModuleSync)


def test_export_is_stable_and_scrubbed(tmp_path):
    db = Database(tmp_path / "x.db", tmp_path / "cfg" / "settings.json")
    db.update_settings({"theme": "dark", "openaiApiKey": "sk-abcdefghijklmnopqrstuvwxyz", "b": {"token": "t", "x": 1}})
    mod = ConfigsModule(db)
    folder = tmp_path / "clone"
    folder.mkdir()
    mod.export_to(folder)
    doc = json.loads((folder / "config.json").read_text())
    assert doc["format"] == "brain2-config" and doc["settings"] == {"theme": "dark", "b": {"x": 1}}
    first = (folder / "config.json").read_text()
    mod.export_to(folder)  # nothing changed: the file (exported_at included) is untouched
    assert (folder / "config.json").read_text() == first
    (folder / "config.json").write_text("{ not json")
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)


def test_two_homes_sync_configs_through_a_bare_remote(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a = Home(tmp_path, "a", terms)
    a.db.update_settings({
        "theme": "dark",
        "clocks": [{"id": "tokyo", "tz": "Asia/Tokyo"}],
        "openaiApiKey": "sk-supersecretvalue1234567890",
        "connectors.google": {"client_id": "abc.apps", "client_secret": "shh-very-secret"},
        "githubToken": "ghp_abcdefghijklmnopqrstuvwxyz0123",
        "gone": 1,
    })
    r = a.backup.attach(url)
    assert r["ok"] and r["repo"] == url and r["existing"] == []
    assert a.db.get_settings()["backup.repo"] == url

    res = a.backup.sync()
    assert res["results"]["configs"]["state"] == "synced"
    assert CONFIGS in heads(remote)
    assert tree(remote, CONFIGS) == ["config.json"]
    pushed = json.loads(show(remote, CONFIGS, "config.json"))["settings"]
    assert pushed["theme"] == "dark" and pushed["connectors.google"] == {"client_id": "abc.apps"}
    # No secret anywhere in the pushed history.
    history = sh(remote, "git", "log", "-p", "--all")
    for secret in ("sk-supersecretvalue", "shh-very-secret", "ghp_abcdef", "openaiApiKey", "githubToken"):
        assert secret not in history
    st = {m["id"]: m for m in a.backup.status()["modules"]}
    assert st["configs"]["state"] == "synced" and st["configs"]["last_sync"] and st["configs"]["available"]
    assert st["echoes"]["available"] is False and st["echoes"]["state"] == "never"

    # Second machine: its own settings, then the first sync pulls the config.
    b = Home(tmp_path, "b", terms)
    b.db.update_settings({"fontSize": 14, "theme": "light"})
    assert b.backup.attach(url)["existing"] == ["configs"]
    res = b.backup.sync("configs")
    assert res["results"]["configs"]["state"] == "synced"
    got = b.db.get_settings()
    assert got["theme"] == "dark"  # the repository wins on the first sync
    assert got["clocks"] == [{"id": "tokyo", "tz": "Asia/Tokyo"}] and got["fontSize"] == 14
    assert "openaiApiKey" not in got
    assert any(e["type"] == "settings.changed" for e in b.events)
    assert any(e["type"] == "clocks.changed" for e in b.events)
    assert json.loads(show(remote, CONFIGS, "config.json"))["settings"]["fontSize"] == 14

    # A picks up B's setting; A's removal and B's change travel both ways.
    a.db.update_settings({"gone": None})
    a.backup.sync()
    got = a.db.get_settings()
    assert got["fontSize"] == 14 and got["openaiApiKey"].startswith("sk-")  # local secrets are kept
    b.db.update_settings({"fontSize": 16})
    b.backup.sync()
    assert "gone" not in b.db.get_settings()
    a.backup.sync()
    assert a.db.get_settings()["fontSize"] == 16 and "gone" not in a.db.get_settings()

    # An unchanged module doesn't commit again; main is never touched.
    before = heads(remote)[CONFIGS]
    a.backup.sync()
    assert heads(remote)[CONFIGS] == before
    assert heads(remote)["main"] == main_before


def test_vaults_and_modules_share_one_repo(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    h = Home(tmp_path, "home", terms)
    git = VaultGitSync(h.vaults, terms)
    va = h.vaults.create_vault("Alpha", str(tmp_path / "alpha"))
    vb = h.vaults.create_vault("Beta", str(tmp_path / "beta"))
    (tmp_path / "alpha" / "a.md").write_text("# A\n")
    (tmp_path / "beta" / "b.md").write_text("# B\n")
    git.attach(va["id"], url)
    git.attach(vb["id"], url)
    h.db.update_settings({"theme": "dark"})
    h.backup.attach(url)
    assert [v["name"] for v in h.backup.status()["shared_with"]] == ["Alpha", "Beta"]

    assert git.sync(va["id"])["state"] == "synced"
    assert h.backup.sync()["results"]["configs"]["state"] == "synced"
    assert git.sync(vb["id"])["state"] == "synced"
    # Sync everything a second time, in another order.
    h.db.update_settings({"theme": "light"})
    (tmp_path / "alpha" / "a2.md").write_text("more\n")
    assert h.backup.sync()["results"]["configs"]["state"] == "synced"
    assert git.sync(va["id"])["state"] == "synced"
    assert git.sync(vb["id"])["state"] == "synced"

    hs = heads(remote)
    assert hs["main"] == main_before
    assert set(hs) == {"main", CONFIGS, "brain2-vaults/alpha/main", "brain2-vaults/beta/main"}
    assert tree(remote, CONFIGS) == ["config.json"]
    assert json.loads(show(remote, CONFIGS, "config.json"))["settings"]["theme"] == "light"
    assert "a.md" in tree(remote, "brain2-vaults/alpha/main") and "a2.md" in tree(remote, "brain2-vaults/alpha/main")
    assert "config.json" not in tree(remote, "brain2-vaults/alpha/main")
    assert "b.md" in tree(remote, "brain2-vaults/beta/main") and "a.md" not in tree(remote, "brain2-vaults/beta/main")
    # The module clone lives under internal-sync/, outside every vault.
    assert (h.config.home / "internal-sync" / "brain2-configs-main" / "config.json").exists()


def test_conflicts_resolve_and_abort(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, b = Home(tmp_path, "a", terms), Home(tmp_path, "b", terms)
    a.db.update_settings({"theme": "dark"})
    a.backup.attach(url)
    a.backup.sync()
    b.backup.attach(url)
    b.backup.sync()
    a.db.update_settings({"theme": "solarized"})
    a.backup.sync()
    b.db.update_settings({"theme": "nord"})
    r = b.backup.sync()["results"]["configs"]
    assert r["state"] == "conflicts" and [c["path"] for c in r["conflicts"]] == ["config.json"]
    st = {m["id"]: m for m in b.backup.status()["modules"]}["configs"]
    assert st["state"] == "conflicts" and st["conflicts"][0]["path"] == "config.json"
    # Syncing again while conflicts wait just reports them.
    assert b.backup.sync()["results"]["configs"]["state"] == "conflicts"
    with pytest.raises(SyncError):
        b.backup.resolve("configs", {"config.json": "both"})  # would not be valid JSON

    # Cancel: back to "branch + my edits", the local setting untouched.
    b.backup.abort("configs")
    assert b.db.get_settings()["theme"] == "nord"
    assert {m["id"]: m for m in b.backup.status()["modules"]}["configs"]["state"] == "aborted"

    r = b.backup.sync()["results"]["configs"]
    assert r["state"] == "conflicts"
    r = b.backup.resolve("configs", {"config.json": "theirs"})
    assert r["state"] == "synced"
    assert b.db.get_settings()["theme"] == "solarized"
    assert json.loads(show(remote, CONFIGS, "config.json"))["settings"]["theme"] == "solarized"


def test_errors_and_toggles(terms, tmp_path):
    h = Home(tmp_path, "h", terms)
    with pytest.raises(SyncError):
        h.backup.sync()  # no repository yet
    with pytest.raises(SyncError):
        h.backup.attach("not a url")
    assert "backup.repo" not in h.db.get_settings()
    # An unreachable repository: the error is recorded and visible per module.
    h.db.update_settings({"backup.repo": f"file://{tmp_path}/missing.git"})
    r = h.backup.sync()["results"]["configs"]
    assert r["state"] == "error" and r["error"]
    st = {m["id"]: m for m in h.backup.status()["modules"]}["configs"]
    assert st["state"] == "error" and st["error"] and st["last_attempt"]
    with pytest.raises(SyncError):
        h.backup.sync("echoes")  # not available yet
    with pytest.raises(SyncError):
        h.backup.sync("nope")
    h.db.update_settings({"backup.modules": {"configs": False}})
    assert h.backup.sync()["results"] == {}
    assert {m["id"]: m for m in h.backup.status()["modules"]}["configs"]["enabled"] is False
    assert h.backup.attach(None)["detached"] is True
    assert "backup.repo" not in h.db.get_settings()
    # Changing (or removing) the repository forgets the failure against the old one.
    st = {m["id"]: m for m in h.backup.status()["modules"]}["configs"]
    assert st["state"] == "idle" and st["error"] is None and st["last_attempt"]


def test_api(terms, remote, tmp_path, monkeypatch):
    monkeypatch.setenv("SHELL", os.environ.get("B2_TEST_SH", "/bin/sh"))
    app = create_app(load_config(tmp_path / "apihome"), token="t", watch=False)
    with TestClient(app) as c:
        c.headers["Authorization"] = "Bearer t"
        st = c.get("/api/backup/status").json()
        assert st["repo"] is None and [m["id"] for m in st["modules"]] == [
            "configs", "calendars", "boards", "echoes", "workflows", "monitor"]
        assert c.post("/api/backup/sync", json={}).status_code == 400
        assert c.put("/api/backup/repo", json={"url": "nope"}).status_code == 400
        r = c.put("/api/backup/repo", json={"url": f"file://{remote}"})
        assert r.status_code == 200 and r.json()["repo"] == f"file://{remote}"
        c.put("/api/settings", json={"theme": "dark"})
        r = c.post("/api/backup/sync", json={"module": "configs"})
        assert r.status_code == 200 and r.json()["results"]["configs"]["state"] == "synced"
        assert CONFIGS in heads(remote)
        r = c.post("/api/backup/sync", json={"module": "echoes"})
        assert r.status_code == 200 and r.json()["results"]["echoes"]["state"] == "synced"
        assert c.post("/api/backup/sync", json={"module": "nope"}).status_code == 400
        assert c.post("/api/backup/configs/resolve", json={"choices": {}}).status_code == 400
        assert c.post("/api/backup/configs/abort").status_code == 200
        m = {x["id"]: x for x in c.get("/api/backup/status").json()["modules"]}
        assert m["configs"]["workdir"].endswith("brain2-configs-main")


def test_merge_json_key_by_key():
    from brain2.sync.modules import MergeConflict, merge_json

    base = {"a": 1, "b": {"x": 1, "y": 1}, "gone": True}
    ours = {"a": 2, "b": {"x": 2, "y": 1}}
    theirs = {"a": 1, "b": {"x": 1, "y": 3}, "gone": True, "new": "n"}
    assert merge_json(base, ours, theirs) == {"a": 2, "b": {"x": 2, "y": 3}, "new": "n"}
    with pytest.raises(MergeConflict) as e:
        merge_json({"b": {"x": 1}}, {"b": {"x": 2}}, {"b": {"x": 3}})
    assert e.value.path == ["b", "x"]
    assert merge_json(None, {"a": 1}, {"b": 2}) == {"a": 1, "b": 2}  # both added the file
    assert merge_json({"a": 1, "k": 0}, {"a": 2, "k": 1}, {"a": 3, "n": 4}, prefer="ours") == {"a": 2, "k": 1, "n": 4}
    assert merge_json({"a": 1, "k": 0}, {"a": 2, "k": 1}, {"a": 3, "n": 4}, prefer="theirs") == {"a": 3, "n": 4}


def _conflict(a, b):
    """A and B both changed editor.fontSize; B synced first, A's sync stops on config.json."""
    r = a.backup.sync()["results"]["configs"]
    assert r["state"] == "conflicts" and [c["path"] for c in r["conflicts"]] == ["config.json"]


def test_keep_theirs_only_decides_the_conflicting_settings(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, b = Home(tmp_path, "a", terms), Home(tmp_path, "b", terms)
    a.db.update_settings({"editor.fontSize": 14, "skin": "classic"})
    a.backup.attach(url)
    a.backup.sync()
    b.backup.attach(url)
    b.backup.sync()
    # A changes unrelated settings and adds a custom theme; both change the font size.
    a.db.update_settings({"skin": "minimal", "colorScheme": "light", "customThemes": [{"id": "mine", "bg": "#fff"}],
                          "backup.modules": {"configs": True, "echoes": False}})
    b.db.update_settings({"editor.fontSize": 23, "newKeyB": "keepme"})
    b.backup.sync()
    a.db.update_settings({"editor.fontSize": 11})
    _conflict(a, b)
    r = a.backup.resolve("configs", {"config.json": "theirs"})
    assert r["state"] == "synced"
    got = a.db.get_settings()
    assert got["editor.fontSize"] == 23  # the conflicting setting: theirs
    assert got["skin"] == "minimal" and got["colorScheme"] == "light"  # A's other changes survive
    assert got["customThemes"] == [{"id": "mine", "bg": "#fff"}]
    assert got["newKeyB"] == "keepme"
    assert got["backup.modules"] == {"configs": True, "echoes": False}  # machine-specific, untouched
    pushed = json.loads(show(remote, CONFIGS, "config.json"))["settings"]
    assert pushed["skin"] == "minimal" and pushed["customThemes"] and pushed["editor.fontSize"] == 23
    # B gets A's changes and keeps its own.
    b.backup.sync()
    got = b.db.get_settings()
    assert got["skin"] == "minimal" and got["newKeyB"] == "keepme" and got["editor.fontSize"] == 23


def test_keep_mine_does_not_remove_the_other_machines_settings(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, b = Home(tmp_path, "a", terms), Home(tmp_path, "b", terms)
    a.db.update_settings({"theme": "dark", "editor.fontSize": 17})
    a.backup.attach(url)
    a.backup.sync()
    b.backup.attach(url)
    b.backup.sync()
    b.db.update_settings({"theme": "nord", "editor.fontSize": 20, "newKeyB": "keepme"})
    b.backup.sync()
    a.db.update_settings({"theme": "solarized"})
    _conflict(a, b)
    r = a.backup.resolve("configs", {"config.json": "mine"})
    assert r["state"] == "synced"
    got = a.db.get_settings()
    assert got["theme"] == "solarized" and got["editor.fontSize"] == 20 and got["newKeyB"] == "keepme"
    r = b.backup.sync()["results"]["configs"]
    assert r["state"] == "synced" and r["imported"].get("removed", []) == []
    got = b.db.get_settings()
    assert got["theme"] == "solarized" and got["editor.fontSize"] == 20 and got["newKeyB"] == "keepme"


def test_whole_file_resolution_never_removes_settings(tmp_path):
    """When config.json can't be merged key by key the next import doesn't read missing keys as removed."""
    db = Database(tmp_path / "x.db", tmp_path / "cfg" / "settings.json")
    db.update_settings({"theme": "dark", "local": 1})
    mod = ConfigsModule(db)
    folder = tmp_path / "clone"
    folder.mkdir()
    mod.export_to(folder)
    assert mod.resolve_file("config.json", "theirs", None, b"{ broken", b"{}") is None
    (folder / "config.json").write_text(json.dumps({"format": "brain2-config", "version": 1, "settings": {"theme": "x"}}))
    r = mod.import_from(folder)
    assert r["removed"] == [] and db.get_settings()["local"] == 1 and db.get_settings()["theme"] == "x"


def test_backup_settings_stay_on_their_machine(terms, remote, tmp_path):
    url = f"file://{remote}"
    other = tmp_path / "remote-B-only.git"
    other.symlink_to(remote)  # the same repository under another URL (SSH vs HTTPS, another path...)
    a, b = Home(tmp_path, "a", terms), Home(tmp_path, "b", terms)
    a.db.update_settings({"theme": "dark"})
    a.backup.attach(url)
    a.backup.sync()
    b.backup.attach(f"file://{other}")
    b.backup.sync()
    assert "backup.repo" not in json.loads(show(remote, CONFIGS, "config.json"))["settings"]
    a.db.update_settings({"backup.modules": {"configs": False}})
    b.db.update_settings({"theme": "nord"})
    a.backup.sync("configs")  # explicitly: A turned the module off for "Sync all"
    b.backup.sync()
    r = a.backup.sync("configs")["results"]["configs"]
    assert r["state"] == "synced" and "backup.repo" not in (r["imported"].get("keys") or [])
    assert a.db.get_settings()["backup.repo"] == url and a.db.get_settings()["theme"] == "nord"
    assert sh(a.config.home / "internal-sync" / "brain2-configs-main", "git", "remote", "get-url", "origin").strip() == url
    # A's "configs off" never reached B.
    assert b.db.get_settings().get("backup.modules") is None
    assert b.backup.enabled("configs")
    for ref in (CONFIGS,):
        assert "backup." not in show(remote, ref, "config.json")
    # A file written by an older BRAIN2 that still carries backup.* is ignored on import.
    folder = tmp_path / "old"
    folder.mkdir()
    (folder / "config.json").write_text(json.dumps({"format": "brain2-config", "version": 1, "settings": {
        "backup.repo": "file:///elsewhere.git", "backup.modules": {"configs": False}, "theme": "nord"}}))
    r = ConfigsModule(a.db).import_from(folder)
    assert r["changed"] == 0 and a.db.get_settings()["backup.repo"] == url


def test_nested_secret_fields_are_kept_locally(terms, remote, tmp_path):
    url = f"file://{remote}"
    a, b = Home(tmp_path, "a", terms), Home(tmp_path, "b", terms)
    a.db.update_settings({"nested": {"a": 1, "password": "hunter2"}})
    a.backup.attach(url)
    r = a.backup.sync()["results"]["configs"]
    assert r["imported"]["changed"] == 0
    assert a.db.get_settings()["nested"] == {"a": 1, "password": "hunter2"}
    assert "hunter2" not in sh(remote, "git", "log", "-p", "--all")
    b.backup.attach(url)
    b.backup.sync()
    assert b.db.get_settings()["nested"] == {"a": 1}
    b.db.update_settings({"nested": {"a": 2}})
    b.backup.sync()
    r = a.backup.sync()["results"]["configs"]
    assert r["imported"]["updated"] == ["nested"]
    assert a.db.get_settings()["nested"] == {"a": 2, "password": "hunter2"}
    assert a.backup.sync()["results"]["configs"]["imported"]["changed"] == 0
