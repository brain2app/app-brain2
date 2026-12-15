"""Branch-based git sync core against throwaway file:// remotes."""

import os
import subprocess
from pathlib import Path

import pytest

from brain2.sync import BranchSync, SyncError, branch_for, branch_slug, module_workdir
from brain2.sync.branchsync import MAIN_README
from brain2.terminals import TerminalManager

BR = "brain2-calendars/main"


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


def rev(bare, ref):
    return sh(bare, "git", "rev-parse", ref).strip()


def heads(bare):
    return sorted(sh(bare, "git", "for-each-ref", "--format=%(refname:short)", "refs/heads").split())


@pytest.fixture
def terms():
    m = TerminalManager(shell=[os.environ.get("B2_TEST_SH", "/bin/sh")])
    yield m
    m.close_all()


@pytest.fixture
def remote(tmp_path):
    """A bare remote with one commit on main."""
    bare = tmp_path / "remote.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    seed = tmp_path / "seed"
    sh(tmp_path, "git", "clone", str(bare), str(seed))
    (seed / "README.md").write_text(MAIN_README)  # main is already a BRAIN2 backup README
    sh(seed, "git", "add", "-A")
    sh(seed, "git", "commit", "-m", "seed")
    sh(seed, "git", "push", "origin", "main")
    return bare


def make(terms, workdir, url, branch=BR, key=None):
    return BranchSync(workdir, url, branch, key or f"sync:{workdir}", terminals=terms, label="Calendars sync")


def test_branch_names_and_workdir(tmp_path):
    assert branch_for("vaults", "My Notes!") == "brain2-vaults/my-notes/main"
    assert branch_for("configs") == "brain2-configs/main"
    for m in ("calendars", "boards", "echoes", "workflows", "monitor"):
        assert branch_for(m) == f"brain2-{m}/main"
    with pytest.raises(ValueError):
        branch_for("vaults")
    with pytest.raises(ValueError):
        branch_for("nope")
    assert branch_slug("brain2-vaults/my-notes/main") == "brain2-vaults-my-notes-main"
    wd = module_workdir(tmp_path / "home", "brain2-echoes/main")
    assert wd == tmp_path / "home" / "internal-sync" / "brain2-echoes-main" and wd.is_dir()
    assert (tmp_path / "home" / "internal-sync" / ".gitignore").read_text().strip().endswith("*")
    # the clones are ignored by a repository that contains the home folder
    sh(tmp_path, "git", "init", "-q", "-b", "main", str(tmp_path / "home"))
    (wd / "x.json").write_text("{}")
    assert sh(tmp_path / "home", "git", "status", "--porcelain").strip() == ""


def test_invalid_branch_rejected(terms, tmp_path):
    for bad in ("", "sync/x", "a..b", "with space", "HEAD"):
        with pytest.raises(SyncError):
            make(terms, tmp_path / "w", "file:///x", branch=bad)


def test_validate_any_branch_layout(terms, remote, tmp_path):
    s = make(terms, tmp_path / "w", f"file://{remote}")
    res = s.validate()
    assert res["ok"] and res["branches"] == ["main"] and res["branch_exists"] is False and not res["empty"]
    with pytest.raises(SyncError, match="URL"):
        s.validate("nope")


