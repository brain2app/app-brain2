"""W4-34 acceptance edge cases: several modules on one remote, main untouched, recovery paths."""
import subprocess, threading
from pathlib import Path
import pytest
from brain2.sync import BranchSync, SyncError, branch_for, module_workdir
from brain2.vaults.gitsync import VaultGitSync, SyncError as VSyncError
from brain2.vaults.service import VaultError
from tests.test_branchsync import git_identity, terms, remote, sh, rev, heads, make  # noqa
from tests.test_repos_sync import make_vault


def test_two_modules_same_remote_main_untouched(terms, remote, tmp_path):
    url = f"file://{remote}"
    m0 = rev(remote, "main")
    home = tmp_path / "home"
    for mod in ("configs", "echoes", "workflows"):
        b = branch_for(mod)
        wd = module_workdir(home, b)
        (wd / f"{mod}.json").write_text(mod)
        assert make(terms, wd, url, branch=b).sync()["state"] == "synced"
    assert heads(remote) == ["brain2-configs/main", "brain2-echoes/main", "brain2-workflows/main", "main"]
    assert rev(remote, "main") == m0
    # each is orphan with only its own file
    assert sh(remote, "git", "ls-tree", "--name-only", "brain2-echoes/main").split() == ["echoes.json"]
    # second sync with changes still keeps main
    wd = module_workdir(home, "brain2-echoes/main")
    (wd / "echoes.json").write_text("v2")
    assert make(terms, wd, url, branch="brain2-echoes/main").sync()["pushed"]
    assert rev(remote, "main") == m0


def test_remote_main_moves_during_custom_branch_sync_no_effect(terms, remote, tmp_path):
    url = f"file://{remote}"
    wd = module_workdir(tmp_path / "h", "brain2-boards/main")
    s = make(terms, wd, url, branch="brain2-boards/main")
    (wd / "a").write_text("a")
    s.sync()
    other = tmp_path / "o"
    sh(tmp_path, "git", "clone", str(remote), str(other))
    (other / "m").write_text("m"); sh(other, "git", "add", "-A"); sh(other, "git", "commit", "-m", "m"); sh(other, "git", "push", "origin", "main")
    m1 = rev(remote, "main")
    (wd / "a").write_text("b")
    assert s.sync()["pushed"]
    assert rev(remote, "main") == m1
    assert "refs/remotes/origin/main" not in sh(wd, "git", "for-each-ref")


def test_remote_branch_deleted_recreated(terms, remote, tmp_path):
    url = f"file://{remote}"
    b = "brain2-monitor/main"
    wd = module_workdir(tmp_path / "h", b)
    s = make(terms, wd, url, branch=b)
    (wd / "a").write_text("a"); s.sync()
    sh(remote, "git", "branch", "-D", b)
    (wd / "a").write_text("a2")
    r = s.sync()
    assert r["state"] == "synced" and r.get("created")
    assert sh(remote, "git", "show", f"{b}:a") == "a2"


def test_detached_head_refused(terms, remote, tmp_path):
    url = f"file://{remote}"
    b = "brain2-boards/main"
    wd = module_workdir(tmp_path / "h", b)
    s = make(terms, wd, url, branch=b)
    (wd / "a").write_text("a"); s.sync()
    sh(wd, "git", "checkout", "-q", "--detach")
    with pytest.raises(SyncError, match="detached"):
        s.sync()


def test_conflict_delete_vs_edit_custom_branch(terms, remote, tmp_path):
    url = f"file://{remote}"
    b = "brain2-boards/main"
    a_wd, b_wd = module_workdir(tmp_path / "ha", b), module_workdir(tmp_path / "hb", b)
    A, B = make(terms, a_wd, url, branch=b), make(terms, b_wd, url, branch=b)
    (a_wd / "x").write_text("base\n"); A.sync(); B.sync()
    (a_wd / "x").unlink(); A.sync()
    (b_wd / "x").write_text("edited\n")
    r = B.sync()
    assert r["state"] == "conflicts" and r["conflicts"][0]["theirs_deleted"]
    assert B.resolve({"x": "both"})["state"] == "synced"
    assert sh(remote, "git", "show", f"{b}:x") == "edited\n"
    A.sync()
    assert (a_wd / "x").read_text() == "edited\n"


