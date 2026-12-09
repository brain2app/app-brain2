"""Update a doc: the rules of the ``doc.update`` DO node (changes an existing vault note in place).

Node data::

    {"title"?, "vault_id": "...", "path": "Daily/{{date}}.md", "action": "append", "heading": "## Log",
     "content": "{{input}}", "create_if_missing": true, "spacing": "paragraph", "if_heading_missing": "add"}

- ``path``: the vault-relative note, a template (picked with the vault file picker or typed). Each part is cleaned
  like Write a doc's (``..`` refused); without a text extension the note gets ``.md``.
- ``action``:
  - ``append``: the content goes at the end of the note;
  - ``prepend``: the content goes at the top, below the frontmatter (the frontmatter stays first);
  - ``replace_all``: the whole text is replaced; the frontmatter is kept unless the content brings its own;
  - ``replace_section``: the text under ``heading`` is replaced, up to the next heading of the same or a higher
    level (deeper sub-headings are part of the section); the heading line itself stays;
  - ``insert_after_heading``: the content goes right below ``heading``, above what the section already has.
- ``heading``: a template, for the two heading actions. ``## Log`` only matches a level-2 "Log" heading; ``Log``
  matches a "Log" heading of any level. Case and repeated blanks don't matter; the first match wins; headings
  inside code fences and the frontmatter are never matched.
- ``if_heading_missing`` (default ``add``): ``add`` writes the heading (``## Log`` when no level was given) and the
  content at the end of the note; ``fail`` stops the run.
- ``content``: a template. Blank lines around it are trimmed.
- ``spacing`` (default ``paragraph``): ``paragraph`` puts a blank line between the content and the text next to it;
  ``line`` only a line break (handy to add a list item to a list).
- ``create_if_missing`` (default ``true``): a missing note is created (with the heading, for the heading actions);
  ``false`` stops the run.

Line endings (``\\r\\n`` or ``\\n``) and a leading BOM are kept as the note had them. The output is the path
updated; ``{{node.<id>.path}}`` reads it too.
"""

from __future__ import annotations

import re
from typing import Any, Callable

from ..vaults.markdown import FENCE_RE, FRONTMATTER_RE, HEADING_RE
from .writedoc import WriteDocError, clean_part, file_name, folder_path

ACTIONS = ("append", "prepend", "replace_all", "replace_section", "insert_after_heading")
HEADING_ACTIONS = ("replace_section", "insert_after_heading")
SPACINGS = ("paragraph", "line")
HEADING_MISSING = ("add", "fail")
DEFAULT_ACTION = "append"
DEFAULT_CONTENT = "{{input}}"
DEFAULT_LEVEL = 2  # a heading added without a level given
MAX_PATH = 1000
MAX_HEADING = 500
MAX_CONTENT = 200_000
MAX_FILE_BYTES = 5_000_000  # notes bigger than this are not rewritten
HEADING_SPEC_RE = re.compile(r"^(#{1,6})[ \t]+(.*)$")


class UpdateDocError(ValueError):
    """An Update a doc node can't be saved or run."""


def _text(d: dict[str, Any], key: str, default: str, limit: int, what: str) -> str:
    v = d.get(key, default)
    if v is None:
        v = default
    if not isinstance(v, str):
        raise UpdateDocError(f"The {what} must be text")
    if len(v) > limit:
        raise UpdateDocError(f"The {what} can have at most {limit} characters")
    return v


def _choice(d: dict[str, Any], key: str, options: tuple[str, ...], default: str, msg: str) -> str:
    v = d.get(key) or default
    if v not in options:
        raise UpdateDocError(msg)
    return v


