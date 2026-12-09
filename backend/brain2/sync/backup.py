"""Settings > Sync & Backup: sync BRAIN2 modules to one git repository, each on its own branch.

Settings:

- ``backup.repo``: the repository URL (may be the same as one or more vault repositories),
- ``backup.modules``: ``{module: bool}`` per-module toggles (a module missing from it is on).

Each module (a :class:`~brain2.sync.modules.ModuleSync`) syncs through its own clone
``<home>/internal-sync/<branch-slug>/`` and only ever touches its ``brain2-<module>/main`` branch,
so vaults and modules can share one repository without interfering (vaults only touch
``brain2-vaults/<vault>/main``; nobody touches ``main``).

The last result of every module (state, time, error, what was imported) is kept in
``<home>/internal-sync/status.json`` so it survives restarts.
"""

from __future__ import annotations

import json
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from ..gitcli import GitError, git_bytes
from .branchsync import MODULES, SYNC_DIR, BranchSync, SyncError, branch_for, branch_slug, module_workdir
from .modules import ModuleImportError, ModuleSync

REPO_KEY = "backup.repo"
MODULES_KEY = "backup.modules"
STATUS_FILE = "status.json"

LABELS = {
    "configs": "System configs",
    "calendars": "Calendars",
    "boards": "Boards",
    "echoes": "Echoes",
    "workflows": "Workflows",
    "monitor": "Monitor schedules",
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _norm_repo(url: str | None) -> str:
    """Compare repositories ignoring a trailing slash and, on remote hosts, a trailing ``.git``."""
    u = (url or "").strip().rstrip("/")
    local = u.startswith("file:") or ("://" not in u and not re.match(r"^[^/\\]+:", u))
    return u[:-4] if u.endswith(".git") and not local else u


class BackupService:
    def __init__(self, home: str | Path, db, terminals, publish: Callable[[dict], None] | None = None,
                 signing=None, vaults=None):
        self.home = Path(home)
        self.db = db
        self.terms = terminals
        self.publish = publish or (lambda ev: None)
        self.signing = signing
        self.vaults = vaults  # VaultService: to tell which vaults share the backup repository
        self.modules: dict[str, ModuleSync] = {}
        self._locks = {m: threading.Lock() for m in MODULES}
        self._status_lock = threading.Lock()

    # ---------------------------------------------------------------- registry / settings
    def register(self, module: ModuleSync) -> None:
        if module.id not in MODULES:
            raise ValueError(f"Unknown sync module: {module.id}")
        self.modules[module.id] = module

    def repo(self) -> str | None:
        url = self.db.get_settings().get(REPO_KEY)
        return url.strip() if isinstance(url, str) and url.strip() else None

    def enabled(self, module: str) -> bool:
        toggles = self.db.get_settings().get(MODULES_KEY)
        return bool(toggles.get(module, True)) if isinstance(toggles, dict) else True

    def _module(self, module: str) -> ModuleSync:
        if module not in MODULES:
            raise SyncError(f"Unknown sync module: {module}")
        found = self.modules.get(module)
        if not found:
            raise SyncError(f"{LABELS.get(module, module)} can't be synced yet")
        return found

    def workdir(self, module: str) -> Path:
        return module_workdir(self.home, branch_for(module))

    def core(self, module: str, url: str | None = None) -> BranchSync:
        label = LABELS.get(module, module)
        return BranchSync(self.workdir(module), url if url is not None else self.repo(), branch_for(module),
                          f"backup:{module}", terminals=self.terms, title=f"Sync · {label}", signing=self.signing,
                          label=f"{label} sync",
                          on_conflicts=lambda: self.publish({"type": "backup.sync", "module": module}))

    # ---------------------------------------------------------------- persisted status
    def _status_path(self) -> Path:
        module_workdir(self.home, branch_for("configs"))  # creates the ignored internal-sync/ folder
        return self.home / SYNC_DIR / STATUS_FILE

    def _records(self) -> dict[str, Any]:
        try:
            data = json.loads(self._status_path().read_text("utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _record(self, module: str, **values: Any) -> None:
        with self._status_lock:
            data = self._records()
            data[module] = {**(data.get(module) or {}), **values}
            path = self._status_path()
            tmp = path.with_name(path.name + ".tmp")
            tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", "utf-8")
            tmp.replace(path)

    # ---------------------------------------------------------------- repository
    def shared_vaults(self, url: str | None) -> list[dict[str, str]]:
        if not url or not self.vaults:
            return []
        out = []
        for v in self.vaults.list_vaults():
            other = ((v.get("connections") or {}).get("git") or [None])[0]
            if other and _norm_repo(other) == _norm_repo(url):
                out.append({"id": v["id"], "name": v["name"]})
        return out

    def attach(self, url: str | None) -> dict[str, Any]:
        """Set (validated with ``git ls-remote`` in a visible terminal), change or remove the repository."""
        previous = self.repo()
        if url and url.strip():
            url = url.strip()
            base = self.home / SYNC_DIR
            module_workdir(self.home, branch_for("configs"))
            check = BranchSync(base, url, branch_for("configs"), "backup", terminals=self.terms,
                               title="Sync · Backup").validate(url)
            self.db.update_settings({REPO_KEY: url})
            result = {**check, "repo": url, "changed": bool(previous) and _norm_repo(previous) != _norm_repo(url),
                      "shared_with": self.shared_vaults(url)}
            result.pop("branch", None)
            result.pop("branch_exists", None)
            result["existing"] = sorted(m for m in MODULES if branch_for(m) in (check.get("branches") or []))
        else:
            self.db.update_settings({REPO_KEY: None})
            result = {"ok": True, "repo": None, "detached": bool(previous)}
        if _norm_repo(previous or "") != _norm_repo(url or ""):
            self._clear_errors()
        self.publish({"type": "settings.changed"})
        self.publish({"type": "backup.changed"})
        return result

    def _clear_errors(self) -> None:
        """A failure against the previous repository says nothing about the new one: forget it."""
        for module, rec in self._records().items():
            if isinstance(rec, dict) and rec.get("state") == "error":
                self._record(module, state="idle", error=None)

    # ---------------------------------------------------------------- status
    def module_status(self, module: str) -> dict[str, Any]:
        rec = self._records().get(module) or {}
        available = module in self.modules
        out: dict[str, Any] = {
            "id": module,
            "label": self.modules[module].label if available else LABELS.get(module, module),
            "branch": branch_for(module),
            "available": available,
            "enabled": self.enabled(module),
            "state": rec.get("state") or "never",
            "last_sync": rec.get("last_sync"),
            "last_attempt": rec.get("last_attempt"),
            "error": rec.get("error"),
            "pushed": rec.get("pushed"),
            "imported": rec.get("imported"),
            "conflicts": [],
            "workdir": None,
        }
        wd = self.home / SYNC_DIR / branch_slug(branch_for(module))
        if available and (wd / ".git").exists():
            out["workdir"] = str(wd)
            try:
                st = self.core(module).status()
            except SyncError:
                st = {}
            if st.get("state") == "conflicts":
                out["state"] = "conflicts"
                out["conflicts"] = st.get("conflicts") or []
        return out

    def status(self) -> dict[str, Any]:
        url = self.repo()
        return {"repo": url, "shared_with": self.shared_vaults(url),
                "modules": [self.module_status(m) for m in MODULES]}

    # ---------------------------------------------------------------- sync
    def sync(self, module: str | None = None) -> dict[str, Any]:
        """Sync one module, or every enabled one. Errors are recorded per module (see :meth:`status`)."""
        if not self.repo():
            raise SyncError("Set the backup repository first (Settings → Sync & Backup)")
        if module:
            self._module(module)
            targets = [module]
        else:
            targets = [m for m in MODULES if m in self.modules and self.enabled(m)]
        results: dict[str, Any] = {}
        for m in targets:
            try:
                results[m] = self._sync_one(m)
            except (SyncError, ModuleImportError) as e:
                results[m] = {"state": "error", "error": str(e)}
        return {"results": results, **self.status()}

    def _sync_one(self, module: str) -> dict[str, Any]:
        lock = self._locks[module]
        if not lock.acquire(blocking=False):
            raise SyncError(f"{LABELS[module]} is already syncing")
        try:
            self._record(module, last_attempt=_now())
            try:
                result = self._run_sync(module)
            except (SyncError, ModuleImportError) as e:
                self._record(module, state="error", error=str(e))
                raise
            return result
        finally:
            lock.release()
            self.publish({"type": "backup.sync", "module": module})

    def _run_sync(self, module: str) -> dict[str, Any]:
        mod = self._module(module)
        core = self.core(module)
        root = core.root
        if (root / ".git" / "MERGE_HEAD").exists():
            conflicts = core.conflicts()
            self._record(module, state="conflicts", error=None)
            return {"state": "conflicts", "conflicts": conflicts, "module": module}
        bootstrapped = None
        if not (root / ".git").exists():
            # First sync on this computer: start from what the repository already has (another
            # computer's backup wins), then add this computer's state on top.
            check = core.validate()
            if check.get("branch_exists"):
                first = core.sync()
                if first.get("state") != "synced":
                    self._record(module, state=first.get("state"), error=None)
                    return {**first, "module": module}
                bootstrapped = mod.import_from(root)
        mod.export_to(root)
        result = self._auto_merge(mod, core, core.sync())
        if result.get("state") == "conflicts":
            self._record(module, state="conflicts", error=None)
            return {**result, "module": module}
        return self._finished(module, mod, result, bootstrapped)

    @staticmethod
    def _stage(root: Path, stage: int, path: str) -> bytes | None:
        try:
            return git_bytes(root, "show", f":{stage}:{path}")
        except GitError:
            return None

    def _auto_merge(self, mod: ModuleSync, core: BranchSync, result: dict[str, Any]) -> dict[str, Any]:
        """Let the module merge the conflicting files it knows how to (e.g. JSON key by key)."""
        merge = getattr(mod, "merge", None)
        if result.get("state") != "conflicts" or not callable(merge):
            return result
        choices = {}
        for c in result.get("conflicts") or []:
            if c.get("mine_deleted") or c.get("theirs_deleted"):
                continue
            path = c["path"]
            merged = merge(path, *(self._stage(core.root, n, path) for n in (1, 2, 3)))
            if merged is not None:
                (core.root / path).write_bytes(merged)
                choices[path] = "manual"
        return core.resolve(choices) if choices else result

    def _finished(self, module: str, mod: ModuleSync, result: dict[str, Any],
                  bootstrapped: dict[str, Any] | None = None) -> dict[str, Any]:
        imported = mod.import_from(self.workdir(module))
        if bootstrapped and bootstrapped.get("changed"):
            keys = sorted(set(bootstrapped.get("keys") or []) | set(imported.get("keys") or []))
            imported = {**imported, "changed": len(keys), "keys": keys}
        self._record(module, state="synced", error=None, last_sync=_now(), pushed=bool(result.get("pushed")),
                     imported=imported.get("changed", 0))
        return {**result, "module": module, "imported": imported}

    # ---------------------------------------------------------------- conflicts
    def resolve(self, module: str, choices: dict[str, str]) -> dict[str, Any]:
        mod = self._module(module)
        core = self.core(module)
        for path, choice in choices.items():
            if path.endswith(".json"):
                if choice == "both":
                    raise SyncError(f"{path}: “Keep both” can't merge JSON files. Keep mine, keep theirs, or edit it.")
                if choice == "manual":
                    try:
                        json.loads((core.root / path).read_text("utf-8"))
                    except FileNotFoundError:
                        pass
                    except (OSError, ValueError) as e:
                        raise SyncError(f"{path} is not valid JSON yet: {e}") from None
        lock = self._locks[module]
        if not lock.acquire(blocking=False):
            raise SyncError(f"{LABELS[module]} is already syncing")
        try:
            try:
                choices = self._resolve_files(mod, core, choices)
                result = self._auto_merge(mod, core, core.resolve(choices))
                if result.get("state") == "conflicts":
                    self._record(module, state="conflicts", error=None)
                    return {**result, "module": module}
                return self._finished(module, mod, result)
            except (SyncError, ModuleImportError) as e:
                self._record(module, state="error", error=str(e))
                raise
        finally:
            lock.release()
            self.publish({"type": "backup.sync", "module": module})

    def _resolve_files(self, mod: ModuleSync, core: BranchSync, choices: dict[str, str]) -> dict[str, str]:
        """Let the module apply "Keep mine" / "Keep theirs" inside the files it understands.

        For ``config.json`` this keeps the chosen side only for the settings that conflict: the
        settings that changed on one side only are still merged, never dropped with the rest of the file.
        """
        resolve_file = getattr(mod, "resolve_file", None)
        if not callable(resolve_file) or not (core.root / ".git" / "MERGE_HEAD").exists():
            return choices
        conflicts = {c["path"]: c for c in core.conflicts()}
        out = dict(choices)
        for path, choice in choices.items():
            c = conflicts.get(path)
            if not c or choice not in ("mine", "theirs"):
                continue
            stages = [self._stage(core.root, n, path) for n in (1, 2, 3)]
            if c.get("mine_deleted"):
                stages[1] = None
            if c.get("theirs_deleted"):
                stages[2] = None
            merged = resolve_file(path, choice, *stages)
            if merged is not None:
                (core.root / path).write_bytes(merged)
                out[path] = "manual"
        return out

    def abort(self, module: str) -> dict[str, Any]:
        self._module(module)
        try:
            result = self.core(module).abort()
            self._record(module, state="aborted", error=None)
            return {**result, "module": module}
        finally:
            self.publish({"type": "backup.sync", "module": module})


# ---------------------------------------------------------------------------- HTTP
class BackupRepo(BaseModel):
    url: str | None = None


class BackupSync(BaseModel):
    module: str | None = None


class BackupResolve(BaseModel):
    choices: dict[str, str]


def backup_router(service: BackupService, dependencies: list | None = None) -> APIRouter:
    router = APIRouter(dependencies=dependencies or [])

    def guarded(fn, *args):
        try:
            return fn(*args)
        except (SyncError, ModuleImportError) as e:
            return JSONResponse({"detail": str(e)}, status_code=getattr(e, "status", 400))

    @router.get("/api/backup/status")
    def status():
        return guarded(service.status)

    @router.put("/api/backup/repo")
    def set_repo(body: BackupRepo):
        return guarded(service.attach, body.url)

    @router.post("/api/backup/sync")
    def sync(body: BackupSync | None = None):
        return guarded(service.sync, body.module if body else None)

    @router.post("/api/backup/{module}/resolve")
    def resolve(module: str, body: BackupResolve):
        return guarded(service.resolve, module, body.choices)

    @router.post("/api/backup/{module}/abort")
    def abort(module: str):
        return guarded(service.abort, module)

    return router