def test_overlap_push_failure_then_recovers(terms, remote, tmp_path, monkeypatch):
    url = f"file://{remote}"
    b = "brain2-boards/main"
    a_wd = module_workdir(tmp_path / "ha", b)
    A = make(terms, a_wd, url, branch=b)
    (a_wd / "x").write_text("base\n"); A.sync()
    other = tmp_path / "other"
    sh(tmp_path, "git", "clone", "-b", b, str(remote), str(other))
    import brain2.sync.branchsync as core
    real = core.BranchSync._finish
    calls = []
    def racing(self, term, work, user, stamp):
        if not calls:
            calls.append(1)
            (other / "x").write_text("OTHER\n"); sh(other, "git", "commit", "-qam", "o"); sh(other, "git", "push", "-q", "origin", b)
        return real(self, term, work, user, stamp)
    monkeypatch.setattr(core.BranchSync, "_finish", racing)
    monkeypatch.setattr(core.BranchSync, "_quick", lambda *a: None)  # the full flow (work branch + squash)
    (a_wd / "x").write_text("MINE\n")
    with pytest.raises(SyncError, match="overlap"):
        A.sync()
    # local data not lost
    assert (a_wd / "x").read_text() == "MINE\n"
    r = A.sync()
    assert r["state"] == "conflicts"
    assert A.resolve({"x": "mine"})["state"] == "synced"
    assert sh(remote, "git", "show", f"{b}:x") == "MINE\n"


class _FrozenClock:
    """datetime stand-in whose now() never moves: every sync stamp falls in the same second."""
    from datetime import datetime as _dt
    @classmethod
    def now(cls):
        return cls._dt(2026, 12, 9, 1, 46, 53)


def test_overlap_failure_then_retry_same_second(terms, remote, tmp_path, monkeypatch):
    """Regression: a retry within the same second as a failed sync must not collide on the work branch."""
    import brain2.sync.branchsync as core
    monkeypatch.setattr(core, "datetime", _FrozenClock)
    url = f"file://{remote}"
    b = "brain2-boards/main"
    a_wd = module_workdir(tmp_path / "ha", b)
    A = make(terms, a_wd, url, branch=b)
    (a_wd / "x").write_text("base\n"); A.sync()
    other = tmp_path / "other"
    sh(tmp_path, "git", "clone", "-b", b, str(remote), str(other))
    real = core.BranchSync._finish
    calls = []
    def racing(self, term, work, user, stamp):
        if not calls:
            calls.append(1)
            (other / "x").write_text("OTHER\n"); sh(other, "git", "commit", "-qam", "o"); sh(other, "git", "push", "-q", "origin", b)
        return real(self, term, work, user, stamp)
    monkeypatch.setattr(core.BranchSync, "_finish", racing)
    monkeypatch.setattr(core.BranchSync, "_quick", lambda *a: None)  # the full flow (work branch + squash)
    (a_wd / "x").write_text("MINE\n")
    with pytest.raises(SyncError, match="overlap"):
        A.sync()
    # the failed sync leaves no stale work branch behind
    assert not [h for h in sh(a_wd, "git", "branch", "--format=%(refname:short)").split() if h.startswith("sync/")]
    assert (a_wd / "x").read_text() == "MINE\n"
    r = A.sync()
    assert r["state"] == "conflicts"
    assert A.resolve({"x": "mine"})["state"] == "synced"
    assert sh(remote, "git", "show", f"{b}:x") == "MINE\n"


