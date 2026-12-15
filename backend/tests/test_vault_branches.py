"""Vault sync on brain2-vaults/<vault>/main: migration from main, shared repos, settings API."""

import os
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.db import Database
from brain2.sync.branchsync import MAIN_README
from brain2.terminals import TerminalManager
from brain2.vaults.gitsync import BRANCH_KEY, SyncError, VaultGitSync, _same_repo
from brain2.vaults.service import VaultService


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


def heads(bare: Path) -> dict[str, str]:
    out = sh(bare.parent, "git", "ls-remote", "--heads", str(bare))
    return {ref.removeprefix("refs/heads/"): sha for sha, ref in (l.split() for l in out.splitlines())}


def assert_main_is_readme(remote: Path, old_main: str) -> None:
    """main now only holds the BRAIN2 README; what it held (the old scheme's vault) is on an archive branch."""
    assert sh(remote, "git", "ls-tree", "--name-only", "main").split() == ["README.md"]
    assert sh(remote, "git", "show", "main:README.md") == MAIN_README
    assert old_main in [sha for ref, sha in heads(remote).items() if ref.startswith("brain2-archive/main-")]
    sh(remote, "git", "merge-base", "--is-ancestor", old_main, "main")  # history kept, nothing force-pushed


@pytest.fixture
def terms():
    m = TerminalManager(shell=[os.environ.get("B2_TEST_SH", "/bin/sh")])
    yield m
    m.close_all()


@pytest.fixture
def remote(tmp_path):
    """A bare 'remote' whose main holds a vault synced with the old (pre wave 4) scheme."""
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    seed = tmp_path / "seed"
    sh(tmp_path, "git", "clone", str(bare), str(seed))
    (seed / "Welcome.md").write_text("# Welcome\n\nline one\nline two\n")
    sh(seed, "git", "add", "-A")
    sh(seed, "git", "commit", "-m", "seed")
    sh(seed, "git", "push", "origin", "main")
    return bare


def service(tmp_path, name="home"):
    config = load_config(tmp_path / name)
    return VaultService(Database(config.db_path), config)


def legacy_vault(svc, tmp_path, remote, name="Notes", folder="vault"):
    """A vault set up by an older BRAIN2: a clone of the remote on main, attached with its URL only."""
    root = tmp_path / folder
    sh(tmp_path, "git", "clone", "-q", str(remote), str(root))
    sh(root, "git", "remote", "set-url", "origin", f"file://{remote}")
    return svc.create_vault(name, str(root), connections={"git": [f"file://{remote}"]})


def test_migration_from_main_keeps_main_and_config(terms, remote, tmp_path):
    svc = service(tmp_path)
    v = legacy_vault(svc, tmp_path, remote)
    before = dict(svc.get_vault(v["id"])["connections"])
    main_remote = heads(remote)["main"]
    root = Path(v["path"])
    main_local = sh(root, "git", "rev-parse", "main").strip()
    gs = VaultGitSync(svc, terms)

    st = gs.status(v["id"])
    assert st["sync_branch"] == "brain2-vaults/notes/main"
    assert st["migration_pending"] and st["legacy_last_sync"]

    assert gs.migrate() == [v["id"]]
    after = svc.get_vault(v["id"])["connections"]
    assert {k: x for k, x in after.items() if k != BRANCH_KEY} == before
    assert after[BRANCH_KEY] == ["brain2-vaults/notes/main"]
    assert gs.migrate() == []  # idempotent

    (root / "New.md").write_text("new\n")
    res = gs.sync(v["id"])
    assert res["state"] == "synced" and res.get("created")
    remote_heads = heads(remote)
    assert_main_is_readme(remote, main_remote)
    assert sh(root, "git", "rev-parse", "main").strip() == main_local  # local main untouched
    b = "brain2-vaults/notes/main"
    assert b in remote_heads
    sh(root, "git", "merge-base", "--is-ancestor", main_local, b)  # created from the vault's history
    files = sh(root, "git", "ls-tree", "-r", "--name-only", b).split()
    assert "Welcome.md" in files and "New.md" in files
    st = gs.status(v["id"])
    assert not st["migration_pending"] and st["branch"] == b and st["last_sync"]

    # Renaming the vault never moves its branch.
    svc.update_vault(v["id"], name="Renamed")
    assert gs.branch(v["id"]) == b


