"""Sync a vault with a git repository (shared by one or more people).

The git flow lives in :class:`brain2.sync.branchsync.BranchSync` (shared with the other modules);
this wrapper maps a vault to its folder, remote URL, branch and terminal, and keeps the vault
index and the UI up to date around each sync.

Each vault syncs to its own branch ``brain2-vaults/<slug>/main`` so several vaults can share
one repository. The branch is chosen once (from the vault name, unique among the vaults that use
the same repository) and stored in ``vault.connections["git_branch"]``, so renaming the vault
never moves it. Vaults synced before wave 4 used ``main``: their first sync on the new scheme
creates the vault branch from the current content and history; ``main`` is left untouched,
locally and on the remote.
"""

from __future__ import annotations

import functools
import re
from datetime import datetime, timezone
from typing import Any

from ..gitcli import git
from ..sync.branchsync import BranchSync, branch_for, slug, valid_branch
from ..sync.branchsync import SyncError as BranchSyncError
from ..terminals import TerminalManager
from .service import VaultError, VaultService

GITIGNORE_BLOCK = """
# BRAIN2: local index and trash are rebuilt on every machine
.brain2/*
!.brain2/icons.json
.DS_Store
"""


class SyncError(VaultError, BranchSyncError):
    status = 400


def _vault_errors(fn):
    """Core sync errors surface as vault errors (same HTTP handling as before)."""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except SyncError:
            raise
        except BranchSyncError as e:
            raise SyncError(str(e)) from None

    return wrapper


BRANCH_KEY = "git_branch"  # vault.connections key holding the vault's sync branch (a one-item list)
LAST_SYNC_KEY = "brain2.lastsync"  # vault repo config (local, never pushed): when the last sync finished
LEGACY_BRANCH = "main"  # the branch vaults synced to before wave 4


def _is_local(url: str) -> bool:
    """A path or ``file://`` URL: there ``x`` and ``x.git`` are different folders."""
    if url.startswith("file:") or re.match(r"^[A-Za-z]:[\\/]", url):
        return True
    # scp-like "user@host:path" and "scheme://" are remote; anything else is a path.
    return "://" not in url and not re.match(r"^[^/\\]+:", url)


def _same_repo(a: str | None, b: str | None) -> bool:
    """Same repository, ignoring a trailing slash and, on remote hosts, a trailing ``.git``."""

    def norm(u: str | None) -> str:
        u = (u or "").strip().rstrip("/")
        return u[:-4] if u.endswith(".git") and not _is_local(u) else u

    return bool(a and b) and norm(a) == norm(b)


