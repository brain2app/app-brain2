"""Faster syncs (no work branch for one-sided changes) and the README-only main branch."""

import pytest
from pathlib import Path

from brain2.sync import module_workdir
from brain2.sync.branchsync import MAIN_README, README_DONE_KEY
from brain2.vaults.gitsync import VaultGitSync
from tests.test_branchsync import git_identity, heads, make, remote, rev, sh, terms  # noqa: F401
from tests.test_repos_sync import make_vault

B = "brain2-boards/main"


def commands(monkeypatch, sync):
    """Record every command a BranchSync types into its terminal."""
    seen: list[str] = []
    real = type(sync)._run

    def spy(self, term, argv):
        seen.append(argv if isinstance(argv, str) else " ".join(argv))
        return real(self, term, argv)

    monkeypatch.setattr(type(sync), "_run", spy)
    return seen


def test_nothing_to_do_is_one_fetch(terms, remote, tmp_path, monkeypatch):
    wd = module_workdir(tmp_path / "h", B)
    s = make(terms, wd, f"file://{remote}", branch=B)
    (wd / "a").write_text("a")
    s.sync()
    seen = commands(monkeypatch, s)
    r = s.sync()
    assert r["state"] == "synced" and not r["pushed"] and r["incoming"] is False
    network = [c for c in seen if c.startswith(("git fetch", "git ls-remote", "git push"))]
    assert network == [f"git fetch origin +refs/heads/{B}:refs/remotes/origin/{B}"]
    assert not [c for c in seen if c.startswith(("git commit", "git merge", "git checkout", "git switch"))]


def test_only_my_edits_one_commit_no_work_branch(terms, remote, tmp_path, monkeypatch):
    wd = module_workdir(tmp_path / "h", B)
    s = make(terms, wd, f"file://{remote}", branch=B)
    (wd / "a").write_text("a")
    s.sync()
    before = rev(remote, B)
    seen = commands(monkeypatch, s)
    (wd / "a").write_text("changed")
    r = s.sync()
    assert r["state"] == "synced" and r["pushed"] and r["incoming"] is False
    assert not [c for c in seen if " sync/" in c or c.startswith(("git merge", "git switch"))]
    assert sh(remote, "git", "rev-parse", f"{B}~1").strip() == before  # exactly one new commit
    assert sh(remote, "git", "show", f"{B}:a") == "changed"


def test_only_remote_edits_fast_forward(terms, remote, tmp_path, monkeypatch):
    url = f"file://{remote}"
    a_wd, b_wd = module_workdir(tmp_path / "ha", B), module_workdir(tmp_path / "hb", B)
    a, b = make(terms, a_wd, url, branch=B), make(terms, b_wd, url, branch=B)
    (a_wd / "x").write_text("1")
    a.sync()
    b.sync()
    start = rev(remote, B)
    (a_wd / "x").write_text("2")
    a.sync()
    seen = commands(monkeypatch, b)
    r = b.sync()
    assert r["state"] == "synced" and not r["pushed"] and r["incoming"] and r["from"] == start
    assert (b_wd / "x").read_text() == "2"
    assert f"git merge -q --ff-only origin/{B}" in seen and not [c for c in seen if " sync/" in c]
    assert sh(b_wd, "git", "rev-parse", "HEAD").strip() == rev(remote, B)


def test_quick_push_rejected_falls_back_to_full_flow(terms, remote, tmp_path, monkeypatch):
    """Somebody pushes between our commit and our push: their work is merged in, then ours goes out."""
    url = f"file://{remote}"
    wd = module_workdir(tmp_path / "h", B)
    s = make(terms, wd, url, branch=B)
    (wd / "mine").write_text("1")
    s.sync()
    other = tmp_path / "other"
    sh(tmp_path, "git", "clone", "-q", "-b", B, str(remote), str(other))
    import brain2.sync.branchsync as core

    real = core.BranchSync._push
    raced = []

    def racing(self, term):
        if not raced:
            raced.append(1)
            (other / "theirs").write_text("t")
            sh(other, "git", "add", "-A")
            sh(other, "git", "commit", "-qm", "other")
            sh(other, "git", "push", "-q", "origin", B)
        return real(self, term)

    monkeypatch.setattr(core.BranchSync, "_push", racing)
    (wd / "mine").write_text("2")
    r = s.sync()
    assert r["state"] == "synced" and r["pushed"]
    assert sh(remote, "git", "show", f"{B}:mine") == "2" and sh(remote, "git", "show", f"{B}:theirs") == "t"
    assert (wd / "theirs").read_text() == "t"
    assert not [h for h in sh(wd, "git", "branch", "--format=%(refname:short)").split() if h.startswith("sync/")]


