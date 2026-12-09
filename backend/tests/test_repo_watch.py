"""Repo changed (trigger.repo): commit watch of a local (registered) repo or a remote URL on the monitor's watch time,
baseline in state.json, one run per new commit, validation of repos/URLs/branches, legacy {repo_id} nodes."""

import json
import subprocess
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import monitor as M
from brain2.workflows import repowatch as R
from brain2.workflows import service as W

T0 = datetime(2026, 3, 2, 9, 0, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def git_identity(tmp_path_factory, monkeypatch):
    cfg = tmp_path_factory.mktemp("gitcfg") / "gitconfig"
    cfg.write_text("[user]\n\tname = Test User\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n"
                   "[init]\n\tdefaultBranch = main\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    import brain2.gitcli as g

    monkeypatch.setattr(g, "_env", None)


def sh(cwd, *args):
    return subprocess.run(list(args), cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def commit(repo, text="x", name="a.txt"):
    (repo / name).write_text(text)
    sh(repo, "git", "add", "-A")
    sh(repo, "git", "commit", "-q", "-m", text)
    return sh(repo, "git", "rev-parse", "HEAD")


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += timedelta(seconds=seconds)


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    # a local working repo with main + feature, and a bare repo used as the remote (file:// URL)
    work = tmp_path / "work"
    work.mkdir()
    sh(work, "git", "init", "-q", "-b", "main")
    commit(work, "one")
    sh(work, "git", "branch", "feature")
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "-q", "--bare", "-b", "main", str(bare))
    sh(work, "git", "remote", "add", "origin", str(bare))
    sh(work, "git", "push", "-q", "origin", "main", "feature")
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.clock = Clock(T0)
        c.wf.clock = c.clock
        c.repo = app.state.repos.register(str(work))
        c.work = work
        c.bare = bare
        c.url = bare.as_uri()
        c.home = tmp_path / "home"
        c.tmp = tmp_path
        yield c


def make(env, data, *, steps=None, enabled=True):
    nodes = [{"id": "r", "type": "trigger.repo", "x": 0, "y": 0, "data": data}]
    edges = []
    for i, st in enumerate(steps or []):
        nodes.append({"id": f"s{i}", "x": 200, "y": 0, **st})
        edges.append({"source": "r", "target": f"s{i}"})
    wf = env.post("/api/workflows", json={"name": "Watch repo", "nodes": nodes, "edges": edges}).json()
    assert "id" in wf, wf
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": enabled})
    return wf


def runs(env, wf):
    env.wf.wait_idle()
    return env.wf.runs(wf["id"])


def tick(env, seconds=0):
    env.clock.advance(seconds)
    env.wf.tick()
    env.wf.wait_idle()


def status(env, wf):
    return env.get(f"/api/workflows/{wf['id']}/repo-watch").json()[0]


def push_commit(env, text, branch="main"):
    """A commit made somewhere else and pushed to the remote."""
    other = env.tmp / f"clone-{text}"
    sh(env.tmp, "git", "clone", "-q", "-b", branch, env.url, str(other))
    sha = commit(other, text)
    sh(other, "git", "push", "-q", "origin", branch)
    return sha


# ---------------------------------------------------------------- pure rules
def test_rules():
    assert R.watch_of({}) == 60 and R.watch_of({"watch_seconds": 2}) == 5 and R.watch_of({"watch_seconds": "90"}) == 90
    assert R.source_of({"repo_id": "x"}) == "local"
    assert R.source_of({"url": "https://h/a/b.git"}) == "remote"
    assert R.target_of({"repo_id": "x"}) == ("local", "x", "")
    assert R.target_of({"source": "remote", "url": "file:///r.git", "branch": "dev"}) == ("remote", "file:///r.git", "dev")
    assert R.target_of({"source": "remote", "repo_id": "x"}) is None
    d = R.normalize({"repo_id": " x "})  # legacy node: kept as it is, read with the defaults
    assert d == {"repo_id": "x"}
    assert R.normalize({"source": "REMOTE", "url": " file:///r.git ", "watch_seconds": "2"}) == {
        "source": "remote", "url": "file:///r.git", "watch_seconds": 5}
    for bad in ({"watch_seconds": "soon"}, {"watch_seconds": 0}, {"source": "remote", "url": "not a url"},
                {"branch": "a..b"}, {"branch": "-x"}, {"url": "--upload-pack=evil"}, {"repo_id": 3}):
        with pytest.raises(R.RepoWatchError):
            R.normalize(bad)
    for ok in ("https://github.com/me/app.git", "git@github.com:me/app.git", "ssh://git@h/x", "file:///tmp/r.git"):
        assert R.is_url(ok)
    assert R.repo_label("https://github.com/me/app.git") == "me/app"
    assert R.repo_label("git@github.com:me/app.git") == "me/app"
    assert R.describe({"repo_id": "x", "branch": "main", "watch_seconds": 120}, "app") == "Checks app · main every 2 min"
    assert R.describe({"repo_id": "x"}, "app") == "Checks app · current branch every 1 min"


def test_registered_in_monitor_with_watch_time(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5})
    entries = env.get("/api/monitor/schedules", params={"workflow_id": wf["id"]}).json()
    assert len(entries) == 1 and entries[0]["kind"] == "repo" and entries[0]["interval_seconds"] == 5
    assert M.SCHEDULE_KINDS["trigger.repo"] == "repo"


def test_bad_data_refused(env):
    r = env.post("/api/workflows", json={"name": "Bad", "nodes": [
        {"id": "r", "type": "trigger.repo", "x": 0, "y": 0, "data": {"source": "remote", "url": "nope"}}]})
    assert r.status_code == 400 and "URL" in r.json()["detail"]


# ---------------------------------------------------------------- validation
def test_validate_local(env):
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "repo_id": env.repo["id"]}).json()
    assert v["ok"] and v["branches"] == ["feature", "main"] and v["default"] == "main" and v["error"] is None
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "repo_id": env.repo["id"], "branch": "nope"}).json()
    assert not v["ok"] and "nope" in v["error"] and v["branches"] == ["feature", "main"]
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "repo_id": "unknown"}).json()
    assert not v["ok"] and "registered" in v["error"]
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "path": str(env.tmp / "missing")}).json()
    assert not v["ok"] and "doesn't exist" in v["error"]
    plain = env.tmp / "plain"
    plain.mkdir()
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "path": str(plain)}).json()
    assert not v["ok"] and "isn't a Git repository" in v["error"]