def test_second_machine_migrates_onto_the_same_branch(terms, remote, tmp_path):
    a_svc, b_svc = service(tmp_path, "a"), service(tmp_path, "b")
    a = legacy_vault(a_svc, tmp_path, remote, folder="va")
    b = legacy_vault(b_svc, tmp_path, remote, folder="vb")
    a_gs, b_gs = VaultGitSync(a_svc, terms), VaultGitSync(b_svc, terms)
    (Path(a["path"]) / "A.md").write_text("a\n")
    assert a_gs.sync(a["id"])["state"] == "synced"
    (Path(b["path"]) / "B.md").write_text("b\n")
    assert b_gs.sync(b["id"])["state"] == "synced"
    assert (Path(b["path"]) / "A.md").exists()
    assert a_gs.sync(a["id"])["state"] == "synced"
    assert (Path(a["path"]) / "B.md").exists()
    assert {h for h in heads(remote) if not h.startswith("brain2-archive/")} == {"main", "brain2-vaults/notes/main"}


def test_two_vaults_share_one_repo(terms, remote, tmp_path):
    svc = service(tmp_path)
    url = f"file://{remote}"
    work = svc.create_vault("Work", str(tmp_path / "work"))
    personal = svc.create_vault("Personal", str(tmp_path / "personal"))
    gs = VaultGitSync(svc, terms)
    main_before = heads(remote)["main"]
    assert gs.attach(work["id"], url)["branch"] == "brain2-vaults/work/main"
    assert gs.attach(personal["id"], url)["branch"] == "brain2-vaults/personal/main"
    (Path(work["path"]) / "Plan.md").write_text("plan\n")
    (Path(personal["path"]) / "Diary.md").write_text("diary\n")
    assert gs.sync(work["id"])["state"] == "synced"
    assert gs.sync(personal["id"])["state"] == "synced"
    h = heads(remote)
    assert_main_is_readme(remote, main_before)
    assert {"brain2-vaults/work/main", "brain2-vaults/personal/main"} <= set(h)
    # Each branch holds only its own vault (orphan branches, nothing from main).
    assert not (Path(work["path"]) / "Diary.md").exists() and not (Path(work["path"]) / "Welcome.md").exists()
    assert not (Path(personal["path"]) / "Plan.md").exists()

    # They sync independently.
    (Path(work["path"]) / "Plan.md").write_text("plan v2\n")
    assert gs.sync(work["id"])["pushed"]
    assert heads(remote)["brain2-vaults/personal/main"] == h["brain2-vaults/personal/main"]
    assert gs.status(personal["id"])["sync_branch"] == "brain2-vaults/personal/main"


def test_same_name_in_one_repo_gets_unique_branch(terms, remote, tmp_path):
    svc = service(tmp_path)
    url = f"file://{remote}"
    one = svc.create_vault("Notes", str(tmp_path / "one"))
    two = svc.create_vault("Notes", str(tmp_path / "two"))
    gs = VaultGitSync(svc, terms)
    assert gs.attach(one["id"], url)["branch"] == "brain2-vaults/notes/main"
    assert gs.attach(two["id"], url + "/")["branch"] == "brain2-vaults/notes-2/main"


def test_set_change_detach_and_pick_branch(terms, remote, tmp_path):
    svc = service(tmp_path)
    v = svc.create_vault("Notes", str(tmp_path / "v"))
    gs = VaultGitSync(svc, terms)
    url = f"file://{remote}"
    res = gs.attach(v["id"], url)
    assert res["ok"] and not res["changed"] and res["branch"] == "brain2-vaults/notes/main"
    (Path(v["path"]) / "N.md").write_text("n\n")
    gs.sync(v["id"])

    other = tmp_path / "other.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(other))
    res = gs.attach(v["id"], f"file://{other}")
    assert res["changed"] and res["branch"] == "brain2-vaults/notes/main" and res["empty"]
    assert gs.sync(v["id"])["state"] == "synced"
    assert "brain2-vaults/notes/main" in heads(other)  # next sync pushes the vault branch to the new remote

    res = gs.attach(v["id"], None)
    assert res["detached"]
    conn = svc.get_vault(v["id"])["connections"]
    assert "git" not in conn and conn[BRANCH_KEY] == ["brain2-vaults/notes/main"]
    assert (Path(v["path"]) / "N.md").exists() and (Path(v["path"]) / ".git").is_dir()
    with pytest.raises(SyncError):
        gs.sync(v["id"])

    res = gs.attach(v["id"], url, branch="brain2-vaults/shared/main")
    assert res["branch"] == "brain2-vaults/shared/main" and not res["branch_exists"]
    with pytest.raises(SyncError, match="can't be used"):
        gs.attach(v["id"], url, branch="main")
    with pytest.raises(SyncError, match="can't be used"):
        gs.attach(v["id"], url, branch="bad..name")


