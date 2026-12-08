"""Sync a vault with a git repository (shared by one or more people).

The git flow lives in :class:`brain2.sync.branchsync.BranchSync` (shared with the other modules);
this wrapper maps a vault to its folder, remote URL, branch and terminal, and keeps the vault
index and the UI up to date around each sync.
"""

from __future__ import annotations

import functools
from typing import Any

from ..sync.branchsync import BranchSync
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


class VaultGitSync:
    BRANCH = "main"  # the branch vaults sync to (wave 4 moves each vault to brain2-vaults/<vault>/main)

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

    def branch(self, vault_id: str) -> str:
        return self.BRANCH

    def core(self, vault_id: str, url: str | None = None) -> BranchSync:
        v = self.vaults.get_vault(vault_id)
        return BranchSync(self.vaults.root(vault_id), url if url is not None else self.remote_url(vault_id),
                          self.branch(vault_id), f"vault:{vault_id}", terminals=self.terms,
                          title=f"Sync · {v['name']}", signing=self.signing, label="Vault sync",
                          gitignore=GITIGNORE_BLOCK,
                          on_conflicts=lambda: self.publish({"type": "vault.sync", "vault_id": vault_id}))

    def _terminal(self, vault_id: str):
        return self.core(vault_id).terminal()

    @_vault_errors
    def validate(self, vault_id: str, url: str) -> dict[str, Any]:
        """Check the URL in the vault's terminal (so credential prompts are visible). Any branch layout is fine."""
        return self.core(vault_id, url).validate(url)

    def attach(self, vault_id: str, url: str | None) -> dict[str, Any]:
        v = self.vaults.get_vault(vault_id)
        connections = dict(v.get("connections") or {})
        result: dict[str, Any] = {"ok": True}
        if url:
            result = self.validate(vault_id, url)
            connections["git"] = [url.strip()]
        else:
            connections.pop("git", None)
        self.vaults.update_vault(vault_id, connections=connections)
        self.publish({"type": "vaults.changed"})
        return result

    # ---------------------------------------------------------------- status
    @_vault_errors
    def status(self, vault_id: str) -> dict[str, Any]:
        return self.core(vault_id).status()

    # ---------------------------------------------------------------- sync
    @_vault_errors
    def sync(self, vault_id: str) -> dict[str, Any]:
        if not self.remote_url(vault_id):
            raise SyncError("Attach a git repository to this vault first (Settings → Vault settings)")
        try:
            return self._done(vault_id, self.core(vault_id).sync())
        finally:
            self.publish({"type": "vault.sync", "vault_id": vault_id})

    def _done(self, vault_id: str, result: dict[str, Any]) -> dict[str, Any]:
        if result.get("state") == "synced":
            self.vaults.index_vault(vault_id)
            self.publish({"type": "vault.changed", "vault_id": vault_id, "paths": [], "origin": "sync"})
        return result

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
        """Cancel a sync with conflicts and put the vault back to "main + my edits"."""
        try:
            return self.core(vault_id).abort()
        finally:
            self.publish({"type": "vault.sync", "vault_id": vault_id})
