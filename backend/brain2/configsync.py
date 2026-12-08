"""System config export / import: every user setting in one JSON document, never a secret.

The document (``brain2-config`` format, version 1)::

    {
      "format": "brain2-config",
      "version": 1,
      "exported_at": "2026-12-08T10:00:00+00:00",
      "settings": { ...settings.json without secret-looking keys... }
    }

``settings`` carries everything in ``settings.json``: preferences, custom themes, clocks,
background workflows, connector app ids (``connectors.<provider>`` client_id / tenant), ...
Passwords, tokens and keys live in the OS keychain (or ``secrets.json``) and are never read here.
As a second guard, any key whose name looks like a secret (secret / token / password / api key)
is dropped at every depth, and so is any string value that looks like a well-known token.

Import validates the document, writes a ``settings.backup-<timestamp>.json`` copy of the
current settings next to ``settings.json`` and then merges (imported keys win, the others
stay) or replaces (the settings become exactly the imported ones; local secret-looking keys,
which an export never carries, are kept).
"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

FORMAT = "brain2-config"
VERSION = 1
MODES = ("merge", "replace")
MAX_BYTES = 10 * 1024 * 1024

SECRET_KEY_RE = re.compile(r"secret|token|passw(or)?d|passphrase|api[-_ ]?key|apikey|private[-_ ]?key|credential", re.I)
# Values that are recognisably credentials whatever key they sit under.
SECRET_VALUE_RE = re.compile(
    r"^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_\-]{16,}|xox[abprs]-[A-Za-z0-9\-]{10,}"
    r"|ya29\.[A-Za-z0-9_\-.]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)"
)
# Never carried by an export nor accepted by an import, whatever their name.
EXCLUDED_KEYS: frozenset[str] = frozenset()


class ConfigImportError(Exception):
    status = 400


def is_secret_key(key: str) -> bool:
    return key in EXCLUDED_KEYS or bool(SECRET_KEY_RE.search(key))


def scrub(value: Any) -> Any:
    """A copy of ``value`` without secret-looking keys or values, at any depth."""
    if isinstance(value, dict):
        return {
            k: scrub(v) for k, v in value.items()
            if isinstance(k, str) and not is_secret_key(k) and not _secret_value(v)
        }
    if isinstance(value, list):
        return [scrub(v) for v in value if not _secret_value(v)]
    return value


def _secret_value(v: Any) -> bool:
    return isinstance(v, str) and bool(SECRET_VALUE_RE.match(v.strip()))


def export_config(db, now: Callable[[], datetime] | None = None) -> dict[str, Any]:
    stamp = (now or (lambda: datetime.now(timezone.utc)))().astimezone(timezone.utc)
    return {
        "format": FORMAT,
        "version": VERSION,
        "exported_at": stamp.isoformat(timespec="seconds"),
        "settings": scrub(db.get_settings()),
    }


def parse_document(raw: bytes | str | Any) -> dict[str, Any]:
    """Validate an export document (raw JSON or already parsed); returns its cleaned settings."""
    if isinstance(raw, (bytes, str)):
        if len(raw) > MAX_BYTES:
            raise ConfigImportError("The file is too large to be a BRAIN2 config export")
        try:
            raw = json.loads(raw)
        except (ValueError, UnicodeDecodeError) as e:
            raise ConfigImportError(f"Not a JSON file: {e}") from None
    if not isinstance(raw, dict):
        raise ConfigImportError("Not a BRAIN2 config export (expected a JSON object)")
    if raw.get("format") != FORMAT:
        raise ConfigImportError(f'Not a BRAIN2 config export (format must be "{FORMAT}")')
    version = raw.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise ConfigImportError("Invalid config version")
    if version > VERSION:
        raise ConfigImportError(f"This config was exported by a newer BRAIN2 (version {version}); update BRAIN2 to import it")
    settings = raw.get("settings")
    if not isinstance(settings, dict):
        raise ConfigImportError('Invalid config: "settings" must be an object')
    # null can't be stored as a value (it means "remove" to the settings store): skip it.
    return {k: v for k, v in scrub(settings).items() if v is not None}


def _plan(current: dict[str, Any], incoming: dict[str, Any], mode: str) -> dict[str, Any]:
    """The settings patch (None = remove) an import applies, plus a summary of it."""
    patch: dict[str, Any] = {}
    added, changed, removed, unchanged = [], [], [], []
    for k, v in incoming.items():
        if k not in current:
            added.append(k)
            patch[k] = v
        elif current[k] != v:
            changed.append(k)
            patch[k] = v
        else:
            unchanged.append(k)
    if mode == "replace":
        for k in current:
            if k not in incoming and not is_secret_key(k):
                removed.append(k)
                patch[k] = None
    return {
        "patch": patch,
        "summary": {
            "mode": mode,
            "keys": sorted(incoming),
            "added": sorted(added),
            "changed": sorted(changed),
            "removed": sorted(removed),
            "unchanged": sorted(unchanged),
        },
    }


def backup_settings(db, folder: Path) -> Path:
    """Copy the current settings to ``settings.backup-<timestamp>.json`` (never overwriting one)."""
    folder.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path = folder / f"settings.backup-{stamp}.json"
    n = 1
    while path.exists():
        n += 1
        path = folder / f"settings.backup-{stamp}-{n}.json"
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(db.get_settings(), indent=2, ensure_ascii=False, sort_keys=True) + "\n", "utf-8")
    tmp.replace(path)
    return path


def import_config(db, raw: Any, mode: str = "merge", *, backup_dir: Path | None = None,
                  dry_run: bool = False) -> dict[str, Any]:
    if mode not in MODES:
        raise ConfigImportError(f"Unknown import mode {mode!r} (use merge or replace)")
    incoming = parse_document(raw)
    current = db.get_settings()
    plan = _plan(current, incoming, mode)
    result: dict[str, Any] = {**plan["summary"], "dry_run": dry_run, "backup": None}
    if dry_run:
        return result
    folder = backup_dir or (Path(db.settings_file).parent if getattr(db, "settings_file", None) else None)
    if folder is not None:
        result["backup"] = str(backup_settings(db, folder))
    if plan["patch"]:
        db.update_settings(plan["patch"])
    result["settings"] = db.get_settings()
    return result


def config_router(db, publish: Callable[[dict], None], dependencies: list | None = None,
                  backup_dir: Path | None = None) -> APIRouter:
    router = APIRouter(dependencies=dependencies or [])

    @router.get("/api/config/export")
    def export() -> dict[str, Any]:
        return export_config(db)

    @router.post("/api/config/import")
    async def import_(request: Request, mode: str = "merge", dry_run: bool = False):
        """Body: the export document itself (``Content-Type: application/json`` or a raw file upload)."""
        body = await request.body()
        try:
            result = import_config(db, body, mode, backup_dir=backup_dir, dry_run=dry_run)
        except ConfigImportError as e:
            return JSONResponse({"detail": str(e)}, status_code=e.status)
        if not dry_run:
            publish({"type": "settings.changed"})
            keys = set(result["added"]) | set(result["changed"]) | set(result["removed"])
            if "clocks" in keys:
                publish({"type": "clocks.changed"})
            if any(k.startswith("connectors.") for k in keys):
                publish({"type": "accounts.changed"})
        return result

    return router
