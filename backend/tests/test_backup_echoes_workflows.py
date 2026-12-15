"""Sync & Backup: echoes (brain2-echoes/main) and workflows (brain2-workflows/main) between two homes."""

import json
import os
import subprocess

import pytest

from brain2.sync.branchsync import MAIN_README
from brain2.accounts.secrets import MemorySecrets
from brain2.config import load_config
from brain2.db import Database
from brain2.echoes.service import EchoService
from brain2.sync.backup import BackupService
from brain2.sync.echoes_module import EchoesModule
from brain2.sync.modules import ModuleImportError, ModuleSync
from brain2.sync.workflows_module import WorkflowsModule
from brain2.terminals import TerminalManager
from brain2.workflows.service import WorkflowService

ECHOES = "brain2-echoes/main"
WFS = "brain2-workflows/main"
API_KEY = "sk-SUPER-SECRET-ECHO-KEY-123"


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
        self.events: list[dict] = []
        self.secrets = MemorySecrets()
        self.echoes = EchoService(self.config.home, terms, self.secrets, self.events.append)
        self.wfs = WorkflowService(self.config.home, self.events.append)
        self.backup = BackupService(self.config.home, self.db, terms, self.events.append)
        state = self.config.home / "internal-sync"
        self.backup.register(EchoesModule(self.echoes, state / "echoes.items.json"))
        self.backup.register(WorkflowsModule(self.wfs, state / "workflows.items.json"))

    def sync(self, module):
        res = self.backup.sync(module)["results"][module]
        assert res["state"] == "synced", res
        return res


SCHEDULED = {
    "nodes": [{"id": "t1", "type": "trigger.schedule", "x": 80, "y": 160, "data": {"cron": "0 9 * * 1"}},
              {"id": "s1", "type": "filter", "x": 300, "y": 160, "data": {"contains": "x"}}],
    "edges": [{"source": "t1", "target": "s1"}],
}


