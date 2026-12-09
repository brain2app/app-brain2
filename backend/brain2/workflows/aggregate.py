"""Aggregate: the rules of the AGGREGATE TEXT operator (``op.aggregate``): many messages in, one text out.

Node data::

    {"title"?, "separator": "\\n\\n---\\n\\n", "include_headers": false,
     "order": "connection" | "arrival", "template": ""}

AGGREGATE TEXT is a join node (``service.JOIN_TYPES``): it waits until every branch that could still reach it has
arrived or died (skipped by IF / CASE, filtered, never reached), then runs once with every message it received.
Branches that never arrive are simply left out.

- ``order``: ``connection`` (default) puts the parts in the order their connections were made into the node
  (the order of the workflow's edges); ``arrival`` in the order the messages reached it. Several messages from the
  same node keep their arrival order.
- ``include_headers``: every part starts with a ``## <node name>`` line (the node's name, else its kind's label).
- ``separator``: put between the parts (default a horizontal rule between blank lines). ``\\n`` and ``\\t``
  typed as text in the inspector are stored as real line breaks / tabs by the editor; the backend uses it as is.
- ``template`` (optional): the final text. ``{{inputs}}`` is the combined parts, ``{{count}}`` the number of
  parts; every other template value works (``{{date}}``, ``{{node.<id>}}``...). Empty = ``{{inputs}}``.

Parts that are empty (only blanks) are left out, so a branch that produced nothing leaves no empty header.
The output goes on to the next nodes as ``{{input}}``.
"""

from __future__ import annotations

from typing import Any

DEFAULT_SEPARATOR = "\n\n---\n\n"
ORDERS = ("connection", "arrival")
MAX_SEPARATOR = 200
MAX_TEMPLATE = 20_000
HEADER = "## {name}"

# The label a node goes by when the user didn't name it (mirrors the frontend catalog labels).
KIND_LABELS: dict[str, str] = {
    "trigger.manual": "Run manually", "trigger.schedule": "On schedule", "trigger.always": "Always on",
    "trigger.file": "File changed", "trigger.repo": "Repo changed", "trigger.calendar": "Calendar event",
    "trigger.vault": "Note changed", "op.if": "IF", "op.case": "CASE", "op.aggregate": "AGGREGATE TEXT",
    "filter": "Only if…", "agent": "Ask an echo", "vault.write": "Write a doc", "doc.update": "Update a doc",
    "repo.command": "Run in terminal",
}


class AggregateError(ValueError):
    """An AGGREGATE TEXT node can't be used (shown on save)."""


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Cleans the node data in place (fills the defaults; raises AggregateError) and returns it."""
    sep = data.get("separator", DEFAULT_SEPARATOR)
    if sep is None:
        sep = DEFAULT_SEPARATOR
    if not isinstance(sep, str):
        raise AggregateError("The separator must be text")
    if len(sep) > MAX_SEPARATOR:
        raise AggregateError(f"The separator can have at most {MAX_SEPARATOR} characters")
    headers = data.get("include_headers", False)
    if not isinstance(headers, bool):
        raise AggregateError("Include headers must be on or off")
    order = data.get("order") or "connection"
    if order not in ORDERS:
        raise AggregateError("Order must be “connection” or “arrival”")
    template = data.get("template") or ""
    if not isinstance(template, str):
        raise AggregateError("The template must be text")
    if len(template) > MAX_TEMPLATE:
        raise AggregateError(f"The template can have at most {MAX_TEMPLATE} characters")
    data.update(separator=sep, include_headers=headers, order=order, template=template)
    return data


def label_of(node: dict[str, Any] | None, fallback: str = "") -> str:
    """The name shown in a header: the node's title, else its kind's label, else ``fallback``."""
    if not node:
        return fallback or "Input"
    title = str((node.get("data") or {}).get("title") or "").strip()
    return title or KIND_LABELS.get(str(node.get("type") or ""), "") or fallback or str(node.get("id") or "Input")


def ordered(parts: list[tuple[str, str]], order: str, sources: list[str]) -> list[tuple[str, str]]:
    """``parts`` (``(source node id, text)`` in arrival order) sorted for ``order``. ``sources`` lists the
    nodes connected into the aggregate, in connection order; an unknown source goes last."""
    if order != "connection":
        return list(parts)
    rank = {s: i for i, s in enumerate(dict.fromkeys(sources))}
    return sorted(parts, key=lambda p: rank.get(p[0], len(rank)))  # stable: same source keeps arrival order


def combine(parts: list[tuple[str, str]], data: dict[str, Any], sources: list[str],
            names: dict[str, str]) -> tuple[str, int]:
    """The combined text (before the template) and the number of parts used. ``names``: source id -> header."""
    d = normalize(dict(data))
    chunks: list[str] = []
    for src, text in ordered(parts, d["order"], sources):
        text = str(text or "")
        if not text.strip():
            continue
        body = text.strip("\n")
        if d["include_headers"]:
            body = HEADER.format(name=names.get(src) or src or "Input") + "\n\n" + body
        chunks.append(body)
    return d["separator"].join(chunks), len(chunks)