class VaultGitSync:
    def __init__(self, vaults: VaultService, terminals: TerminalManager, publish=None, signing=None):
        self.vaults = vaults
        self.signing = signing  # SigningKeys: passphrase-free signed commits
        self.terms = terminals
        self.publish = publish or (lambda ev: None)

    # ---------------------------------------------------------------- config
    def remote_url(self, vault_id: str) -> str | None:
        v = self.vaults.get_vault(vault_id)
        urls = (v.get("connections") or {}).get("git") or []
        return urls[0] if urls else None

    @staticmethod
    def stored_branch(vault: dict[str, Any]) -> str | None:
        found = (vault.get("connections") or {}).get(BRANCH_KEY) or []
        return found[0] if found and valid_branch(found[0]) else None

    def taken_branches(self, vault: dict[str, Any], url: str | None) -> dict[str, str]:
        """Branches other local vaults already sync to on ``url``'s repository: branch -> vault name."""
        out: dict[str, str] = {}
        for o in self.vaults.list_vaults():
            other_url = ((o.get("connections") or {}).get("git") or [None])[0]
            b = self.stored_branch(o)
            if o["id"] != vault["id"] and b and _same_repo(url, other_url):
                out.setdefault(b, o["name"])
        return out

    def _new_branch(self, vault: dict[str, Any], url: str | None) -> str:
        """``brain2-vaults/<slug>/main``, unique among the other vaults syncing to the same repository."""
        taken = self.taken_branches(vault, url)
        base = slug(vault["name"], "vault")
        candidate, n = branch_for("vaults", base), 2
        while candidate in taken:
            candidate, n = branch_for("vaults", f"{base}-{n}"), n + 1
        return candidate

    def branch(self, vault_id: str) -> str:
        v = self.vaults.get_vault(vault_id)
        return self.stored_branch(v) or self._new_branch(v, self.remote_url(vault_id))

    def ensure_branch(self, vault_id: str, url: str | None = None) -> str:
        """Store the vault's branch the first time it's needed (only adds ``git_branch`` to its connections)."""
        v = self.vaults.get_vault(vault_id)
        found = self.stored_branch(v)
        if found:
            return found
        branch = self._new_branch(v, url or self.remote_url(vault_id))
        self.vaults.update_vault(vault_id, connections={**(v.get("connections") or {}), BRANCH_KEY: [branch]})
        return branch

    def migrate(self) -> list[str]:
        """Give every vault already attached to a repository its branch (startup; idempotent)."""
        done = []
        for v in self.vaults.list_vaults():
            if ((v.get("connections") or {}).get("git") or []) and not self.stored_branch(v):
                try:
                    self.ensure_branch(v["id"])
                    done.append(v["id"])
                except Exception:  # noqa: BLE001 - one broken vault must not stop the app
                    continue
        return done

    def core(self, vault_id: str, url: str | None = None) -> BranchSync:
        v = self.vaults.get_vault(vault_id)
        return BranchSync(self.vaults.root(vault_id), url if url is not None else self.remote_url(vault_id),
                          self.branch(vault_id), f"vault:{vault_id}", terminals=self.terms,
                          title=f"Sync · {v['name']}", signing=self.signing, label="Vault sync",
                          gitignore=GITIGNORE_BLOCK, legacy_branch=LEGACY_BRANCH,
                          on_conflicts=lambda: self.publish({"type": "vault.sync", "vault_id": vault_id}))

    def _terminal(self, vault_id: str):
        return self.core(vault_id).terminal()

    def warm(self, vault_id: str) -> dict[str, Any]:
        """Start the vault's sync terminal ahead of time: a shell can take seconds to start, so the
        first sync after opening the vault doesn't wait for it."""
        if not self.remote_url(vault_id):
            return {"warm": False}
        v = self.vaults.get_vault(vault_id)
        term = self.terms.ensure(f"vault:{vault_id}", f"Sync · {v['name']}", str(self.vaults.root(vault_id)),
                                 background=True)
        return {"warm": True, "terminal_id": term.id}

    @_vault_errors
    def validate(self, vault_id: str, url: str) -> dict[str, Any]:
        """Check the URL in the vault's terminal (so credential prompts are visible). Any branch layout is fine."""
        return self.core(vault_id, url).validate(url)

    def attach(self, vault_id: str, url: str | None, branch: str | None = None) -> dict[str, Any]:
        """Set, change (``url``) or detach (``None``) the vault's repository. Detaching keeps files and history.

        ``branch`` optionally picks the branch (e.g. the one a teammate's copy of this vault already uses).
        """
        v = self.vaults.get_vault(vault_id)
        connections = dict(v.get("connections") or {})
        previous = ((connections.get("git") or [None])[0])
        result: dict[str, Any] = {"ok": True}
        if url:
            url = url.strip()
            if branch is not None:
                branch = branch.strip()
                if not valid_branch(branch) or branch == LEGACY_BRANCH:
                    raise SyncError(f"'{branch}' can't be used as the vault's sync branch")
            # Two local vaults on one branch of one repository would merge into each other.
            taken = self.taken_branches(v, url)
            if branch and branch in taken:
                raise SyncError(f"{branch} is already used by the vault “{taken[branch]}” on this computer. "
                                "Each vault needs its own branch.")
            result = self.validate(vault_id, url)
            connections["git"] = [url]
            stored = self.stored_branch(v)
            if branch:
                connections[BRANCH_KEY] = [branch]
            elif not stored or stored in taken:
                # First connection, or the vault's branch already belongs to another local vault on the
                # new repository (a re-attach or a repository change): give it a branch of its own.
                connections[BRANCH_KEY] = [self._new_branch(v, url)]
                if stored:
                    result["previous_branch"] = stored
            result["branch"] = connections[BRANCH_KEY][0]
            result["used_branches"] = sorted(taken)
            result["branch_exists"] = result["branch"] in (result.get("branches") or [])
            result["changed"] = bool(previous) and not _same_repo(previous, url)
        else:
            connections.pop("git", None)  # the branch stays: re-attaching later continues on it
            result["detached"] = bool(previous)
        self.vaults.update_vault(vault_id, connections=connections)
        self.publish({"type": "vaults.changed"})
        return result

    # ---------------------------------------------------------------- status
    @_vault_errors
    def status(self, vault_id: str) -> dict[str, Any]:
        out = self.core(vault_id).status()
        root = self.vaults.root(vault_id)
        has = lambda ref: bool(git(root, "rev-parse", "--verify", "--quiet", ref, check=False).strip())  # noqa: E731
        current = out.get("branch") or ""
        legacy = out["is_repo"] and has(f"refs/heads/{LEGACY_BRANCH}")
        # The vault still lives on the old "main" scheme: its next sync creates the vault branch.
        out["migration_pending"] = bool(out["is_repo"] and not has(f"refs/heads/{out['sync_branch']}")
                                        and (legacy or current.startswith("sync/")))
        out["interrupted"] = current.startswith("sync/") and out["state"] != "conflicts"
        out["legacy_last_sync"] = (git(root, "log", "-1", "--format=%cI", f"refs/heads/{LEGACY_BRANCH}",
                                       check=False).strip() or None) if out["migration_pending"] and legacy else None
        # When the last sync finished (a sync with nothing to do makes no commit, so the commit time is older).
        if out["is_repo"]:
            out["last_sync"] = git(root, "config", "--get", LAST_SYNC_KEY, check=False).strip() or out["last_sync"]
        return out

    # ---------------------------------------------------------------- sync
    @_vault_errors
    def sync(self, vault_id: str) -> dict[str, Any]:
        if not self.remote_url(vault_id):
            raise SyncError("Connect a Git repository to this vault first (Settings → Vaults)")
        self.ensure_branch(vault_id)
        try:
            return self._done(vault_id, self.core(vault_id).sync())
        finally:
            self.publish({"type": "vault.sync", "vault_id": vault_id})

    def _done(self, vault_id: str, result: dict[str, Any]) -> dict[str, Any]:
        if result.get("state") == "synced":
            stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
            git(self.vaults.root(vault_id), "config", LAST_SYNC_KEY, stamp, check=False)
            result["last_sync"] = stamp
        if result.get("state") != "synced" or result.get("incoming") is False:
            return result  # nothing came in: the index already has every local edit
        paths = self._changed_since(vault_id, result.get("from"))
        if paths is None:
            self.vaults.index_vault(vault_id)
            paths = []
        else:
            for rel in paths:
                self.vaults.index_path(vault_id, rel)
        self.publish({"type": "vault.changed", "vault_id": vault_id, "paths": paths, "origin": "sync"})
        return result

    MAX_INCREMENTAL = 300

    def _changed_since(self, vault_id: str, start: str | None) -> list[str] | None:
        """Files the sync changed (to re-index just those); None: re-index the whole vault."""
        if not start:
            return None
        root = self.vaults.root(vault_id)
        try:
            out = git(root, "diff", "--name-only", "--no-renames", "-z", start, "HEAD")
        except Exception:  # noqa: BLE001 - any doubt: index everything
            return None
        paths = [p for p in out.split("\0") if p]
        if len(paths) > self.MAX_INCREMENTAL:
            return None
        # New or removed folders: the full pass rebuilds the folder list.
        known = {r["path"] for r in self.vaults.db.query("SELECT path FROM folders WHERE vault_id = ?", (vault_id,))}
        for rel in paths:
            folder = rel.rsplit("/", 1)[0] if "/" in rel else ""
            if folder not in known or not (root / folder).is_dir():
                return None
        return paths

    # ---------------------------------------------------------------- conflicts
    @_vault_errors
    def resolve(self, vault_id: str, choices: dict[str, str]) -> dict[str, Any]:
        """Resolve conflicts: choice per path is mine | theirs | both | manual (already edited)."""
        try:
            return self._done(vault_id, self.core(vault_id).resolve(choices))
        finally:
            self.publish({"type": "vault.sync", "vault_id": vault_id})

    @_vault_errors
    def abort(self, vault_id: str) -> dict[str, Any]:
        """Cancel a sync with conflicts and put the vault back to "its branch + my edits"."""
        try:
            return self.core(vault_id).abort()
        finally:
            self.publish({"type": "vault.sync", "vault_id": vault_id})
