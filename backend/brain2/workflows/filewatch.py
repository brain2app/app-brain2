"""File changed: the WHEN node (``trigger.file``) that starts a workflow when one vault file changes.

Node data::

    {"title"?, "vault_id": "<vault id>", "path": "Inbox/Todo.md", "watch_seconds": 60}

* The monitor registers the node as a ``file`` schedule whose interval is the watch time (default 60 s, at
  least 5): every watch time the scheduler computes the file's MD5.
* The first check stores the baseline; a later check with a different hash fires the workflow (once per change)
  and becomes the new baseline. Saving identical content changes nothing, so it never fires.
* A missing file (or vault) puts the node in a warning state and never fires; the baseline is kept, so a file
  that comes back with other content fires.
* Baselines live in ``internal-workflows/state.json`` (``watches``), so a restart neither re-fires an unchanged
  file nor misses a change made while BRAIN2 was closed. Turning the workflow off drops its baselines: when it is
  turned on again the first check starts a fresh baseline.
* When a Write / Update a doc step of the same workflow writes the watched file, the baseline moves to the new
  content at once: a workflow never retriggers itself.

This module holds the pure rules (reading the data, hashing); the WorkflowService drives the checks.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

DEFAULT_WATCH_SECONDS = 60
MIN_WATCH_SECONDS = 5
MAX_WATCH_SECONDS = 7 * 24 * 3600
MAX_CONTENT_BYTES = 1_000_000  # most bytes of the file passed on as the trigger content


class FileWatchError(ValueError):
    """The node's data can't be used (shown to the user on save)."""


def watch_of(data: dict[str, Any]) -> int:
    """How often the file is checked, in seconds (``watch_seconds``; ``interval_seconds`` is read too)."""
    for k in ("watch_seconds", "interval_seconds"):
        v = data.get(k)
        if v is None or isinstance(v, bool):
            continue
        try:
            n = int(float(v))
        except (TypeError, ValueError):
            continue
        return max(MIN_WATCH_SECONDS, min(MAX_WATCH_SECONDS, n))
    return DEFAULT_WATCH_SECONDS


def norm_path(v: Any) -> str:
    """A vault-relative path with forward slashes and no leading slash ("" when not set)."""
    if not isinstance(v, str):
        return ""
    parts = [p for p in v.replace("\\", "/").strip().split("/") if p not in ("", ".")]
    return "/".join(parts)


def target_of(data: dict[str, Any]) -> tuple[str, str] | None:
    """``(vault_id, path)`` of the watched file, or None while the node isn't set up."""
    vid = data.get("vault_id")
    path = norm_path(data.get("path"))
    if not isinstance(vid, str) or not vid.strip() or not path:
        return None
    return vid.strip(), path


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and clean the node's data in place (on save). A node without a file yet is fine: it just waits."""
    raw = data.get("watch_seconds")
    if raw is not None and raw != "":
        if isinstance(raw, bool):
            raise FileWatchError("The watch time must be a number of seconds")
        try:
            n = int(float(raw))
        except (TypeError, ValueError):
            raise FileWatchError("The watch time must be a number of seconds") from None
        if n <= 0:
            raise FileWatchError("The watch time must be more than 0 seconds")
    data["watch_seconds"] = watch_of(data)
    data.pop("interval_seconds", None)
    vid = data.get("vault_id")
    if vid is not None and not isinstance(vid, str):
        raise FileWatchError("Pick the vault of the file to watch")
    if isinstance(vid, str):
        data["vault_id"] = vid.strip()
    path = norm_path(data.get("path"))
    if ".." in path.split("/"):
        raise FileWatchError("The file must be inside the vault")
    data["path"] = path
    return data


def md5_file(p: Path) -> str:
    """The MD5 of a file's bytes (read in chunks)."""
    h = hashlib.md5()  # noqa: S324 - change detection, not security
    with open(p, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def md5_text(text: str) -> str:
    return hashlib.md5(text.encode("utf-8")).hexdigest()  # noqa: S324


def read_text(p: Path) -> str:
    """The file's text for the trigger (at most ``MAX_CONTENT_BYTES``)."""
    with open(p, "rb") as fh:
        raw = fh.read(MAX_CONTENT_BYTES + 1)
    text = raw[:MAX_CONTENT_BYTES].decode("utf-8", errors="replace")
    return text + ("\n…(truncated)" if len(raw) > MAX_CONTENT_BYTES else "")


def describe_seconds(s: int) -> str:
    if s % 3600 == 0 and s >= 3600:
        n = s // 3600
        return f"{n} h"
    if s % 60 == 0 and s >= 60:
        return f"{s // 60} min"
    return f"{s} s"


def describe(data: dict[str, Any], vault_name: str | None = None) -> str:
    """One line for the monitor: "Checks Notes / Inbox.md every 1 min"."""
    t = target_of(data)
    every = describe_seconds(watch_of(data))
    if t is None:
        return f"No file picked yet · every {every}"
    return f"Checks {(vault_name or 'a vault')} / {t[1]} every {every}"