def test_modules_are_module_syncs(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    assert all(isinstance(m, ModuleSync) for m in h.backup.modules.values())
    st = {m["id"]: m for m in h.backup.status()["modules"]}
    assert st["echoes"]["available"] and st["workflows"]["available"]


def test_echoes_round_trip_without_api_keys(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a = Home(tmp_path, "a", terms)
    api = a.echoes.create({"name": "Writer", "kind": "api", "base_url": "https://api.example.com/v1", "model": "gpt-x",
                           "api_key": API_KEY, "purpose": "Write **notes**.", "personality": "Calm",
                           "guidelines": "- be brief\n", "icon": "edit"})
    local = a.echoes.create({"name": "Local LLM", "kind": "api", "base_url": "http://localhost:11434/v1"})
    coder = a.echoes.create({"name": "Coder", "kind": "terminal", "cli": "claude", "model": "opus", "effort": "high",
                             "purpose": "Fix bugs"})
    assert a.secrets.get(f"echo:{api['id']}:api_key") == API_KEY

    a.backup.attach(url)
    a.sync("echoes")
    assert tree(remote, ECHOES) == sorted(f"{e['id']}.json" for e in (api, local, coder))
    doc = json.loads(show(remote, ECHOES, f"{api['id']}.json"))
    assert doc["format"] == "brain2-echo"
    echo = doc["echo"]
    assert echo["name"] == "Writer" and echo["purpose"] == "Write **notes**." and echo["guidelines"] == "- be brief\n"
    assert echo["uses_api_key"] is True and "has_key" not in echo and "api_key" not in echo
    assert "uses_api_key" not in json.loads(show(remote, ECHOES, f"{coder['id']}.json"))["echo"]
    assert json.loads(show(remote, ECHOES, f"{local['id']}.json"))["echo"]["uses_api_key"] is False
    history = sh(remote, "git", "log", "-p", "--all")
    assert API_KEY not in history and '"api_key"' not in history
    assert heads(remote)["main"] == main_before
    # exporting remembered the key use locally: nothing to import back
    assert a.sync("echoes")["imported"]["changed"] == 0
    assert not a.echoes.get(api["id"])["key_missing"]

    # Second home: folders recreated, the key isn't there, the echo says so.
    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    res = b.sync("echoes")
    assert res["imported"]["missing_keys"] == [api["id"]]
    for e in (api, local, coder):
        d = b.config.home / "internal-echoes" / e["id"]
        assert sorted(p.name for p in d.iterdir()) == ["echo.json", "guidelines.md", "personality.md", "purpose.md"]
    got = {e["id"]: e for e in b.echoes.list()}
    assert got[api["id"]]["purpose"] == "Write **notes**." and got[api["id"]]["icon"] == "edit"
    assert got[api["id"]]["has_key"] is False and got[api["id"]]["key_missing"] is True
    assert got[local["id"]]["key_missing"] is False  # never had a key (e.g. Ollama)
    assert got[coder["id"]]["cli"] == "claude" and got[coder["id"]]["effort"] == "high"
    assert any(ev["type"] == "echoes.changed" for ev in b.events)
    b.echoes.update(api["id"], {"api_key": "sk-b-own-key"})
    assert b.echoes.get(api["id"])["key_missing"] is False

    # Edits travel both ways; B's key never leaves B.
    b.echoes.update(api["id"], {"personality": "Cheerful"})
    b.sync("echoes")
    a.echoes.update(coder["id"], {"guidelines": "Run the tests"})
    a.sync("echoes")
    assert a.echoes.get(api["id"])["personality"] == "Cheerful"
    assert a.secrets.get(f"echo:{api['id']}:api_key") == API_KEY  # A's key untouched
    b.sync("echoes")
    assert b.echoes.get(coder["id"])["guidelines"] == "Run the tests"
    assert "sk-b-own-key" not in sh(remote, "git", "log", "-p", "--all")

    # Unchanged: no new commit.
    before = heads(remote)[ECHOES]
    a.sync("echoes")
    b.sync("echoes")
    assert heads(remote)[ECHOES] == before

    # A deletes an echo: removed from B, which synced it before. An echo B never synced stays.
    a.echoes.delete(local["id"])
    a.sync("echoes")
    assert f"{local['id']}.json" not in tree(remote, ECHOES)
    only_b = b.echoes.create({"name": "B only", "kind": "terminal", "cli": "codex"})
    res = b.sync("echoes")
    assert res["imported"]["removed"] == [local["id"]]
    ids = {e["id"] for e in b.echoes.list()}
    assert local["id"] not in ids and only_b["id"] in ids
    assert f"{only_b['id']}.json" in tree(remote, ECHOES)
    assert not (b.config.home / "internal-echoes" / local["id"]).exists()


def test_echo_import_rejects_bad_files(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    mod = h.backup.modules["echoes"]
    folder = tmp_path / "clone"
    folder.mkdir()
    (folder / "abc123.json").write_text(json.dumps({"format": "brain2-echo", "version": 1,
                                                    "echo": {"id": "abc123", "name": "X", "kind": "robot"}}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    (folder / "abc123.json").write_text(json.dumps({"format": "brain2-echo", "version": 99,
                                                    "echo": {"id": "abc123", "name": "X", "kind": "api"}}))
    with pytest.raises(ModuleImportError, match="newer"):
        mod.import_from(folder)
    assert h.echoes.list() == []


def test_echo_import_never_writes_secret_fields(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    folder = tmp_path / "clone"
    folder.mkdir()
    (folder / "abc123.json").write_text(json.dumps({"format": "brain2-echo", "version": 1, "echo": {
        "id": "abc123", "name": "X", "kind": "api", "base_url": "https://x.test/v1", "model": "m",
        "api_key": "leaked", "has_key": True, "token": "t", "purpose": "p"}}))
    h.backup.modules["echoes"].import_from(folder)
    stored = (h.config.home / "internal-echoes" / "abc123" / "echo.json").read_text()
    assert "leaked" not in stored and "has_key" not in stored and "token" not in stored
    assert h.echoes.get("abc123")["purpose"] == "p"


def test_workflows_round_trip_without_runs_history_or_state(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = heads(remote)["main"]
    a = Home(tmp_path, "a", terms)
    sched = a.wfs.create({"name": "Weekly", **SCHEDULED})
    sched = a.wfs.update(sched["id"], {"enabled": True, "viewport": {"x": 1, "y": 2, "zoom": 0.8}})
    manual = a.wfs.create({"name": "By hand"})
    a.wfs.start(manual["id"], wait=True)
    root = a.config.home / "internal-workflows"
    assert (root / f"{manual['id']}.runs.json").is_file()
    assert any((root / "history").iterdir())
    (root / "state.json").write_text(json.dumps({"fired": {"x": "2026-01-01T00:00"}}))

    a.backup.attach(url)
    a.sync("workflows")
    files = tree(remote, WFS)
    assert files == sorted([f"{sched['id']}.json", f"{manual['id']}.json"])
    assert not any("runs" in f or "history" in f or "state" in f for f in files)
    doc = json.loads(show(remote, WFS, f"{sched['id']}.json"))
    assert doc["format"] == "brain2-workflow"
    wf = doc["workflow"]
    assert wf["name"] == "Weekly" and wf["enabled"] is True and wf["viewport"]["zoom"] == 0.8
    assert [n["id"] for n in wf["nodes"]] == ["t1", "s1"] and wf["nodes"][0]["data"]["cron"] == "0 9 * * 1"
    assert "last_run" not in wf and "schedule_count" not in wf
    assert heads(remote)["main"] == main_before
    assert a.sync("workflows")["imported"]["changed"] == 0

    # Second home: same workflows, the monitor's registry rebuilt, no runs.
    b = Home(tmp_path, "b", terms)
    b.backup.attach(url)
    res = b.sync("workflows")
    assert sorted(res["imported"]["keys"]) == sorted([sched["id"], manual["id"]])
    got = {w["id"]: w for w in b.wfs.list()}
    assert got[sched["id"]]["nodes"] == a.wfs.get(sched["id"])["nodes"]
    assert got[sched["id"]]["edges"] == a.wfs.get(sched["id"])["edges"]
    assert got[sched["id"]]["schedule_count"] == 1
    assert [e["node_id"] for e in b.wfs.monitor_schedules(sched["id"])] == ["t1"]
    assert got[manual["id"]]["last_run"] is None
    broot = b.config.home / "internal-workflows"
    assert not (broot / "state.json").exists() or "2026-01-01T00:00" not in (broot / "state.json").read_text()
    assert not list(broot.glob("*.runs.json"))
    assert any(ev["type"] == "workflows.changed" for ev in b.events)

    # Edits both ways, merged key by key.
    b.wfs.update(sched["id"], {"name": "Weekly report"})
    b.sync("workflows")
    a.wfs.update(manual["id"], {"enabled": True})
    a.sync("workflows")
    assert a.wfs.get(sched["id"])["name"] == "Weekly report"
    b.sync("workflows")
    assert b.wfs.get(manual["id"])["enabled"] is True

    before = heads(remote)[WFS]
    a.sync("workflows")
    b.sync("workflows")
    assert heads(remote)[WFS] == before

    # Deleted on A: deleted on B (with its schedules); runs are still never pushed.
    a.wfs.delete(sched["id"])
    a.sync("workflows")
    b.sync("workflows")
    assert sched["id"] not in {w["id"] for w in b.wfs.list()}
    assert b.wfs.monitor_schedules(sched["id"]) == []
    assert "runs" not in sh(remote, "git", "log", "--all", "--name-only", "--format=")


def test_workflow_import_rejects_bad_files(tmp_path, terms):
    h = Home(tmp_path, "h", terms)
    mod = h.backup.modules["workflows"]
    folder = tmp_path / "clone"
    folder.mkdir()
    (folder / "abcdef123456.json").write_text(json.dumps({"name": "raw workflow, not the sync format"}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    (folder / "abcdef123456.json").write_text(json.dumps({"format": "brain2-workflow", "version": 1,
                                                          "workflow": {"id": "abcdef123456", "name": "X", "nodes": "?"}}))
    with pytest.raises(ModuleImportError):
        mod.import_from(folder)
    assert h.wfs.list() == []


def test_workflow_merge_keeps_both_sides_changes():
    mod = WorkflowsModule.__new__(WorkflowsModule)
    base = {"format": "brain2-workflow", "version": 1,
            "workflow": {"id": "a1b2c3", "name": "W", "enabled": False, "nodes": [{"id": "t1"}], "viewport": {"x": 0}}}
    ours = json.loads(json.dumps(base))
    ours["workflow"]["name"] = "Renamed"
    theirs = json.loads(json.dumps(base))
    theirs["workflow"]["enabled"] = True
    out = json.loads(mod.merge("a1b2c3.json", *(json.dumps(d).encode() for d in (base, ours, theirs))))
    assert out["workflow"]["name"] == "Renamed" and out["workflow"]["enabled"] is True
    # both redrew the graph: left to the user
    ours["workflow"]["nodes"] = [{"id": "t1"}, {"id": "x"}]
    theirs["workflow"]["nodes"] = [{"id": "t1"}, {"id": "y"}]
    assert mod.merge("a1b2c3.json", *(json.dumps(d).encode() for d in (base, ours, theirs))) is None