def normalize(d: dict[str, Any]) -> dict[str, Any]:
    """Checks and fills a node's data in place (and returns it). An empty path or heading can be saved (the node
    is still being set up); the step fails when it runs."""
    vault_id = d.get("vault_id") or ""
    if not isinstance(vault_id, str):
        raise UpdateDocError("Pick the vault of the note")
    d["vault_id"] = vault_id
    path = _text(d, "path", "", MAX_PATH, "note path").replace("\\", "/").strip().strip("/")
    if any(p.strip() == ".." for p in path.split("/")):
        raise UpdateDocError("The note path can't go above the vault (no “..”)")
    d["path"] = path
    d["action"] = _choice(d, "action", ACTIONS, DEFAULT_ACTION,
                          "Pick what to do: append, prepend, replace all, replace a section or insert below a heading")
    d["heading"] = _text(d, "heading", "", MAX_HEADING, "heading").strip()
    if "\n" in d["heading"] or "\r" in d["heading"]:
        raise UpdateDocError("The heading must be one line")
    d["content"] = _text(d, "content", DEFAULT_CONTENT, MAX_CONTENT, "content")
    cim = d.get("create_if_missing", True)
    if not isinstance(cim, bool):
        raise UpdateDocError("“Create the note if it is missing” must be on or off")
    d["create_if_missing"] = cim
    d["spacing"] = _choice(d, "spacing", SPACINGS, "paragraph", "Spacing must be a blank line or a line break")
    d["if_heading_missing"] = _choice(d, "if_heading_missing", HEADING_MISSING, "add",
                                      "If the heading is missing: add it or stop")
    return d


def note_path(rendered: str) -> str:
    """The rendered path as a vault-relative note path: parts cleaned, ``.md`` unless a text extension."""
    rendered = rendered.replace("\\", "/").strip().strip("/")
    folder, _, name = rendered.rpartition("/")
    if not clean_part(name.replace("/", "-")):
        raise UpdateDocError("Pick the note to update")
    try:
        f = folder_path(folder) if folder else ""
    except WriteDocError as e:
        raise UpdateDocError(str(e)) from None
    n = file_name(name)
    return f"{f}/{n}" if f else n


# ---------------------------------------------------------------- the text changes
def parse_heading(spec: str) -> tuple[int | None, str]:
    """``"## Log"`` -> ``(2, "Log")``; ``"Log"`` -> ``(None, "Log")`` (any level)."""
    spec = spec.strip()
    m = HEADING_SPEC_RE.match(spec)
    if m:
        return len(m.group(1)), re.sub(r"[ \t]+#+[ \t]*$", "", m.group(2)).strip()
    return None, spec


