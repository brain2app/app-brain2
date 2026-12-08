"""Write a doc: the rules of the ``vault.write`` DO node (the stored type string never changes).

Node data::

    {"title"?, "vault_id": "...", "folder": "Reports/{{date}}", "name": "Daily {{date}}",
     "content": "{{input}}", "if_exists": "overwrite" | "new_copy" | "fail"}

- ``folder``: vault-relative folder, a template (``""`` = the vault root). Missing folders are created.
- ``name``: the file name, a template. Characters a file name can't hold (``\\ / : * ? " < > |``) become ``-``.
  Without a text extension (``.md``, ``.txt``, ``.json``, ``.yaml``) the note gets ``.md``.
- ``content``: a template, written as the whole file.
- ``if_exists`` (default ``new_copy``) when a file with that name is already there:
  - ``overwrite``: replace it;
  - ``new_copy``: write next to it as ``Name 1.md``, ``Name 2.md``... (the existing file is never touched);
  - ``fail``: stop the run with an error.
  ``append`` is also accepted: the older "Append to the note" behaviour (the same as Update a doc), kept so a
  workflow from before wave 4 that gets edited still appends.
- ``older_append`` (optional, ``true``): the node started as an older append node; the inspector keeps offering
  Append for it whatever mode is picked now (so moving through the choices never loses it).
- ``keep_ext`` (optional, ``true``): the older naming rule, set on older nodes whose name has an extension the new
  rule would not keep (``data.csv``): a name with any extension is written as is, as before wave 4.

The output is the vault-relative path that was written; ``{{node.<id>.path}}`` reads it too.

Older nodes (before wave 4) store ``{"vault_id", "path", "mode": "append" | "overwrite", "content"}``. They are
recognised by having neither ``name`` nor ``if_exists`` (``is_legacy``) and keep running exactly as before
(``mode`` append adds below the existing text; the output is the written text). Their stored data is never rewritten;
the inspector shows them as folder + name (``from_legacy``) and saves the new shape once the user edits them.
"""

from __future__ import annotations

import posixpath
import re
from typing import Any, Callable

from ..vaults.markdown import JSON_EXTS, MARKDOWN_EXTS, TEXT_EXTS, YAML_EXTS, split_ext

IF_EXISTS = ("overwrite", "new_copy", "fail")
APPEND = "append"  # the older behaviour (Update a doc)
DEFAULT_IF_EXISTS = "new_copy"
DEFAULT_NAME = "Workflow output {{date}}"
DEFAULT_CONTENT = "{{input}}"
LEGACY_PATH = "Workflow output {{date}}.md"
DEFAULT_EXT = "md"
MAX_NAME = 500  # template sizes
MAX_FOLDER = 1000
MAX_CONTENT = 200_000
MAX_FILE_NAME = 200  # rendered file name, before the extension
WRITABLE_EXTS = MARKDOWN_EXTS | TEXT_EXTS | JSON_EXTS | YAML_EXTS  # text files a note can be
BAD_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


class WriteDocError(ValueError):
    """A Write a doc node can't be saved or run."""


def is_legacy(d: dict[str, Any]) -> bool:
    """A node saved before wave 4 (``path`` + ``mode``)."""
    return "name" not in d and "if_exists" not in d


def from_legacy(d: dict[str, Any]) -> dict[str, Any]:
    """The new shape of an older node: its path split into folder + name, its mode as ``if_exists`` (plus
    ``older_append`` / ``keep_ext`` when it needs them to keep doing what it did). Mirrors writeDocOf in the app."""
    path = (d.get("path") or LEGACY_PATH).replace("\\", "/").strip().strip("/") or LEGACY_PATH
    folder, _, name = path.rpartition("/")
    out: dict[str, Any] = {"folder": folder, "name": name, "content": d.get("content") or DEFAULT_CONTENT,
                           "if_exists": "overwrite" if d.get("mode") == "overwrite" else APPEND}
    if out["if_exists"] == APPEND:
        out["older_append"] = True
    if needs_keep_ext(name):
        out["keep_ext"] = True
    return out


def needs_keep_ext(name: str) -> bool:
    """An older name the new rule would change: it has an extension that is not a text one (``data.csv``)."""
    stem, dot, ext = name.rpartition(".")
    return bool(dot and stem.strip() and ext.strip()) and ext.lower() not in WRITABLE_EXTS


