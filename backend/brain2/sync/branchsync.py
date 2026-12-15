"""Sync a folder with one branch of a git repository (shared by one or more people).

Every BRAIN2 module syncs to its own branch so many modules can share one repository:
vaults use ``brain2-vaults/<vault>/main``, the other modules ``brain2-<module>/main``
(see :func:`branch_for`). Vaults sync their own folder; the other modules sync a dedicated
clone per branch under ``<home>/internal-sync/<branch-slug>/`` (see :func:`module_workdir`).

Flow of one sync of branch ``B`` (all commands typed into a visible terminal tab)::

    git fetch origin +refs/heads/B:refs/remotes/origin/B    # fails when the remote has no B yet
    git add -A
      ├─ nothing to do (no edits, origin/B unchanged)     → done (one network call)
      ├─ only my edits      → git commit && git push origin B   (one commit, no work branch)
      ├─ only remote edits  → git merge --ff-only origin/B
      └─ both (or a push rejected) → the full flow below:
    git switch -c sync/<user>-<date>          # work branch
    git add -A && git commit                  # local changes
    git merge origin/B                        # bring in everybody else's work
      └─ conflicts? → the user picks per file: mine / theirs / both / edit
    git switch -C B origin/B
    git merge --squash sync/<user>-<date> && git commit
    git push origin B                         # rejected? fetch, rebase, push again
    git branch -D sync/<user>-<date>

Besides ``B``, the only branch BRAIN2 writes is ``main``: it holds just a README saying the repository is a
BRAIN2 backup (see :data:`MAIN_README`). Whatever ``main`` held before is kept on ``brain2-archive/main-<date>``.
``B`` always equals the last synced state, so the working tree between syncs is "B + the user's edits". When the remote has
no branch ``B`` yet, the first sync creates it: from the folder's history if it has one,
otherwise as an orphan branch (a fresh root commit), whatever other branches the remote has.
"""

from __future__ import annotations

import getpass
import re
import tempfile
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from ..gitcli import GitError, git, git_bytes, run

MODULES = ("configs", "calendars", "boards", "echoes", "workflows", "monitor")
MODULE_BRANCHES = {m: f"brain2-{m}/main" for m in MODULES}
SYNC_DIR = "internal-sync"
URL_RE = re.compile(r"^(https?://\S+|git@[^\s:]+:\S+|ssh://\S+|file://\S+)$")

MAIN_README = """# BRAIN2 backup

This repository is used by [BRAIN2](https://github.com/brain2app/app-brain2) to back up and sync its data.

Every vault and module lives on its own branch:

- `brain2-vaults/<vault>/main`: a vault's notes and files
- `brain2-<module>/main`: settings, calendars, boards, echoes, workflows, monitor

The `main` branch only holds this README. Don't add files here: BRAIN2 keeps it this way.
"""
README_DONE_KEY = "brain2.readmemain"  # git config (per folder): the remote whose main already holds MAIN_README

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


class SyncError(Exception):
    status = 400


def slug(text: str, fallback: str = "user") -> str:
    return re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-") or fallback


def branch_for(module: str, name: str | None = None) -> str:
    """Branch a module syncs to: ``branch_for("vaults", "My notes") == "brain2-vaults/my-notes/main"``."""
    if module in ("vaults", "vault"):
        if not name or not name.strip():
            raise ValueError("A vault branch needs the vault name")
        return f"brain2-vaults/{slug(name, 'vault')}/main"
    if module not in MODULE_BRANCHES:
        raise ValueError(f"Unknown sync module: {module}")
    return MODULE_BRANCHES[module]


def branch_slug(branch: str) -> str:
    return slug(branch.replace("/", "-"), "branch")


def module_workdir(home: str | Path, branch: str) -> Path:
    """Dedicated clone of one branch: ``<home>/internal-sync/<branch-slug>/`` (ignored by git, never synced)."""
    base = Path(home) / SYNC_DIR
    base.mkdir(parents=True, exist_ok=True)
    gi = base / ".gitignore"
    if not gi.exists():
        gi.write_text("# BRAIN2: private clones used to sync modules; never synced themselves\n*\n", "utf-8")
    path = base / branch_slug(branch)
    path.mkdir(exist_ok=True)
    return path