def _key(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().casefold()


def headings(lines: list[str]) -> list[tuple[int, int, str]]:
    """``(line index, level, text)`` of every heading outside code fences."""
    out: list[tuple[int, int, str]] = []
    fence: str | None = None
    for i, line in enumerate(lines):
        f = FENCE_RE.match(line)
        if fence is not None:
            if f and f.group(1)[0] == fence[0] and len(f.group(1)) >= len(fence) and not line.strip()[len(f.group(1)):].strip():
                fence = None
            continue
        if f:
            fence = f.group(1)
            continue
        h = HEADING_RE.match(line)
        if h:
            out.append((i, len(h.group(1)), h.group(2).strip()))
    return out


def find_section(lines: list[str], spec: str) -> tuple[int, int] | None:
    """``(heading line, end)`` of the section ``spec`` names: ``end`` is the next heading of the same or a higher
    level (or the end of the text). ``None`` when there is no such heading."""
    level, text = parse_heading(spec)
    want = _key(text)
    hs = headings(lines)
    for k, (i, lv, t) in enumerate(hs):
        if (level is None or lv == level) and _key(t) == want:
            end = next((j for j, lv2, _ in hs[k + 1:] if lv2 <= lv), len(lines))
            return i, end
    return None


def split_frontmatter(text: str) -> tuple[str, str]:
    """``(frontmatter block incl. its closing line and newline, body)``; ``""`` when there is none."""
    m = FRONTMATTER_RE.match(text)
    if not m:
        return "", text
    fm = text[:m.end()]
    if not fm.endswith("\n"):
        fm += "\n"
    return fm, text[m.end():]


def _trim(lines: list[str]) -> list[str]:
    """Without the blank lines at both ends."""
    a, b = 0, len(lines)
    while a < b and not lines[a].strip():
        a += 1
    while b > a and not lines[b - 1].strip():
        b -= 1
    return lines[a:b]


def _join(lines: list[str]) -> str:
    return "\n".join(lines) + "\n" if lines else ""


def _heading_line(spec: str) -> str:
    level, text = parse_heading(spec)
    return f"{'#' * (level or DEFAULT_LEVEL)} {text}"


def apply(old: str, action: str, content: str, heading: str = "", spacing: str = "paragraph",
          if_heading_missing: str = "add") -> str:
    """The note's new text: ``action`` applied to ``old`` with ``content`` (see the module doc). Raises
    UpdateDocError when a heading action can't find its heading and ``if_heading_missing`` is ``fail``."""
    if action not in ACTIONS:
        raise UpdateDocError(f"Unknown action: {action}")
    if not content.strip() and action in ("append", "prepend", "insert_after_heading"):
        return old  # nothing to add: the note stays exactly as it is
    bom = "﻿" if old.startswith("﻿") else ""
    old = old[len(bom):]
    eol = "\r\n" if "\r\n" in old else "\n"
    old = old.replace("\r\n", "\n")
    content = content.lstrip("﻿").replace("\r\n", "\n")
    fm, body = split_frontmatter(old)
    new = _trim(content.split("\n")) if content.strip() else []
    gap = [""] if spacing == "paragraph" else []
    lines = body.split("\n")
    if lines and lines[-1] == "":
        lines.pop()  # the final newline

    if action == "replace_all":
        if FRONTMATTER_RE.match(content.lstrip("\n")):  # the content brings its own frontmatter
            fm = ""
            new = content.lstrip("\n").rstrip("\n").split("\n")
        out = new
    elif action == "append":
        kept = _rtrim(lines)
        out = (kept + gap + new if kept else new) if new else lines
    elif action == "prepend":
        rest = _ltrim(lines)
        out = (new + gap + rest if rest else new) if new else lines
    else:
        if not heading.strip():
            raise UpdateDocError("Give the heading of the section")
        sec = find_section(lines, heading)
        if sec is None:
            if if_heading_missing == "fail":
                raise UpdateDocError(f"The note has no heading “{heading.strip()}”")
            kept = _rtrim(lines)
            block = [_heading_line(heading), ""] + new if new else [_heading_line(heading)]
            out = kept + [""] + block if kept else block
        else:
            i, end = sec
            head, inner, tail = lines[:i + 1], lines[i + 1:end], lines[end:]
            if action == "replace_section":
                mid = [""] + new if new else []
                out = head + mid + ([""] + tail if tail else [])
            else:  # insert_after_heading
                if not new:
                    out = lines
                else:
                    lead = len(inner) - len(_ltrim(inner))
                    rest = inner[lead:]
                    if spacing == "paragraph":
                        mid = [""] + new + ([""] + rest if rest else [])
                    else:
                        mid = inner[:lead] + new + rest
                    if tail and (not mid or mid[-1].strip()):
                        mid = mid + [""]  # a blank line before the next heading
                    out = head + mid + tail
    text = fm + _join(out)
    if eol != "\n":
        text = text.replace("\n", eol)
    return bom + text


def _ltrim(lines: list[str]) -> list[str]:
    a = 0
    while a < len(lines) and not lines[a].strip():
        a += 1
    return lines[a:]


def _rtrim(lines: list[str]) -> list[str]:
    b = len(lines)
    while b > 0 and not lines[b - 1].strip():
        b -= 1
    return lines[:b]


def created_text(action: str, content: str, heading: str = "") -> str:
    """The text of a note created because it was missing: the content (under its heading, for the heading
    actions)."""
    if action in HEADING_ACTIONS:
        return apply("", action, content, heading, if_heading_missing="add")
    return apply("", "replace_all", content)


def target(d: dict[str, Any], render: Callable[[str], str]) -> dict[str, Any]:
    """What a normalized node does, rendered: ``{"path", "content", "heading", ...}``."""
    if not d.get("path"):
        raise UpdateDocError("Pick the note to update")
    path = note_path(render(d["path"]))
    heading = render(d.get("heading") or "").replace("\r", " ").replace("\n", " ").strip()
    if d["action"] in HEADING_ACTIONS and not heading:
        raise UpdateDocError("Give the heading of the section")
    return {"path": path, "content": render(d["content"]), "heading": heading, "action": d["action"],
            "spacing": d["spacing"], "if_heading_missing": d["if_heading_missing"],
            "create_if_missing": d["create_if_missing"]}


def decode(raw: bytes) -> str:
    """A note's bytes as text; anything that isn't UTF-8 text is refused (never rewritten)."""
    if len(raw) > MAX_FILE_BYTES:
        raise UpdateDocError("The note is too big to update")
    if b"\x00" in raw:
        raise UpdateDocError("The file isn't a text note")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        raise UpdateDocError("The file isn't UTF-8 text") from None