def test_validate_local_path_registers(env):
    other = env.tmp / "other"
    other.mkdir()
    sh(other, "git", "init", "-q", "-b", "trunk")
    commit(other, "first")
    v = env.post("/api/workflows/validate/repo", json={"source": "local", "path": str(other), "register_repo": True}).json()
    assert v["ok"] and v["branches"] == ["trunk"] and v["repo"]["name"] == "other"
    assert any(r["id"] == v["repo"]["id"] for r in env.get("/api/repos").json())


def test_validate_remote(env):
    v = env.post("/api/workflows/validate/repo", json={"source": "remote", "url": env.url}).json()
    assert v["ok"] and v["branches"] == ["feature", "main"] and v["default"] == "main"
    v = env.post("/api/workflows/validate/repo", json={"source": "remote", "url": (env.tmp / "nowhere.git").as_uri()}).json()
    assert not v["ok"] and v["error"]
    v = env.post("/api/workflows/validate/repo", json={"source": "remote", "url": "not a url"}).json()
    assert not v["ok"] and "URL" in v["error"]
    v = env.post("/api/workflows/validate/repo", json={"source": "remote", "url": env.url, "branch": "gone"}).json()
    assert not v["ok"] and "gone" in v["error"]


# ---------------------------------------------------------------- checks
def test_local_commit_fires_once(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 10}, steps=[
        {"type": "filter", "data": {"contains": ""}}])
    tick(env)
    assert runs(env, wf) == []
    st = status(env, wf)
    first = sh(env.work, "git", "rev-parse", "main")
    assert st["state"] == "baseline" and st["sha"] == first and st["repo"] == "work"
    tick(env, 10)
    tick(env, 10)
    assert runs(env, wf) == []  # no change, no run
    new = commit(env.work, "two")
    tick(env, 5)
    assert runs(env, wf) == []  # watch time not up yet
    tick(env, 5)
    rs = runs(env, wf)
    assert len(rs) == 1
    r = rs[0]
    assert r["origin"] == "automatic" and r["trigger_node"] == "r"
    assert r["trigger_data"] == {"repo": "work", "source": "local", "branch": "main", "old_sha": first,
                                 "new_sha": new, "repo_id": env.repo["id"]}
    assert r["trigger"] == "Repo changed: work · main"
    for _ in range(3):
        tick(env, 10)
    assert len(runs(env, wf)) == 1
    assert status(env, wf)["state"] == "watching"