def test_work_branch_name_is_unique(terms, remote, tmp_path, monkeypatch):
    """A leftover sync/<user>-<stamp> branch with the same stamp gets a numbered sibling, not a git error."""
    import brain2.sync.branchsync as core
    monkeypatch.setattr(core, "datetime", _FrozenClock)
    url = f"file://{remote}"
    b = "brain2-boards/main"
    wd = module_workdir(tmp_path / "h", b)
    s = make(terms, wd, url, branch=b)
    (wd / "a").write_text("a"); s.sync()
    user = core.slug(s._identity() or core.getpass.getuser())
    stale = f"sync/{user}-20261209-014653"
    sh(wd, "git", "branch", stale)
    sh(wd, "git", "branch", f"{stale}-2")
    assert s._new_work_branch(stale) == f"{stale}-3"
    (wd / "a").write_text("b")
    assert s.sync()["pushed"]
    assert sh(remote, "git", "show", f"{b}:a") == "b"
    # the leftovers are untouched (never delete what we did not create)
    names = sh(wd, "git", "branch", "--format=%(refname:short)").split()
    assert stale in names and f"{stale}-2" in names and f"{stale}-3" not in names


def test_vault_on_custom_branch(terms, remote, tmp_path, monkeypatch):
    """Simulate W4-35: vault wrapper pointing at its own branch keeps main untouched, conflicts work."""
    url = f"file://{remote}"
    m0 = rev(remote, "main")
    monkeypatch.setattr(VaultGitSync, "branch", lambda self, vid: branch_for("vaults", "Shared"))
    a_svc, b_svc = make_vault(tmp_path, "a"), make_vault(tmp_path, "b")
    a = a_svc.create_vault("A", str(tmp_path / "va")); b = b_svc.create_vault("B", str(tmp_path / "vb"))
    A, B = VaultGitSync(a_svc, terms), VaultGitSync(b_svc, terms)
    A.attach(a["id"], url); B.attach(b["id"], url)
    (Path(a["path"]) / "n.md").write_text("1\n")
    assert A.sync(a["id"])["state"] == "synced"
    assert B.sync(b["id"])["state"] == "synced"
    assert (Path(b["path"]) / "n.md").read_text() == "1\n"
    (Path(a["path"]) / "n.md").write_text("A\n"); A.sync(a["id"])
    (Path(b["path"]) / "n.md").write_text("B\n")
    assert B.sync(b["id"])["state"] == "conflicts"
    assert B.abort(b["id"])["state"] == "idle"
    assert B.sync(b["id"])["state"] == "conflicts"
    assert B.resolve(b["id"], {"n.md": "theirs"})["state"] == "synced"
    assert rev(remote, "main") == m0
    st = B.status(b["id"])
    assert st["branch"] == "brain2-vaults/shared/main"


def test_vault_errors_are_vault_errors(terms, tmp_path):
    svc = make_vault(tmp_path, "x")
    v = svc.create_vault("X", str(tmp_path / "vx"))
    s = VaultGitSync(svc, terms)
    with pytest.raises(VaultError):
        s.validate(v["id"], "bad")
    with pytest.raises(VaultError, match="Connect a Git repository"):
        s.sync(v["id"])
    with pytest.raises(VaultError):
        s.resolve(v["id"], {})
    assert s.abort(v["id"])["state"] == "idle"


def test_concurrent_sync_locked(terms, remote, tmp_path):
    url = f"file://{remote}"
    b = "brain2-boards/main"
    wd = module_workdir(tmp_path / "h", b)
    s1, s2 = make(terms, wd, url, branch=b), make(terms, wd, url, branch=b, key="k2")
    (wd / "a").write_text("a")
    errs, res = [], []
    def go(s):
        try: res.append(s.sync())
        except SyncError as e: errs.append(str(e))
    t = [threading.Thread(target=go, args=(s,)) for s in (s1, s2)]
    [x.start() for x in t]; [x.join() for x in t]
    assert len(res) == 1 and "already running" in errs[0]
