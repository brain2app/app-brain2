"""Open a file: the DO node (``do.open_file``) that opens a vault file, a file on disk or a web link.

Node data::

    {"title"?, "target": "vault_file" | "path" | "url", "open_in": "brain2" | "os_default",
     "vault_id"?: "<vault id>", "path"?: "Notes/{{date}}.md",   # target vault_file (VaultFilePicker or a template)
     "file_path"?: "/Users/me/report.pdf",                      # target path (a full path, may use {{...}})
     "url"?: "https://example.com/{{input}}"}                    # target url (http / https only)

* ``open_in`` "brain2" opens the file in a BRAIN2 tab (the window comes to the front, restored from the tray);
  "os_default" opens it with the computer's default app. A file path opens in BRAIN2 only when it is inside a
  vault. Links always open in the default browser.
* The file must exist when the step runs, otherwise the step fails with a clear error. Links are limited to
  http(s).
* The step publishes one ``workflow.notify`` event (``kind: "open"``) and completes at once; a BRAIN2 window opens
  it, or the desktop app's main process when no window is open.

This module holds the rules (reading the data, resolving the target, building the event); the WorkflowService runs
the step.
"""

from __future__ import annotations

import re
import uuid
from pathlib import Path
from typing import Any

TARGETS = ("vault_file", "path", "url")
OPEN_IN = ("brain2", "os_default")
DEFAULT_TARGET = "vault_file"
URL_RE = re.compile(r"^https?://[^\s/$.?#][^\s]*$", re.IGNORECASE)
MAX_TEXT = 2000


class OpenFileError(ValueError):
    """The node's data can't be used, or the file can't be found (shown on save or when the step runs)."""


def target_of(data: dict[str, Any]) -> str:
    t = data.get("target")
    return t if t in TARGETS else DEFAULT_TARGET


def open_in_of(data: dict[str, Any]) -> str:
    """Where it opens: links always in the browser; else the stored choice (vault files default to BRAIN2)."""
    target = target_of(data)
    if target == "url":
        return "os_default"
    v = data.get("open_in")
    if v in OPEN_IN:
        return v
    return "brain2" if target == "vault_file" else "os_default"


def norm_path(v: Any) -> str:
    """A vault-relative path: forward slashes, no empty or "." parts, no leading slash."""
    if not isinstance(v, str):
        return ""
    return "/".join(p for p in v.replace("\\", "/").strip().split("/") if p not in ("", "."))


def is_url(v: str) -> bool:
    return bool(URL_RE.match(v.strip()))