def valid_branch(branch: str) -> bool:
    if not branch or branch.startswith(("sync/", "-")) or branch == "HEAD":
        return False
    try:
        run(["git", "check-ref-format", f"refs/heads/{branch}"])
        return True
    except GitError:
        return False


def _lock_for(workdir: Path) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(str(workdir), threading.Lock())


class BranchSync:
    """Sync ``workdir`` with branch ``branch`` of ``url``; git commands run in terminal ``terminal_key``."""

    SIGNS = {"commit", "merge", "rebase", "cherry-pick"}

    def __init__(self, workdir: str | Path, url: str | None, branch: str, terminal_key: str, *,
                 terminals, title: str | None = None, signing=None, label: str = "Sync",
                 gitignore: str | None = None, on_conflicts: Callable[[], None] | None = None,
                 legacy_branch: str | None = None):
        if not valid_branch(branch):
            raise SyncError(f"'{branch}' is not a valid branch name to sync")
        self.root = Path(workdir)
        self.url = url.strip() if url else None
        self.branch = branch
        self.terminal_key = terminal_key
        self.terms = terminals
        self.title = title or f"Sync · {branch}"
        self.signing = signing  # SigningKeys: passphrase-free signed commits
        self.label = label
        self.gitignore = gitignore
        self.on_conflicts = on_conflicts or (lambda: None)
        # Branch an older scheme synced to (vaults: main). Interrupted syncs of that scheme can be aborted back to it.
        self.legacy_branch = legacy_branch if legacy_branch and legacy_branch != branch else None

    # ---------------------------------------------------------------- helpers
    def terminal(self):
        self.root.mkdir(parents=True, exist_ok=True)
        return self.terms.ensure(self.terminal_key, self.title, str(self.root), background=True)

    def _finished(self, result: dict[str, Any]) -> dict[str, Any]:
        """A sync that ended cleanly closes its background terminal. Conflicts and errors keep it (out of sight),
        so the app can still show what happened; one the user opened stays open."""
        if result.get("state") != "conflicts":
            close = getattr(self.terms, "close_background", None)
            if close:
                close(self.terminal_key)
        return result

    def _run(self, term, argv: list[str] | str) -> dict[str, Any]:
        """Run in the terminal; commands that may sign a commit get the keychain passphrase helper."""
        if self.signing and isinstance(argv, list) and argv[:1] == ["git"] and len(argv) > 1 and argv[1] in self.SIGNS:
            argv = ["git", *self.signing.git_args(Path(term.cwd)), *argv[1:]]
        return term.run_wait(argv)

    def _step(self, term, argv: list[str] | str, ok_codes=(0,)) -> dict[str, Any]:
        res = self._run(term, argv)
        if res["code"] not in ok_codes:
            tail = [l for l in res["output"].splitlines() if l.strip() and "b2done" not in l][-6:]
            raise SyncError("\n".join(tail) or f"Command failed (exit {res['code']})")
        return res

    def _git(self, *args: str) -> str:
        return git(self.root, *args, check=False).strip()

    def _has_ref(self, ref: str) -> bool:
        return bool(self._git("rev-parse", "--verify", "--quiet", ref))

    def _merging(self) -> bool:
        return (self.root / ".git" / "MERGE_HEAD").exists()

    def _identity(self) -> str:
        name = self._git("config", "user.name")
        email = self._git("config", "user.email")
        if not name or not email:
            raise SyncError("Git needs your name and email to commit. In the terminal run:\n"
                            'git config --global user.name "Your Name"\n'
                            'git config --global user.email "you@example.com"')
        return name

    def _ensure_gitignore(self) -> None:
        if not self.gitignore:
            return
        lines = [l for l in self.gitignore.splitlines() if l.strip() and not l.startswith("#")]
        gi = self.root / ".gitignore"
        text = gi.read_text("utf-8") if gi.exists() else ""
        if lines and lines[0] not in text.splitlines():
            gi.write_text(text.rstrip("\n") + ("\n" if text else "") + self.gitignore.lstrip("\n"), "utf-8")

    # ---------------------------------------------------------------- config
    def validate(self, url: str | None = None) -> dict[str, Any]:
        return self._finished(self._validate(url))

    def _validate(self, url: str | None = None) -> dict[str, Any]:
        """Check the URL in the visible terminal (so credential prompts show). Any branch layout is fine."""
        url = (url if url is not None else self.url or "").strip()
        if not URL_RE.match(url):
            raise SyncError("Enter a Git repository URL (https://… or git@…)")
        term = self.terminal()
        try:
            res = term.run_wait(["git", "ls-remote", "--heads", url], timeout=90)
        except TimeoutError:
            raise SyncError("The repository check did not finish — see the terminal.") from None
        if res["code"] != 0:
            raise SyncError("Could not reach the repository — check the URL and your access (see the terminal).")
        # Not anchored to the line start: some shells (dash) print their prompt on the same line.
        heads = re.findall(r"\b[0-9a-f]{40}\s+refs/heads/(\S+)", res["output"])
        return {"ok": True, "empty": not heads, "branch": self.branch, "branch_exists": self.branch in heads,
                "branches": heads[:50], "terminal_id": term.id}

    # ---------------------------------------------------------------- status
    def conflicts(self) -> list[dict[str, Any]]:
        files = []
        for line in git(self.root, "status", "--porcelain", check=False).splitlines():
            code, path = line[:2], line[3:]
            if code in ("UU", "AA", "DU", "UD", "AU", "UA", "DD"):
                files.append({"path": path.strip('"'), "code": code,
                              "mine_deleted": code[0] == "D", "theirs_deleted": code[1] == "D"})
        return files

    def status(self) -> dict[str, Any]:
        out: dict[str, Any] = {"url": self.url, "sync_branch": self.branch,
                               "is_repo": (self.root / ".git").exists(), "state": "idle",
                               "conflicts": [], "branch": None, "changes": 0, "last_sync": None}
        if not out["is_repo"]:
            return out
        out["branch"] = self._git("branch", "--show-current") or None
        out["changes"] = len([l for l in git(self.root, "status", "--porcelain", check=False).splitlines() if l])
        if self._merging():
            out["state"] = "conflicts"
            out["conflicts"] = self.conflicts()
        out["last_sync"] = self._git("log", "-1", "--format=%cI", f"refs/heads/{self.branch}") or None
        return out

    # ---------------------------------------------------------------- sync
    def sync(self) -> dict[str, Any]:
        lock = _lock_for(self.root)
        if not lock.acquire(blocking=False):
            raise SyncError("A sync of this folder is already running")
        try:
            return self._finished(self._sync())
        finally:
            lock.release()

    def _fetch(self, term) -> bool:
        """Fetch only the synced branch; False when the remote doesn't have it (yet)."""
        b = self.branch
        res = self._run(term, ["git", "fetch", "origin", f"+refs/heads/{b}:refs/remotes/origin/{b}"])
        if res["code"] == 0:
            return True
        # The fetch fails both when the branch is missing and when the remote can't be reached:
        # only then ask which one it was (git's messages are translated, its exit codes are not).
        res = self._run(term, ["git", "ls-remote", "--exit-code", "--heads", "origin", f"refs/heads/{b}"])
        if res["code"] == 2:  # reachable, no such branch
            if self._has_ref(f"refs/remotes/origin/{b}"):
                self._step(term, ["git", "update-ref", "-d", f"refs/remotes/origin/{b}"])
            return False
        raise SyncError("Could not reach the repository — check the URL and your access (see the terminal).")

    def _rev(self, ref: str) -> str:
        return self._git("rev-parse", "-q", "--verify", f"{ref}^{{commit}}")

    def _is_ancestor(self, a: str, b: str) -> bool:
        try:
            run(["git", "merge-base", "--is-ancestor", a, b], self.root)
            return True
        except GitError:
            return False

    def _push(self, term) -> bool:
        b = self.branch
        return term.run_wait(["git", "push", "origin", f"{b}:refs/heads/{b}"])["code"] == 0

    def _quick(self, term, user: str, stamp: str) -> dict[str, Any] | None:
        """The common cases without a work branch (see the module docstring); None: take the full flow."""
        b = self.branch
        head, remote = self._rev("HEAD"), self._rev(f"refs/remotes/origin/{b}")
        if not head or not remote:
            return None
        self._step(term, ["git", "add", "-A"])
        edits = self._run(term, ["git", "diff", "--cached", "--quiet"])["code"] != 0
        if head == remote and not edits:
            return {"state": "synced", "pushed": False, "incoming": False, "terminal_id": term.id}
        if head != remote and self._is_ancestor(head, remote):  # only the remote moved
            if edits:
                return None
            self._step(term, ["git", "merge", "-q", "--ff-only", f"origin/{b}"])
            return {"state": "synced", "pushed": False, "incoming": True, "from": head, "terminal_id": term.id}
        if head == remote or self._is_ancestor(remote, head):  # only I moved (or an earlier push failed)
            if edits:
                self._step(term, ["git", "commit", "-q", "-m", f"{self.label}: {user} {stamp}"])
            if self._push(term):
                return {"state": "synced", "pushed": True, "incoming": False, "terminal_id": term.id}
            # Somebody pushed in the meantime: bring their work in with the full flow.
            if not self._fetch(term):
                raise SyncError(f"The branch {b} disappeared from the remote while syncing. Sync again.")
        return None

    # ---------------------------------------------------------------- main = README only
    def _ensure_main_readme(self, term) -> None:
        """Make the remote's ``main`` hold only :data:`MAIN_README` (once per folder and remote). Never fails the sync."""
        if self.branch == "main" or self._git("config", README_DONE_KEY) == self.url:
            return
        try:
            res = self._run(term, ["git", "ls-remote", "--exit-code", "--heads", "origin", "refs/heads/main"])
            if res["code"] not in (0, 2):
                return
            parent = None
            if res["code"] == 0:
                self._step(term, ["git", "fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"])
                parent = self._rev("refs/remotes/origin/main")
            blob = run(["git", "hash-object", "-w", "--stdin"], self.root, input=MAIN_README).strip()
            tree = run(["git", "mktree"], self.root, input=f"100644 blob {blob}\tREADME.md\n").strip()
            if parent and self._git("rev-parse", f"{parent}^{{tree}}") == tree:
                self._git("config", README_DONE_KEY, self.url or "")
                return
            if parent:
                # Keep what main held (e.g. vaults synced before each vault had its own branch).
                archive = f"brain2-archive/main-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
                self._step(term, ["git", "push", "origin", f"{parent}:refs/heads/{archive}"])
            msg = "BRAIN2 backup: main only holds the README"
            args = ["commit-tree", tree, *(["-p", parent] if parent else []), "-m", msg]
            sign = self.signing.git_args(self.root) if self.signing else []
            try:
                commit = git(self.root, *sign, *args).strip()
            except GitError:
                commit = git(self.root, *args, "--no-gpg-sign").strip()
            if self._run(term, ["git", "push", "origin", f"{commit}:refs/heads/main"])["code"] == 0:
                self._git("config", README_DONE_KEY, self.url or "")
        except (GitError, SyncError, OSError):
            return  # tried again on the next sync
        finally:
            # Nothing else here uses origin/main: don't keep a stale copy of it around.
            if self._has_ref("refs/remotes/origin/main"):
                self._git("update-ref", "-d", "refs/remotes/origin/main")

    def _sync(self) -> dict[str, Any]:
        if not self.url:
            raise SyncError("Connect a Git repository first")
        b, root = self.branch, self.root
        term = self.terminal()
        self._step(term, ["cd", str(root)])
        if self._merging():
            return {"state": "conflicts", "conflicts": self.conflicts(), "terminal_id": term.id}

        if not (root / ".git").exists():
            self._step(term, ["git", "init", "-b", b])
        remotes = self._git("remote").split()
        if "origin" not in remotes:
            self._step(term, ["git", "remote", "add", "origin", self.url])
        elif self._git("remote", "get-url", "origin") != self.url:
            self._step(term, ["git", "remote", "set-url", "origin", self.url])
        self._ensure_gitignore()
        user = self._identity()

        has_remote = self._fetch(term)
        self._ensure_main_readme(term)
        start = self._rev("HEAD") or None
        unborn = not start
        current = self._git("branch", "--show-current")

        if unborn:
            if current != b:
                self._step(term, ["git", "symbolic-ref", "HEAD", f"refs/heads/{b}"])
                current = b
            if has_remote:
                # First sync of an existing folder with a populated branch: adopt the remote history
                # without touching local files, then restore remote files that don't exist locally.
                self._step(term, ["git", "reset", "-q", f"origin/{b}"])
                missing = [l for l in git(root, "ls-files", "--deleted", check=False).splitlines() if l]
                for i in range(0, len(missing), 200):
                    self._step(term, ["git", "checkout", "--", *missing[i:i + 200]])
        elif current != b and not current.startswith("sync/"):
            if self._has_ref(f"refs/heads/{b}"):
                raise SyncError(f"The folder is on {f'branch {current!r}' if current else 'a detached HEAD'}. "
                                f"Switch back to {b} to sync.")
            # First sync on this branch: start it from the folder's current history; other branches stay as they are.
            self._step(term, ["git", "switch", "-q", "-c", b])
            current = b

        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        if has_remote and current == b and not unborn:
            quick = self._quick(term, user, stamp)
            if quick:
                return quick
        if current.startswith("sync/"):
            work = current  # resume an interrupted sync
        else:
            work = self._new_work_branch(f"sync/{slug(user or getpass.getuser())}-{stamp}")
            self._step(term, ["git", "checkout", "-q", "-b", work])
        self._step(term, ["git", "add", "-A"])
        if self._git("status", "--porcelain"):
            self._step(term, ["git", "commit", "-q", "-m", f"{self.label}: {user} {stamp}"])

        if not has_remote:
            # The remote has no such branch: ours becomes it (an orphan branch when the folder had no history).
            if not self._has_ref("HEAD"):
                self._step(term, ["git", "commit", "-q", "--allow-empty", "-m", f"Initial {self.label.lower()}"])
            self._step(term, ["git", "branch", "-M", b])
            self._step(term, ["git", "push", "-u", "origin", f"{b}:refs/heads/{b}"])
            return {"state": "synced", "pushed": True, "created": True, "incoming": False, "terminal_id": term.id}

        res = self._run(term, ["git", "merge", "--no-edit", "--allow-unrelated-histories", f"origin/{b}"])
        if res["code"] != 0:
            conflicts = self.conflicts()
            if conflicts:
                self.on_conflicts()
                return {"state": "conflicts", "conflicts": conflicts, "terminal_id": term.id, "branch": work}
            raise SyncError("Merging the remote changes failed — see the terminal.")
        result = self._finish(term, work, user, stamp)
        if start and not current.startswith("sync/"):
            result["from"] = start  # what the folder looked like before: the vault re-indexes only the difference
        return result

    def _new_work_branch(self, name: str) -> str:
        """A work branch name that does not exist yet (two syncs can start within the same second)."""
        candidate, n = name, 1
        while self._has_ref(f"refs/heads/{candidate}"):
            n += 1
            candidate = f"{name}-{n}"
        return candidate

    def _finish(self, term, work: str, user: str, stamp: str) -> dict[str, Any]:
        b = self.branch
        # The work branch already contains origin/B (merged) and every local commit, so B restarts from
        # origin/B and receives the whole difference as one squashed commit.
        self._step(term, ["git", "switch", "-q", "-C", b, f"origin/{b}"])
        self._step(term, ["git", "merge", "--squash", work])
        pushed = False
        if self._git("diff", "--cached", "--name-only"):
            self._step(term, ["git", "commit", "-q", "-m", f"{self.label}: {user} {stamp}"])
            res = term.run_wait(["git", "push", "origin", f"{b}:refs/heads/{b}"])
            if res["code"] != 0:
                # Somebody pushed in the meantime: integrate once more and retry.
                if not self._fetch(term):
                    raise SyncError(f"The branch {b} disappeared from the remote while syncing. Sync again.")
                merge = self._run(term, ["git", "rebase", f"origin/{b}"])
                if merge["code"] != 0:
                    term.run_wait(["git", "rebase", "--abort"])
                    # B now holds the squashed commit (same tree as the work branch), so the work
                    # branch is redundant: drop it so the next sync starts clean.
                    term.run_wait(["git", "branch", "-D", work])
                    raise SyncError("The remote changed while syncing and the changes overlap. Sync again.")
                self._step(term, ["git", "push", "origin", f"{b}:refs/heads/{b}"])
            pushed = True
        self._step(term, ["git", "branch", "-D", work])
        return {"state": "synced", "pushed": pushed, "terminal_id": term.id}

    # ---------------------------------------------------------------- conflicts
    def resolve(self, choices: dict[str, str]) -> dict[str, Any]:
        return self._finished(self._resolve(choices))

    def _resolve(self, choices: dict[str, str]) -> dict[str, Any]:
        """Resolve conflicts: choice per path is mine | theirs | both | manual (already edited)."""
        root = self.root
        term = self.terminal()
        if not self._merging():
            raise SyncError("There is no sync waiting for conflict resolution")
        self._step(term, ["cd", str(root)])
        conflicts = {c["path"]: c for c in self.conflicts()}
        for path, choice in choices.items():
            c = conflicts.get(path)
            if not c:
                continue
            if choice == "mine":
                if c["mine_deleted"]:
                    self._step(term, ["git", "rm", "-q", "--", path])
                else:
                    self._step(term, ["git", "checkout", "--ours", "--", path])
                    self._step(term, ["git", "add", "--", path])
            elif choice == "theirs":
                if c["theirs_deleted"]:
                    self._step(term, ["git", "rm", "-q", "--", path])
                else:
                    self._step(term, ["git", "checkout", "--theirs", "--", path])
                    self._step(term, ["git", "add", "--", path])
            elif choice == "both":
                if c["mine_deleted"] or c["theirs_deleted"]:
                    side = "--theirs" if c["mine_deleted"] else "--ours"
                    self._step(term, ["git", "checkout", side, "--", path])
                else:
                    (root / path).write_bytes(self._union(path))
                self._step(term, ["git", "add", "--", path])
            elif choice == "manual":
                text = (root / path).read_text("utf-8", "replace") if (root / path).exists() else ""
                if re.search(r"^<<<<<<< ", text, re.M):
                    raise SyncError(f"{path} still contains conflict markers (<<<<<<<)")
                self._step(term, ["git", "add", "-A", "--", path])
            else:
                raise SyncError(f"Unknown choice for {path}: {choice}")
        remaining = self.conflicts()
        if remaining:
            return {"state": "conflicts", "conflicts": remaining, "terminal_id": term.id}
        merged = self._git("rev-parse", "-q", "--verify", "MERGE_HEAD")
        target = self._git("rev-parse", "-q", "--verify", f"refs/remotes/origin/{self.branch}")
        self._step(term, ["git", "commit", "--no-edit", "-q"])
        work = self._git("branch", "--show-current")
        if not work.startswith("sync/"):
            raise SyncError(f"Expected a sync/… work branch, found {work or 'a detached HEAD'} — see the terminal.")
        with _lock_for(root):
            if not target or merged != target:
                # The merge came from another branch (a sync of an older scheme interrupted by conflicts):
                # carry on with a regular sync of this branch, which resumes the work branch.
                return self._sync()
            user = self._identity()
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            return self._finish(term, work, user, stamp)

    def _union(self, path: str) -> bytes:
        """Keep both sides: a line-union 3-way merge (no conflict markers)."""
        with tempfile.TemporaryDirectory() as tmp:
            names = []
            for stage, label in ((2, "ours"), (1, "base"), (3, "theirs")):
                target = Path(tmp) / label
                try:
                    target.write_bytes(git_bytes(self.root, "show", f":{stage}:{path}"))
                except GitError:
                    target.write_bytes(b"")
                names.append(str(target))
            try:
                return run(["git", "merge-file", "-p", "--union", *names], check=False).encode("utf-8")
            except GitError:
                return Path(names[0]).read_bytes()

    def abort(self) -> dict[str, Any]:
        return self._finished(self._abort())

    def _abort(self) -> dict[str, Any]:
        """Cancel a sync with conflicts and put the folder back to "B + my edits"."""
        b = self.branch
        term = self.terminal()
        if not (self.root / ".git").exists():
            return {"state": "idle", "terminal_id": term.id}
        self._step(term, ["cd", str(self.root)])
        work = self._git("branch", "--show-current")
        if self._merging():
            self._step(term, ["git", "merge", "--abort"])
        base = b if self._has_ref(f"refs/heads/{b}") else self.legacy_branch
        if work.startswith("sync/") and base and self._has_ref(f"refs/heads/{base}"):
            self._step(term, ["git", "reset", "-q", "--soft", base])
            self._step(term, ["git", "switch", "-q", base])
            self._step(term, ["git", "branch", "-D", work])
            self._step(term, ["git", "reset", "-q"])
        return {"state": "idle", "terminal_id": term.id}