def _bare(tmp_path, name):
    b = tmp_path / name
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(b))
    return b


def test_changing_repo_never_merges_two_local_vaults(terms, tmp_path):
    """Same-named vaults on two repos; one moves to the other's repo: it gets a branch of its own."""
    r1, r2 = _bare(tmp_path, "r1.git"), _bare(tmp_path, "r2.git")
    svc = service(tmp_path)
    a = svc.create_vault("Notes", str(tmp_path / "a"))
    b = svc.create_vault("Notes", str(tmp_path / "b"))
    gs = VaultGitSync(svc, terms)
    assert gs.attach(a["id"], f"file://{r1}")["branch"] == "brain2-vaults/notes/main"
    assert gs.attach(b["id"], f"file://{r2}")["branch"] == "brain2-vaults/notes/main"  # other repo: fine
    (Path(a["path"]) / "A.md").write_text("a\n")
    (Path(b["path"]) / "B.md").write_text("b\n")
    assert gs.sync(a["id"])["state"] == gs.sync(b["id"])["state"] == "synced"

    res = gs.attach(b["id"], f"file://{r1}")
    assert res["branch"] == "brain2-vaults/notes-2/main" and not res["branch_exists"]
    assert res["previous_branch"] == "brain2-vaults/notes/main"
    assert res["used_branches"] == ["brain2-vaults/notes/main"]
    assert gs.sync(b["id"])["state"] == "synced"
    assert not (Path(b["path"]) / "A.md").exists() and (Path(b["path"]) / "B.md").exists()
    assert gs.sync(a["id"])["state"] == "synced"
    assert not (Path(a["path"]) / "B.md").exists()
    assert {"brain2-vaults/notes/main", "brain2-vaults/notes-2/main"} <= set(heads(r1))


def test_detach_then_reattach_to_a_repo_another_vault_took(terms, tmp_path):
    r1, r2 = _bare(tmp_path, "r1.git"), _bare(tmp_path, "r2.git")
    svc = service(tmp_path)
    a = svc.create_vault("Notes", str(tmp_path / "a"))
    b = svc.create_vault("Notes", str(tmp_path / "b"))
    gs = VaultGitSync(svc, terms)
    gs.attach(b["id"], f"file://{r2}")
    gs.attach(b["id"], None)  # keeps brain2-vaults/notes/main, no repository
    gs.attach(a["id"], f"file://{r1}")  # b has no repository: a may take notes/main
    assert gs.branch(a["id"]) == "brain2-vaults/notes/main"
    gs.attach(b["id"], f"file://{r1}")
    assert gs.branch(b["id"]) == "brain2-vaults/notes-2/main"
    # Re-attaching to the same repository keeps an untaken branch.
    gs.attach(b["id"], f"file://{r1}")
    assert gs.branch(b["id"]) == "brain2-vaults/notes-2/main"


def test_picking_another_local_vaults_branch_is_refused(terms, remote, tmp_path):
    svc = service(tmp_path)
    url = f"file://{remote}"
    a = svc.create_vault("Notes", str(tmp_path / "a"))
    b = svc.create_vault("Work", str(tmp_path / "b"))
    gs = VaultGitSync(svc, terms)
    gs.attach(a["id"], url)
    with pytest.raises(SyncError, match="already used by the vault “Notes”"):
        gs.attach(b["id"], url, branch="brain2-vaults/notes/main")
    assert "git" not in (svc.get_vault(b["id"]).get("connections") or {})  # nothing saved
    res = gs.attach(b["id"], url)
    assert res["branch"] == "brain2-vaults/work/main" and res["used_branches"] == ["brain2-vaults/notes/main"]


def test_same_repo_rules():
    assert _same_repo("https://github.com/u/r.git", "https://github.com/u/r/")
    assert _same_repo("git@github.com:u/r.git", "git@github.com:u/r")
    assert not _same_repo("file:///tmp/remote", "file:///tmp/remote.git")
    assert not _same_repo("/tmp/remote", "/tmp/remote.git")
    assert _same_repo("/tmp/remote.git/", "/tmp/remote.git")
    assert not _same_repo(None, "x") and not _same_repo("", "")