def test_empty_remote_gets_readme_main(terms, tmp_path):
    bare = tmp_path / "empty.git"
    sh(tmp_path, "git", "init", "-q", "--bare", "-b", "main", str(bare))
    wd = module_workdir(tmp_path / "h", B)
    (wd / "a").write_text("a")
    make(terms, wd, f"file://{bare}", branch=B).sync()
    assert heads(bare) == [B, "main"]
    assert sh(bare, "git", "ls-tree", "--name-only", "main").split() == ["README.md"]
    assert sh(bare, "git", "show", "main:README.md") == MAIN_README
    assert "a" not in sh(bare, "git", "ls-tree", "--name-only", "main").split()


def test_main_with_content_is_archived_then_replaced_once(terms, tmp_path, monkeypatch):
    bare = tmp_path / "r.git"
    sh(tmp_path, "git", "init", "-q", "--bare", "-b", "main", str(bare))
    seed = tmp_path / "seed"
    sh(tmp_path, "git", "clone", "-q", str(bare), str(seed))
    (seed / "Old.md").write_text("old notes\n")
    sh(seed, "git", "add", "-A")
    sh(seed, "git", "commit", "-qm", "old")
    sh(seed, "git", "push", "-q", "origin", "main")
    old = rev(bare, "main")
    wd = module_workdir(tmp_path / "h", B)
    s = make(terms, wd, f"file://{bare}", branch=B)
    (wd / "a").write_text("a")
    s.sync()
    archives = [h for h in heads(bare) if h.startswith("brain2-archive/main-")]
    assert len(archives) == 1 and rev(bare, archives[0]) == old
    assert sh(bare, "git", "ls-tree", "--name-only", "main").split() == ["README.md"]
    sh(bare, "git", "merge-base", "--is-ancestor", old, "main")  # a new commit on top: no force push
    assert sh(wd, "git", "config", README_DONE_KEY).strip() == f"file://{bare}"
    assert "refs/remotes/origin/main" not in sh(wd, "git", "for-each-ref")
    # Done once per folder: later syncs don't even look at main.
    seen = commands(monkeypatch, s)
    (wd / "a").write_text("b")
    s.sync()
    assert not [c for c in seen if "refs/heads/main" in c]


def test_main_already_readme_is_left_alone(terms, remote, tmp_path):
    """The shared test remote's main already holds the README: no archive, no new commit."""
    before = rev(remote, "main")
    wd = module_workdir(tmp_path / "h", B)
    (wd / "a").write_text("a")
    make(terms, wd, f"file://{remote}", branch=B).sync()
    assert rev(remote, "main") == before
    assert not [h for h in heads(remote) if h.startswith("brain2-archive/")]


def test_vault_reindexes_only_what_came_in(terms, remote, tmp_path, monkeypatch):
    url = f"file://{remote}"
    a_svc, b_svc = make_vault(tmp_path, "a"), make_vault(tmp_path, "b")
    a = a_svc.create_vault("Notes", str(tmp_path / "va"))
    b = b_svc.create_vault("Notes", str(tmp_path / "vb"))
    a_sync, b_sync = VaultGitSync(a_svc, terms), VaultGitSync(b_svc, terms)
    (Path(a["path"]) / "One.md").write_text("one\n")
    a_sync.attach(a["id"], url)
    a_sync.sync(a["id"])
    b_sync.attach(b["id"], url)
    b_sync.sync(b["id"])

    full, single = [], []
    monkeypatch.setattr(b_svc, "index_vault", lambda vid, force=False: full.append(vid))
    real_path = b_svc.index_path
    monkeypatch.setattr(b_svc, "index_path", lambda vid, rel: (single.append(rel), real_path(vid, rel)))
    # Nothing came in: no indexing at all.
    assert b_sync.sync(b["id"])["incoming"] is False
    assert not full and not single
    # One note changed on the other side: only that note is re-indexed.
    (Path(a["path"]) / "One.md").write_text("one changed\n")
    a_sync.sync(a["id"])
    assert b_sync.sync(b["id"])["incoming"]
    assert single == ["One.md"] and not full
    # A note in a new folder: the full pass rebuilds the folder list.
    (Path(a["path"]) / "Sub").mkdir()
    (Path(a["path"]) / "Sub" / "Two.md").write_text("two\n")
    a_sync.sync(a["id"])
    b_sync.sync(b["id"])
    assert full == [b["id"]]