def _text(d: dict[str, Any], key: str, default: str, limit: int, what: str) -> str:
    v = d.get(key, default)
    if v is None:
        v = default
    if not isinstance(v, str):
        raise WriteDocError(f"The {what} must be text")
    if len(v) > limit:
        raise WriteDocError(f"The {what} can have at most {limit} characters")
    return v


def normalize(d: dict[str, Any]) -> dict[str, Any]:
    """Checks and fills a node's data in place (and returns it). Older nodes are left exactly as they are."""
    if is_legacy(d):
        return d
    vault_id = d.get("vault_id") or ""
    if not isinstance(vault_id, str):
        raise WriteDocError("Pick the vault to write to")
    d["vault_id"] = vault_id
    folder = _text(d, "folder", "", MAX_FOLDER, "folder").replace("\\", "/").strip().strip("/")
    if any(p == ".." for p in folder.split("/")):
        raise WriteDocError("The folder can't go above the vault (no '..')")
    d["folder"] = folder
    d["name"] = _text(d, "name", DEFAULT_NAME, MAX_NAME, "file name")
    d["content"] = _text(d, "content", DEFAULT_CONTENT, MAX_CONTENT, "content")
    mode = d.get("if_exists") or DEFAULT_IF_EXISTS
    if mode not in (*IF_EXISTS, APPEND):
        raise WriteDocError("If the note exists: pick overwrite, a new copy or stop")
    d["if_exists"] = mode
    for flag in ("older_append", "keep_ext"):
        if d.get(flag) is True:
            continue
        d.pop(flag, None)
    # The new shape wins: older keys from before the node was edited are dropped.
    d.pop("path", None)
    d.pop("mode", None)
    return d


def clean_part(part: str) -> str:
    """One rendered path part made safe for every OS: bad characters become ``-``, blanks squeezed, no leading
    dots (hidden files are not part of a vault)."""
    part = BAD_CHARS.sub("-", part)
    part = re.sub(r"\s+", " ", part).strip().lstrip(".").strip()
    return part.rstrip(". ")  # Windows drops trailing dots / spaces


def file_name(rendered: str, keep_ext: bool = False) -> str:
    """The rendered name as a file name: one path part, ``.md`` unless it has a text extension (with ``keep_ext``,
    the older rule: any extension is kept)."""
    name = clean_part(rendered.replace("/", "-")) or "Untitled"
    if keep_ext and "." in name:  # the older rule: a name with a dot is written as is
        return name[:MAX_FILE_NAME + 20]
    stem, ext = split_ext(name)
    if ext not in WRITABLE_EXTS:
        stem, ext = name, ""
    stem = stem[:MAX_FILE_NAME].rstrip(". ") or "Untitled"
    return f"{stem}.{ext or DEFAULT_EXT}"


def folder_path(rendered: str) -> str:
    """The rendered folder as a vault-relative path (``""`` = root). ``..`` is refused, other parts cleaned."""
    parts = []
    for raw in rendered.replace("\\", "/").split("/"):
        if raw.strip() == "..":
            raise WriteDocError("The folder can't go above the vault (no '..')")
        p = clean_part(raw)
        if p:
            parts.append(p)
    return "/".join(parts)


def target(d: dict[str, Any], render: Callable[[str], str]) -> dict[str, str]:
    """Where and what a (normalized, new shape) node writes: ``{"path", "content", "if_exists"}``."""
    folder = folder_path(render(d["folder"])) if d["folder"] else ""
    name = file_name(render(d["name"] or DEFAULT_NAME), keep_ext=d.get("keep_ext") is True)
    return {"path": posixpath.join(folder, name) if folder else name, "content": render(d["content"]),
            "if_exists": d["if_exists"]}


def free_copy(path: str, exists: Callable[[str], bool]) -> str:
    """``Name 1.md``, ``Name 2.md``... next to ``path``: the first that doesn't exist."""
    folder, _, name = path.rpartition("/")
    stem, ext = split_ext(name)
    if not ext:  # an older name kept as written (keep_ext): "data.csv" -> "data 1.csv"
        head, dot, tail = name.rpartition(".")
        if dot and head.strip() and tail:
            stem, ext = head, tail
    suffix = f".{ext}" if ext else ""
    for i in range(1, 10_000):
        cand = f"{stem} {i}{suffix}"
        rel = f"{folder}/{cand}" if folder else cand
        if not exists(rel):
            return rel
    raise WriteDocError(f"No free name next to “{path}”")
