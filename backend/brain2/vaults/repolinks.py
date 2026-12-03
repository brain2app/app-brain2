"""Repos shown in a vault's file explorer.

A vault lists any of the repos cloned in BRAIN2 below its own files (``connections.repos``,
ordered). Nothing is linked or copied into the vault folder, so the vault's git sync never
sees the repos. The explorer reads each repo's working tree and moves files between the
vault and the repos (or between repos).
"""

from __future__ import annotations

import os
import posixpath
import shutil
from pathlib import Path
from typing import Any

from ..gitcli import GitError, git
from ..repos.service import RepoError, RepoService
from .service import Conflict, NotFound, VaultError, VaultService, check_name, norm_rel

MAX_ENTRIES = 50_000
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", ".DS_Store"}


class VaultRepos:
    def __init__(self, vaults: VaultService, repos: RepoService, publish=None):
        self.vaults = vaults
        self.repos = repos
        self.publish = publish or (lambda ev: None)

    # ------------------------------------------------------------ which repos
    def ids(self, vault_id: str) -> list[str]:
        return list((self.vaults.get_vault(vault_id).get("connections") or {}).get("repos") or [])

    def set_ids(self, vault_id: str, repo_ids: list[str]) -> list[str]:
        known = {r["id"] for r in self.repos.list_repos(status=False)}
        out: list[str] = []
        for rid in repo_ids:
            if rid not in known:
                raise NotFound(f"Repo {rid} not found")
            if rid not in out:
                out.append(rid)
        connections = dict(self.vaults.get_vault(vault_id).get("connections") or {})
        if out:
            connections["repos"] = out
        else:
            connections.pop("repos", None)
        self.vaults.update_vault(vault_id, connections=connections)
        return out

    # ------------------------------------------------------------ working tree
    def _root(self, vault_id: str, repo_id: str) -> Path:
        if repo_id not in self.ids(vault_id):
            raise NotFound("This repo is not shown in the vault")
        try:
            p = self.repos.path(repo_id)
        except RepoError as e:
            raise NotFound(str(e)) from e
        if not p.is_dir():
            raise NotFound(f"Repo folder is missing: {p}")
        return p

    def tree(self, vault_id: str, repo_id: str) -> dict[str, Any]:
        """The repo's working tree (tracked + untracked, minus .gitignored), as explorer nodes."""
        root = self._root(vault_id, repo_id)
        files, dirs = self._entries(root)
        nodes: dict[str, dict] = {"": {"type": "folder", "path": "", "name": root.name, "children": []}}
        for d in sorted(dirs):
            parent = posixpath.dirname(d)
            node = {"type": "folder", "path": d, "name": posixpath.basename(d), "children": []}
            nodes[d] = node
            nodes.get(parent, nodes[""])["children"].append(node)
        for f in sorted(files):
            name = posixpath.basename(f)
            ext = name.rsplit(".", 1)[1].lower() if "." in name[1:] else ""
            nodes.get(posixpath.dirname(f), nodes[""])["children"].append(
                {"type": "file", "path": f, "name": name, "ext": ext,
                 "kind": "markdown" if ext in ("md", "markdown") else "other"})
        return {**nodes[""], "truncated": len(files) >= MAX_ENTRIES}

    def _entries(self, root: Path) -> tuple[list[str], set[str]]:
        files: list[str] = []
        try:
            out = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", timeout=30)
            seen = set()
            for f in out.split("\0"):
                if f and f not in seen and (root / f).exists():
                    seen.add(f)
                    files.append(f)
                    if len(files) >= MAX_ENTRIES:
                        break
        except (GitError, OSError):
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
                rel = Path(dirpath).relative_to(root).as_posix()
                for name in filenames:
                    files.append(name if rel == "." else f"{rel}/{name}")
                if len(files) >= MAX_ENTRIES:
                    break
        dirs: set[str] = set()
        for f in files:
            d = posixpath.dirname(f)
            while d and d not in dirs:
                dirs.add(d)
                d = posixpath.dirname(d)
        # Empty folders (git does not list them).
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
            rel = Path(dirpath).relative_to(root).as_posix()
            if rel != "." and not dirnames and not filenames:
                dirs.add(rel)
            if len(dirs) > MAX_ENTRIES:
                break
        return files, dirs

    # ------------------------------------------------------------ moving files
    def _side(self, vault_id: str, repo_id: str | None) -> Path:
        return self._root(vault_id, repo_id) if repo_id else self.vaults.root(vault_id)

    def transfer(self, vault_id: str, paths: list[str], src_repo: str | None, dst_repo: str | None,
                 folder: str = "") -> dict[str, Any]:
        """Move files/folders between the vault and its repos (or between two repos)."""
        if src_repo is None and dst_repo is None:
            raise VaultError("Use the vault move for moves inside the vault")
        src_root, dst_root = self._side(vault_id, src_repo), self._side(vault_id, dst_repo)
        folder = norm_rel(folder)
        dst_dir = dst_root / folder if folder else dst_root
        if not dst_dir.is_dir():
            raise NotFound(f"No such folder: {folder or '/'}")
        moved: list[dict[str, str]] = []
        rels = [norm_rel(p) for p in paths if norm_rel(p)]
        # A folder and something inside it: move the folder only.
        rels = [r for r in rels if not any(r != o and r.startswith(o + "/") for o in rels)]
        for rel in rels:
            if {".git", ".brain2"} & set(rel.split("/")):
                raise VaultError("Git and BRAIN2 internals can't be moved")
            sp = src_root / rel
            if not sp.exists():
                raise NotFound(f"No such file or folder: {rel}")
            name = posixpath.basename(rel)
            if dst_repo is None:
                check_name(name)  # the vault hides dotfiles
            dst_rel = f"{folder}/{name}" if folder else name
            dp = dst_root / dst_rel
            if src_root == dst_root and (dst_rel == rel or (dst_rel + "/").startswith(rel + "/")):
                if dst_rel == rel:
                    continue
                raise VaultError("Cannot move a folder into itself")
            if dp.exists():
                raise Conflict(f"'{dst_rel}' already exists there")
            shutil.move(str(sp), str(dp))
            moved.append({"from": rel, "to": dst_rel})
        if not moved:
            return {"moved": []}
        if src_repo is None:
            for m in moved:
                self.vaults.remove_path(vault_id, m["from"])
        if dst_repo is None:
            for m in moved:
                self.vaults.index_path(vault_id, m["to"])
        if src_repo is None or dst_repo is None:
            changed = [m["from"] for m in moved] if src_repo is None else [m["to"] for m in moved]
            self.publish({"type": "vault.changed", "vault_id": vault_id, "paths": changed, "origin": "api"})
        for rid in {src_repo, dst_repo} - {None}:
            self.publish({"type": "repo.changed", "repo_id": rid, "origin": "files"})
        return {"moved": moved}