def _templated(v: str) -> bool:
    return "{{" in v


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and clean the node's data in place (on save). Missing values are fine here: the step asks for them
    when it runs."""
    target = data.get("target")
    if target in (None, ""):
        data["target"] = DEFAULT_TARGET
    elif target not in TARGETS:
        raise OpenFileError(f"Unknown target “{target}”: choose Vault file, File path or Link")
    open_in = data.get("open_in")
    if open_in not in (None, "") and open_in not in OPEN_IN:
        raise OpenFileError(f"Unknown place to open “{open_in}”: choose BRAIN2 or Default app")
    data["open_in"] = open_in_of(data)
    for key in ("vault_id", "path", "file_path", "url"):
        v = data.get(key)
        if v is None:
            continue
        if not isinstance(v, str):
            raise OpenFileError("The file and link must be text")
        if len(v) > MAX_TEXT:
            raise OpenFileError("The file path or link is too long")
    if "path" in data:
        data["path"] = norm_path(data["path"])
    if isinstance(data.get("file_path"), str):
        data["file_path"] = data["file_path"].strip()
    if isinstance(data.get("url"), str):
        url = data["url"].strip()
        data["url"] = url
        if data["target"] == "url" and url and not _templated(url) and not is_url(url):
            raise OpenFileError("Only web links (http:// or https://) can be opened")
    return data


def _vault_of(vaults: Any, full: Path) -> tuple[str, str] | None:
    """(vault id, vault-relative path) of a file inside a registered vault, or None."""
    try:
        listed = vaults.list_vaults()
    except Exception:  # noqa: BLE001 - vaults unavailable
        return None
    best: tuple[int, str, str] | None = None
    for v in listed:
        try:
            root = Path(v["path"]).expanduser().resolve()
        except (OSError, KeyError, TypeError):
            continue
        if root == full or root in full.parents:
            rel = full.relative_to(root).as_posix()
            depth = len(root.parts)
            if rel and (best is None or depth > best[0]):  # nested vaults: the innermost wins
                best = (depth, v["id"], rel)
    return (best[1], best[2]) if best else None


def resolve(data: dict[str, Any], values: dict[str, str], vaults: Any) -> dict[str, Any]:
    """What to open, from the node's data with its templates already filled in ``values`` (keys ``path``,
    ``file_path``, ``url``). Raises OpenFileError when the file doesn't exist or the link isn't http(s).

    Returns ``{target, open_in, vault_id?, path?, full_path?, url?, name}``."""
    target = target_of(data)
    open_in = open_in_of(data)
    if target == "url":
        url = (values.get("url") or "").strip()
        if not url:
            raise OpenFileError("Type the link to open")
        if not is_url(url):
            raise OpenFileError(f"Only web links (http:// or https://) can be opened, not “{url[:200]}”")
        return {"target": "url", "open_in": "os_default", "url": url, "name": url}

    if target == "vault_file":
        vid = data.get("vault_id")
        path = norm_path(values.get("path"))
        if not isinstance(vid, str) or not vid.strip() or not path:
            raise OpenFileError("Pick the file to open")
        if vaults is None:
            raise OpenFileError("Vaults aren't available")
        try:
            vault = vaults.get_vault(vid)
        except Exception:  # noqa: BLE001 - deleted vault
            raise OpenFileError("The vault of this file was removed: pick the file again") from None
        try:
            full = Path(vaults.abs_path(vid, path))
        except Exception as e:  # noqa: BLE001 - vault folder missing, path escapes the vault
            raise OpenFileError(f"Can't open “{path}”: {e}") from None
        if not full.is_file():
            raise OpenFileError(f"File not found: “{path}” in the vault “{vault.get('name') or vid}”")
        return {"target": "vault_file", "open_in": open_in, "vault_id": vid, "path": path,
                "full_path": str(full), "name": path.rsplit("/", 1)[-1]}

    raw = (values.get("file_path") or "").strip()
    if not raw:
        raise OpenFileError("Type the full path of the file to open")
    p = Path(raw).expanduser()
    if not p.is_absolute():
        raise OpenFileError(f"Use a full path (e.g. /Users/me/report.pdf), not “{raw[:200]}”")
    if not p.exists():
        raise OpenFileError(f"File not found: “{raw[:500]}”")
    full = p.resolve()
    ev: dict[str, Any] = {"target": "path", "open_in": open_in, "full_path": str(full), "name": full.name or str(full)}
    if open_in == "brain2":
        if not full.is_file():
            raise OpenFileError(f"“{full}” is a folder: BRAIN2 opens files. Choose Default app to open folders")
        hit = _vault_of(vaults, full) if vaults is not None else None
        if not hit:
            raise OpenFileError(f"“{full}” isn't inside a vault: BRAIN2 opens vault files. Choose Default app to open it")
        ev["vault_id"], ev["path"] = hit
    return ev


def event(resolved: dict[str, Any], *, workflow: dict[str, Any], node_id: str, run_id: str | None = None) -> dict[str, Any]:
    """The ``workflow.notify`` event the step publishes."""
    return {"type": "workflow.notify", "kind": "open", "id": uuid.uuid4().hex[:12],
            "workflow_id": workflow.get("id"), "workflow_name": workflow.get("name") or "",
            "node_id": node_id, "run_id": run_id, **resolved}


def output(ev: dict[str, Any]) -> str:
    """What the step passes on: the opened link, vault path or full path."""
    if ev.get("target") == "url":
        return ev["url"]
    if ev.get("target") == "vault_file":
        return ev["path"]
    return ev.get("full_path") or ""