def test_orphan_branch_on_remote_with_other_branches(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = rev(remote, "main")
    wd = module_workdir(tmp_path / "home-a", BR)
    (wd / "cal.json").write_text('{"id": 1}\n')
    res = make(terms, wd, url).sync()
    assert res["state"] == "synced" and res["pushed"] and res.get("created")
    assert heads(remote) == [BR, "main"]
    assert rev(remote, "main") == main_before  # main untouched
    # orphan: no common history with main
    assert subprocess.run(["git", "merge-base", "main", BR], cwd=remote, capture_output=True).returncode == 1
    assert sh(remote, "git", "show", f"{BR}:cal.json") == '{"id": 1}\n'
    assert "README.md" not in sh(remote, "git", "ls-tree", "--name-only", BR)
    assert sh(wd, "git", "branch", "--show-current").strip() == BR
    assert sh(wd, "git", "branch", "--list").split() == ["*", BR]  # work branch gone, no local main


def test_orphan_branch_on_empty_remote(terms, tmp_path):
    bare = tmp_path / "empty.git"
    sh(tmp_path, "git", "init", "--bare", "-b", "main", str(bare))
    wd = module_workdir(tmp_path / "home", BR)
    res = make(terms, wd, f"file://{bare}").sync()  # nothing to sync yet: an initial empty commit
    assert res["state"] == "synced"
    assert heads(bare) == [BR, "main"]  # main: only the BRAIN2 backup README
    assert sh(bare, "git", "show", "main:README.md") == MAIN_README
    assert sh(bare, "git", "log", "--format=%s", BR).strip() == "Initial calendars sync"
    # a second sync with no changes pushes nothing
    again = make(terms, wd, f"file://{bare}").sync()
    assert {k: v for k, v in again.items() if k != "terminal_id"} == {"state": "synced", "pushed": False,
                                                                      "incoming": False}


def test_two_clones_conflict_resolve_and_main_untouched(terms, remote, tmp_path):
    url = f"file://{remote}"
    main_before = rev(remote, "main")
    a_wd, b_wd = module_workdir(tmp_path / "ha", BR), module_workdir(tmp_path / "hb", BR)
    a, b = make(terms, a_wd, url), make(terms, b_wd, url)
    (a_wd / "cal.json").write_text("one\ntwo\n")
    assert a.sync()["state"] == "synced"
    (b_wd / "local.json").write_text("b\n")
    assert b.sync()["state"] == "synced"  # adopts the remote branch, keeps its own file
    assert (b_wd / "cal.json").read_text() == "one\ntwo\n"
    assert (b_wd / "local.json").exists()
    assert a.sync()["state"] == "synced"
    assert (a_wd / "local.json").read_text() == "b\n"

    (a_wd / "cal.json").write_text("one from A\ntwo\n")
    (b_wd / "cal.json").write_text("one from B\ntwo\n")
    assert a.sync()["state"] == "synced"
    res = b.sync()
    assert res["state"] == "conflicts" and res["conflicts"][0]["path"] == "cal.json"
    assert res["branch"].startswith("sync/test-user-")
    st = b.status()
    assert st["state"] == "conflicts" and st["sync_branch"] == BR
    assert b.sync()["state"] == "conflicts"  # sync again while conflicted: just reports them
    with pytest.raises(SyncError, match="markers"):
        b.resolve({"cal.json": "manual"})
    assert b.resolve({"cal.json": "theirs"})["state"] == "synced"
    assert (b_wd / "cal.json").read_text() == "one from A\ntwo\n"
    assert sh(b_wd, "git", "branch", "--show-current").strip() == BR
    assert rev(remote, "main") == main_before
    assert sh(remote, "git", "log", "--format=%s", "-1", BR).startswith("Calendars sync: Test User")
    assert b.status()["last_sync"]


def test_abort_on_custom_branch_keeps_local_edits(terms, remote, tmp_path):
    url = f"file://{remote}"
    a_wd, b_wd = module_workdir(tmp_path / "ha", BR), module_workdir(tmp_path / "hb", BR)
    a, b = make(terms, a_wd, url), make(terms, b_wd, url)
    (a_wd / "cal.json").write_text("base\n")
    a.sync()
    b.sync()
    (a_wd / "cal.json").write_text("A\n")
    a.sync()
    (b_wd / "cal.json").write_text("B\n")
    assert b.sync()["state"] == "conflicts"
    assert b.abort()["state"] == "idle"
    assert (b_wd / "cal.json").read_text() == "B\n"
    assert sh(b_wd, "git", "branch", "--show-current").strip() == BR
    assert sh(b_wd, "git", "branch", "--list").split() == ["*", BR]
    # resolving later with "mine" wins over the remote
    assert b.sync()["state"] == "conflicts"
    assert b.resolve({"cal.json": "mine"})["state"] == "synced"
    assert sh(remote, "git", "show", f"{BR}:cal.json") == "B\n"


def test_push_rejection_retries_with_rebase(terms, remote, tmp_path, monkeypatch):
    url = f"file://{remote}"
    a_wd = module_workdir(tmp_path / "ha", BR)
    a = make(terms, a_wd, url)
    (a_wd / "one.json").write_text("1\n")
    a.sync()
    # Another machine pushes between our merge and our push.
    other = tmp_path / "other"
    sh(tmp_path, "git", "clone", "-b", BR, str(remote), str(other))
    import brain2.sync.branchsync as core

    real_finish = core.BranchSync._finish

    def racing_finish(self, term, work, user, stamp):
        (other / "two.json").write_text("2\n")
        sh(other, "git", "add", "-A")
        sh(other, "git", "commit", "-m", "other machine")
        sh(other, "git", "push", "origin", BR)
        return real_finish(self, term, work, user, stamp)

    monkeypatch.setattr(core.BranchSync, "_finish", racing_finish)
    monkeypatch.setattr(core.BranchSync, "_quick", lambda *a: None)  # the full flow (work branch + squash)
    (a_wd / "one.json").write_text("1 changed\n")
    res = a.sync()
    assert res["state"] == "synced" and res["pushed"]
    log = sh(remote, "git", "log", "--format=%s", BR).splitlines()
    assert log[0].startswith("Calendars sync") and log[1] == "other machine"
    assert sh(remote, "git", "show", f"{BR}:one.json") == "1 changed\n"
    assert sh(remote, "git", "show", f"{BR}:two.json") == "2\n"


def test_folder_with_history_starts_branch_from_it(terms, remote, tmp_path):
    """A folder already synced on main moves to a new branch: the branch starts from its history, main stays."""
    url = f"file://{remote}"
    work = tmp_path / "vault"
    sh(tmp_path, "git", "clone", str(remote), str(work))
    main_before = rev(remote, "main")
    (work / "note.md").write_text("new\n")
    branch = branch_for("vaults", "Work")
    res = make(terms, work, url, branch=branch).sync()
    assert res["state"] == "synced"
    assert rev(remote, "main") == main_before
    assert sh(remote, "git", "show", f"{branch}:README.md") == MAIN_README
    assert sh(remote, "git", "show", f"{branch}:note.md") == "new\n"
    assert sh(work, "git", "rev-parse", "main").strip() == main_before  # local main untouched too
    # on a branch that is neither the synced one nor a work branch, sync refuses
    sh(work, "git", "switch", "-q", "main")
    with pytest.raises(SyncError, match="Switch back"):
        make(terms, work, url, branch=branch).sync()


def test_needs_url(terms, tmp_path):
    with pytest.raises(SyncError, match="Connect a Git repository"):
        make(terms, tmp_path / "w", None).sync()
    assert make(terms, tmp_path / "w2", None).status()["is_repo"] is False