def test_other_branch_commit_does_not_fire(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "feature", "watch_seconds": 5})
    tick(env)
    commit(env.work, "on main")
    tick(env, 5)
    assert runs(env, wf) == []
    sh(env.work, "git", "checkout", "-q", "feature")
    commit(env.work, "on feature")
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_remote_commit_fires_once(env):
    wf = make(env, {"source": "remote", "url": env.url, "branch": "main", "watch_seconds": 30})
    tick(env)
    assert status(env, wf)["state"] == "baseline"
    tick(env, 30)
    assert runs(env, wf) == []
    new = push_commit(env, "remote-two")
    tick(env, 30)
    rs = runs(env, wf)
    assert len(rs) == 1
    assert rs[0]["trigger_data"]["new_sha"] == new and rs[0]["trigger_data"]["url"] == env.url
    assert rs[0]["trigger_data"]["repo"].endswith("/remote")  # the last two parts of the URL, without .git
    tick(env, 30)
    tick(env, 30)
    assert len(runs(env, wf)) == 1


def test_trigger_values_in_steps(env):
    out = env.tmp / "vault"
    out.mkdir()
    vault = env.post("/api/vaults", json={"name": "Notes", "path": str(out)}).json()
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5}, steps=[
        {"type": "vault.write", "data": {"vault_id": vault["id"], "path": "Log.md", "mode": "overwrite",
                                         "content": "{{trigger.repo}}|{{trigger.branch}}|{{trigger.old_sha}}|{{trigger.new_sha}}"}}])
    tick(env)
    old = sh(env.work, "git", "rev-parse", "main")
    new = commit(env.work, "three")
    tick(env, 5)
    assert runs(env, wf)[0]["status"] == "done"
    assert (out / "Log.md").read_text() == f"work|main|{old}|{new}"


def test_unreachable_remote_warns_and_never_fires(env):
    wf = make(env, {"source": "remote", "url": (env.tmp / "nowhere.git").as_uri(), "branch": "main", "watch_seconds": 5})
    tick(env)
    tick(env, 5)
    assert runs(env, wf) == []
    st = status(env, wf)
    assert st["state"] == "error" and st["warning"]
    day = env.get("/api/workflows/monitor", params={"day": "2026-03-02"}).json()
    lst = [x for x in day["listening"] if x["workflow_id"] == wf["id"]]
    assert lst[0]["kind"] == "repo" and lst[0]["state"] == "error" and lst[0]["watch_seconds"] == 5


def test_missing_branch_warns_then_fires_after_it_moves(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "later", "watch_seconds": 5})
    tick(env)
    st = status(env, wf)
    assert st["state"] == "missing" and "later" in st["warning"]
    sh(env.work, "git", "branch", "later")
    tick(env, 5)  # appears: baseline
    assert runs(env, wf) == []
    sh(env.work, "git", "checkout", "-q", "later")
    commit(env.work, "later work")
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_removed_repo_folder_is_an_error(env, tmp_path):
    wf = make(env, {"source": "local", "repo_id": "not-registered", "watch_seconds": 5})
    tick(env)
    assert status(env, wf)["state"] == "error"
    assert runs(env, wf) == []


def test_baseline_persisted_across_restart(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5})
    tick(env)
    state = json.loads((env.home / "internal-workflows" / "state.json").read_text())
    entry = state["watches"][f"{wf['id']}:r"]
    assert entry["kind"] == "repo" and entry["sha"] == sh(env.work, "git", "rev-parse", "main")
    svc = W.WorkflowService(env.home, lambda e: None, repos=env.wf.repos, clock=Clock(T0 + timedelta(minutes=5)))
    svc.tick()
    svc.wait_idle()
    assert svc.runs(wf["id"]) == []
    commit(env.work, "while closed")
    svc2 = W.WorkflowService(env.home, lambda e: None, repos=env.wf.repos, clock=Clock(T0 + timedelta(minutes=10)))
    svc2.tick()
    svc2.wait_idle()
    assert len(svc2.runs(wf["id"])) == 1