def _legacy_conflict(terms, remote, tmp_path):
    """A vault on the old scheme whose sync on main stopped at a conflict (sync/* branch, merge in progress)."""
    svc = service(tmp_path)
    v = legacy_vault(svc, tmp_path, remote)
    root = Path(v["path"])
    other = tmp_path / "other"
    sh(tmp_path, "git", "clone", "-q", str(remote), str(other))
    (other / "Welcome.md").write_text("# Welcome\n\nline one from THEM\nline two\n")
    sh(other, "git", "commit", "-qam", "them")
    sh(other, "git", "push", "-q", "origin", "main")
    (root / "Welcome.md").write_text("# Welcome\n\nline one from ME\nline two\n")
    sh(root, "git", "switch", "-q", "-c", "sync/test-user-20250101-000000")
    sh(root, "git", "commit", "-qam", "Vault sync: mine")
    sh(root, "git", "fetch", "-q", "origin")
    subprocess.run(["git", "merge", "--no-edit", "origin/main"], cwd=root, capture_output=True)
    return svc, v, root


def test_interrupted_legacy_sync_can_be_resumed(terms, remote, tmp_path):
    svc, v, root = _legacy_conflict(terms, remote, tmp_path)
    gs = VaultGitSync(svc, terms)
    main_remote = heads(remote)["main"]
    st = gs.status(v["id"])
    assert st["state"] == "conflicts" and st["migration_pending"]
    res = gs.resolve(v["id"], {"Welcome.md": "both"})
    assert res["state"] == "synced"
    b = "brain2-vaults/notes/main"
    assert sh(root, "git", "branch", "--show-current").strip() == b
    assert b in heads(remote)
    assert_main_is_readme(remote, main_remote)
    text = (root / "Welcome.md").read_text()
    assert "from ME" in text and "from THEM" in text
    assert not [l for l in sh(root, "git", "branch", "--list").split() if l.startswith("sync/")]


def test_interrupted_legacy_sync_can_be_aborted(terms, remote, tmp_path):
    svc, v, root = _legacy_conflict(terms, remote, tmp_path)
    gs = VaultGitSync(svc, terms)
    assert gs.abort(v["id"])["state"] == "idle"
    assert sh(root, "git", "branch", "--show-current").strip() == "main"
    assert "from ME" in (root / "Welcome.md").read_text()
    # The next sync migrates with the user's edits.
    assert gs.sync(v["id"])["state"] == "synced"
    assert "from ME" in sh(root, "git", "show", "brain2-vaults/notes/main:Welcome.md")


def test_api_set_change_detach(terms, remote, tmp_path, monkeypatch):
    monkeypatch.setenv("SHELL", os.environ.get("B2_TEST_SH", "/bin/sh"))
    home = tmp_path / "apihome"
    # A vault configured before the upgrade: same URL afterwards, only the branch added.
    pre = service(tmp_path, "apihome")
    old = legacy_vault(pre, tmp_path, remote, name="Old Notes", folder="old")
    before = pre.get_vault(old["id"])["connections"]
    app = create_app(load_config(home), token="t", watch=False)
    with TestClient(app) as c:
        c.headers["Authorization"] = "Bearer t"
        conn = c.get(f"/api/vaults/{old['id']}").json()["connections"]
        assert conn == {**before, BRANCH_KEY: ["brain2-vaults/old-notes/main"]}
        assert c.get(f"/api/vaults/{old['id']}/git").json()["sync_branch"] == "brain2-vaults/old-notes/main"

        v = c.post("/api/vaults", json={"name": "Fresh", "path": str(tmp_path / "fresh")}).json()
        r = c.put(f"/api/vaults/{v['id']}/git", json={"url": f"file://{remote}"})
        assert r.status_code == 200 and r.json()["branch"] == "brain2-vaults/fresh/main"
        assert c.put(f"/api/vaults/{v['id']}/git", json={"url": "nope"}).status_code == 400
        assert c.get(f"/api/vaults/{v['id']}/git").json()["sync_branch"] == "brain2-vaults/fresh/main"
        r = c.put(f"/api/vaults/{v['id']}/git", json={"url": None})
        assert r.status_code == 200 and r.json()["detached"]
        assert "git" not in c.get(f"/api/vaults/{v['id']}").json()["connections"]