def test_warm_starts_the_sync_terminal_only_for_connected_vaults(terms, remote, tmp_path):
    svc = make_vault(tmp_path, "w")
    v = svc.create_vault("Notes", str(tmp_path / "vw"))
    gs = VaultGitSync(svc, terms)
    assert gs.warm(v["id"]) == {"warm": False}
    assert not terms.list()
    gs.attach(v["id"], f"file://{remote}")
    r = gs.warm(v["id"])
    assert r["warm"] and terms.by_key(f"vault:{v['id']}").id == r["terminal_id"] and not terms.list()
    assert gs.warm(v["id"])["terminal_id"] == r["terminal_id"]  # reused, never a second shell
    assert gs.sync(v["id"])["terminal_id"] == r["terminal_id"]  # the sync uses it


def test_last_sync_is_when_the_sync_finished_even_with_nothing_to_do(terms, remote, tmp_path):
    url = f"file://{remote}"
    svc = make_vault(tmp_path, "a")
    v = svc.create_vault("Notes", str(tmp_path / "va"))
    sync = VaultGitSync(svc, terms)
    (Path(v["path"]) / "One.md").write_text("one\n")
    sync.attach(v["id"], url)
    first = sync.sync(v["id"])
    assert first["last_sync"] and sync.status(v["id"])["last_sync"] == first["last_sync"]
    # A later sync with nothing to do makes no commit, but it still counts as the last sync.
    sh(Path(v["path"]), "git", "config", "brain2.lastsync", "2000-01-01T00:00:00+00:00")
    again = sync.sync(v["id"])
    assert again["pushed"] is False and again["last_sync"] > "2000"
    assert sync.status(v["id"])["last_sync"] == again["last_sync"]


def test_sync_terminal_runs_out_of_sight_and_closes_after_a_clean_sync(terms, remote, tmp_path):
    url = f"file://{remote}"
    svc = make_vault(tmp_path, "a")
    v = svc.create_vault("Notes", str(tmp_path / "va"))
    sync = VaultGitSync(svc, terms)
    (Path(v["path"]) / "One.md").write_text("one\n")
    sync.attach(v["id"], url)
    key = f"vault:{v['id']}"
    sync.warm(v["id"])
    assert terms.by_key(key) and terms.list() == []  # warmed, but never listed as a tab
    sync.sync(v["id"])
    assert terms.by_key(key) is None and terms.list() == []
    # A sync terminal the app shows (a slow sync, "show the sync terminal") stays open after the sync.
    shown = terms.create(key=key, title="Sync · Notes", cwd=v["path"])
    sync.sync(v["id"])
    assert terms.by_key(key) is shown and [t["id"] for t in terms.list()] == [shown.id]


def test_failed_sync_keeps_its_terminal_hidden_for_the_app_to_show(terms, remote, tmp_path):
    svc = make_vault(tmp_path, "a")
    v = svc.create_vault("Notes", str(tmp_path / "va"))
    sync = VaultGitSync(svc, terms)
    sync.attach(v["id"], f"file://{remote}")
    remote.rename(remote.with_name("gone.git"))  # the repository can't be reached any more
    with pytest.raises(Exception):
        sync.sync(v["id"])
    t = terms.by_key(f"vault:{v['id']}")
    assert t and t.background and terms.list() == []
    assert terms.create(key=f"vault:{v['id']}") is t and not t.background  # showing it brings the same output