def test_change_during_a_run_waits_for_the_run(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5})
    tick(env)
    commit(env.work, "busy")
    env.wf._live["fake-run"] = wf["id"]
    try:
        env.clock.advance(5)
        env.wf.tick()
        for _ in range(500):
            if not env.wf._repo_checking:
                break
            import time

            time.sleep(0.01)
        assert status(env, wf)["state"] == "busy"
    finally:
        env.wf._live.pop("fake-run")
    assert runs(env, wf) == []
    tick(env, 5)
    assert len(runs(env, wf)) == 1


def test_disable_drops_baseline(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5})
    tick(env)
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": False})
    tick(env, 5)
    assert status(env, wf)["state"] == "off"
    commit(env.work, "while off")
    env.patch(f"/api/workflows/{wf['id']}", json={"enabled": True})
    tick(env, 5)
    assert runs(env, wf) == []  # fresh baseline


def test_branch_change_resets_baseline(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main", "watch_seconds": 5})
    tick(env)
    nodes = wf["nodes"]
    nodes[0]["data"]["branch"] = "feature"
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes})
    assert status(env, wf)["state"] == "pending"  # the last check was of main: it doesn't apply to feature
    tick(env, 5)
    assert runs(env, wf) == []
    assert status(env, wf)["sha"] == sh(env.work, "git", "rev-parse", "feature")


def test_manual_run_uses_current_commit(env):
    wf = make(env, {"source": "local", "repo_id": env.repo["id"], "branch": "main"}, enabled=False)
    env.post(f"/api/workflows/{wf['id']}/run", json={"trigger_id": "r"})
    env.wf.wait_idle()
    r = env.wf.runs(wf["id"])[0]
    assert r["origin"] == "manual" and r["trigger_data"]["new_sha"] == sh(env.work, "git", "rev-parse", "main")


# ---------------------------------------------------------------- legacy
def test_legacy_node_watches_current_branch(env):
    wf = make(env, {"repo_id": env.repo["id"]})  # stored before Wave 4: no source, branch, watch time
    node = env.get(f"/api/workflows/{wf['id']}").json()["nodes"][0]
    assert node["data"] == {"repo_id": env.repo["id"]}  # stored untouched
    st = status(env, wf)
    assert st["source"] == "local" and st["branch"] == "" and st["watch_seconds"] == 60
    tick(env)
    assert runs(env, wf) == []
    new = commit(env.work, "legacy")
    tick(env, 60)
    rs = runs(env, wf)
    assert len(rs) == 1 and rs[0]["trigger_data"]["branch"] == "main" and rs[0]["trigger_data"]["new_sha"] == new


def test_legacy_file_on_disk_still_loads(env):
    """A workflow file written before Wave 4 (trigger.repo with only repo_id) loads and runs."""
    wid = "abcdef123456"
    (env.home / "internal-workflows").mkdir(parents=True, exist_ok=True)
    (env.home / "internal-workflows" / f"{wid}.json").write_text(json.dumps({
        "id": wid, "name": "Old", "enabled": True,
        "nodes": [{"id": "t", "type": "trigger.repo", "x": 0, "y": 0, "data": {"repo_id": env.repo["id"]}}],
        "edges": []}))
    tick(env)
    commit(env.work, "old file")
    tick(env, 60)
    assert len(env.wf.runs(wid)) == 1


def test_head_event_checks_at_once(env):
    wf = make(env, {"repo_id": env.repo["id"], "watch_seconds": 3600})
    tick(env)
    commit(env.work, "fast")
    env.wf.on_event({"type": "repo.changed", "repo_id": env.repo["id"], "branch": "main", "origin": "head"})
    tick(env, 1)  # far before the watch time, but the HEAD event asked for a check now
    assert len(runs(env, wf)) == 1
    # the same event again without a new commit doesn't fire
    env.wf.on_event({"type": "repo.changed", "repo_id": env.repo["id"], "branch": "main", "origin": "head"})
    tick(env, 1)
    assert len(runs(env, wf)) == 1
