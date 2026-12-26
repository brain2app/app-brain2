"""Settings → Repos: list, sync and remove through the API. Removing only unregisters unless asked to delete files."""

import subprocess

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config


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
    r = subprocess.run(list(args), cwd=cwd, capture_output=True, text=True)
    if r.returncode:
        raise AssertionError(f"{args} failed ({r.returncode}): {r.stderr}")
    return r.stdout


@pytest.fixture
def client(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    with TestClient(app) as c:
        c.repos = app.state.repos
        yield c
        app.state.terminals.close_all()


def local_repo(tmp_path, name="proj"):
    p = tmp_path / name
    sh(tmp_path, "git", "init", "-b", "main", str(p))
    (p / "README.md").write_text("# hi\n")
    sh(p, "git", "add", "-A")
    sh(p, "git", "commit", "-m", "first")
    return p


def test_list_shows_branch_and_ahead_behind(client, tmp_path):
    p = local_repo(tmp_path)
    created = client.post("/api/repos/locate", json={"path": str(p), "name": "Proj"}).json()
    rows = client.get("/api/repos").json()
    assert [r["id"] for r in rows] == [created["id"]]
    row = rows[0]
    assert row["name"] == "Proj" and row["path"] == str(p.resolve())
    assert row["branch"] == "main" and row["ahead"] == 0 and row["behind"] == 0 and row["state"] == "local"


def test_remove_unregisters_and_keeps_the_folder(client, tmp_path):
    p = local_repo(tmp_path)
    created = client.post("/api/repos/locate", json={"path": str(p)}).json()
    res = client.delete(f"/api/repos/{created['id']}")
    assert res.status_code == 200
    assert client.get("/api/repos").json() == []
    assert (p / ".git").is_dir() and (p / "README.md").read_text() == "# hi\n"
    # explicit delete_files=false is the same
    again = client.post("/api/repos/locate", json={"path": str(p)}).json()
    assert client.delete(f"/api/repos/{again['id']}", params={"delete_files": "false"}).status_code == 200
    assert p.is_dir()


def test_remove_deletes_folder_only_when_opted_in(client, tmp_path):
    p = local_repo(tmp_path)
    created = client.post("/api/repos/locate", json={"path": str(p)}).json()
    assert client.delete(f"/api/repos/{created['id']}", params={"delete_files": "true"}).status_code == 200
    assert not p.exists()
    assert client.get("/api/repos").json() == []


def test_sync_reports_result_and_local_only_errors(client, tmp_path):
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    work = tmp_path / "work"
    sh(tmp_path, "git", "clone", str(bare), str(work))
    (work / "a.md").write_text("a\n")
    sh(work, "git", "add", "-A")
    sh(work, "git", "commit", "-m", "a")
    sh(work, "git", "push", "-u", "origin", "main")
    created = client.post("/api/repos/locate", json={"path": str(work)}).json()
    (work / "b.md").write_text("b\n")
    sh(work, "git", "add", "-A")
    sh(work, "git", "commit", "-m", "b")
    assert client.get(f"/api/repos/{created['id']}").json()["ahead"] == 1
    out = client.post(f"/api/repos/{created['id']}/sync").json()
    assert out["ok"] is True and out["warnings"] == [] and out["steps"]
    assert client.get(f"/api/repos/{created['id']}").json()["state"] == "synced"

    local = local_repo(tmp_path, "solo")
    solo = client.post("/api/repos/locate", json={"path": str(local)}).json()
    bad = client.post(f"/api/repos/{solo['id']}/sync")
    assert bad.status_code >= 400 and "no remote" in bad.text


def test_unknown_repo_is_404(client):
    assert client.delete("/api/repos/nope").status_code == 404
    assert client.post("/api/repos/nope/sync").status_code == 404


def test_status_checks_never_take_optional_locks(monkeypatch, tmp_path):
    """BRAIN2's own git checks run with --no-optional-locks, so a `git status` refresh in the background
    can't make the user's commit fail with "index.lock: File exists" (seen in CI as exit 128)."""
    from brain2 import gitcli

    seen = []
    monkeypatch.setattr(gitcli, "run", lambda argv, *a, **k: seen.append(argv) or "")
    gitcli.git(tmp_path, "status", "--porcelain=v2")
    assert seen[0][:2] == ["git", "--no-optional-locks"]


def test_list_is_ordered_by_nickname_and_follows_a_rename(client, tmp_path):
    ids = {}
    for folder, nickname in (("one", "zebra"), ("two", "Mango"), ("three", "apple")):
        path = local_repo(tmp_path, folder)
        ids[nickname] = client.post("/api/repos/locate", json={"path": str(path), "name": nickname}).json()["id"]
    names = lambda: [r["name"] for r in client.get("/api/repos").json()]  # noqa: E731
    assert names() == ["apple", "Mango", "zebra"]
    renamed = client.patch(f"/api/repos/{ids['zebra']}", json={"name": " Banana "}).json()
    assert renamed["name"] == "Banana" and renamed["path"].endswith("one")
    assert names() == ["apple", "Banana", "Mango"]
