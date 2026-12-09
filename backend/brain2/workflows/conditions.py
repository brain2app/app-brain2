"""Conditions: the rules of the IF operator (``op.if``) and its condition builder.

Node data::

    {"title"?, "match": "all" | "any",
     "conditions": [{"left": "{{input}}", "op": "contains", "right": "x", "case_sensitive": false}, ...]}

A single condition stored at the top level (``{"left", "op", "right", "case_sensitive"}``) is read as a list of
one. ``left`` and ``right`` are templates (see ``service.render``): they can read ``{{input}}``, ``{{trigger}}``,
``{{node.<id>}}`` / ``{{node."Name"}}``, ``{{var.NAME}}``, ``{{date}}``... A reference to something that has no
value in the run (a node that didn't run, a variable never set) counts as empty text.

Operators (``OPS``). Both sides are trimmed of surrounding whitespace before they are compared, except by
``matches``, which searches the left value as it is. Text operators ignore case unless ``case_sensitive``.

==============  ====================================================================
contains        the left text contains the right text (an empty right text is always contained)
not_contains    the opposite of contains
equals          the two texts are the same
not_equals      the opposite of equals
starts_with     the left text starts with the right text
ends_with       the left text ends with the right text
matches         the right side is a regular expression (Python syntax) found anywhere in the left text;
                ``^`` / ``$`` also match at line breaks
is_empty        the left text is empty or only whitespace (no right side)
not_empty       the opposite of is_empty
gt lt gte lte   numbers: left > / < / >= / <= right; "1,5" reads as 1.5; when either side isn't a number the
                condition is false
==============  ====================================================================

``match`` = ``all``: every condition must hold (an IF with no condition is an error); ``any``: at least one.

The IF node passes its input on unchanged and leaves by its ``true`` or ``false`` exit.
"""

from __future__ import annotations

import math
import re
from typing import Any, Callable

DEFAULT_LEFT = "{{input}}"
MAX_CONDITIONS = 20
MAX_TEMPLATE = 10_000
MAX_REGEX_INPUT = 200_000  # most characters a regular expression searches

# op -> (label shown in the editor, takes a right side)
OPS: dict[str, tuple[str, bool]] = {
    "contains": ("contains", True),
    "not_contains": ("does not contain", True),
    "equals": ("is equal to", True),
    "not_equals": ("is not equal to", True),
    "starts_with": ("starts with", True),
    "ends_with": ("ends with", True),
    "matches": ("matches the pattern", True),
    "is_empty": ("is empty", False),
    "not_empty": ("is not empty", False),
    "gt": ("is greater than", True),
    "lt": ("is less than", True),
    "gte": ("is at least", True),
    "lte": ("is at most", True),
}
NUMERIC_OPS = {"gt", "lt", "gte", "lte"}
ALIASES = {"=": "equals", "==": "equals", "!=": "not_equals", "<>": "not_equals", ">": "gt", "<": "lt",
           ">=": "gte", "<=": "lte", "regex": "matches", "empty": "is_empty"}
MATCH_MODES = ("all", "any")


class ConditionError(ValueError):
    """A condition can't be used (shown to the user on save or recorded on the step)."""


def takes_right(op: str) -> bool:
    return OPS.get(op, ("", True))[1]


def _template(v: Any, default: str = "") -> str:
    if v is None:
        return default
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    if not isinstance(v, str):
        raise ConditionError("A condition value must be text")
    if len(v) > MAX_TEMPLATE:
        raise ConditionError("A condition value is too long")
    return v


def _check_regex(pattern: str, case_sensitive: bool) -> None:
    try:
        re.compile(pattern, _flags(case_sensitive))
    except re.error as e:
        raise ConditionError(f"The pattern “{pattern}” isn't a valid regular expression: {e}") from None


def _flags(case_sensitive: bool) -> int:
    return re.MULTILINE | (0 if case_sensitive else re.IGNORECASE)


def normalize_condition(c: Any) -> dict[str, Any]:
    """One condition, cleaned up: ``{left, op, right, case_sensitive}`` (raises ConditionError)."""
    if not isinstance(c, dict):
        raise ConditionError("A condition must be an object")
    op = c.get("op") or "contains"
    if not isinstance(op, str):
        raise ConditionError("Unknown condition operator")
    op = ALIASES.get(op.strip(), op.strip())
    if op not in OPS:
        raise ConditionError(f"Unknown condition operator: {op}")
    left = _template(c.get("left"), DEFAULT_LEFT)
    if not left.strip():
        left = DEFAULT_LEFT
    right = _template(c.get("right"))
    cs = bool(c.get("case_sensitive", False))
    if op == "matches" and "{{" not in right:
        _check_regex(right, cs)
    return {"left": left, "op": op, "right": right, "case_sensitive": cs}


def conditions_of(data: dict[str, Any]) -> list[dict[str, Any]]:
    """The conditions of an IF node's data (a top-level single condition is a list of one)."""
    raw = data.get("conditions")
    if raw is None:
        if any(k in data for k in ("left", "op", "right")):
            raw = [{k: data.get(k) for k in ("left", "op", "right", "case_sensitive") if k in data}]
        else:
            raw = []
    if not isinstance(raw, list):
        raise ConditionError("The conditions must be a list")
    if len(raw) > MAX_CONDITIONS:
        raise ConditionError(f"An IF takes at most {MAX_CONDITIONS} conditions")
    return [normalize_condition(c) for c in raw]


def match_of(data: dict[str, Any]) -> str:
    m = data.get("match") or "all"
    if m not in MATCH_MODES:
        raise ConditionError("Match must be “all” or “any”")
    return m


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Rewrites an IF node's data in place to ``{conditions: [...], match}`` (keeps other keys such as title)."""
    conds = conditions_of(data)
    match = match_of(data)
    for k in ("left", "op", "right", "case_sensitive"):
        data.pop(k, None)
    data["conditions"] = conds
    data["match"] = match
    return data


def number(v: str) -> float | None:
    """A number read from text ("12", " -3.5 ", "1,5", "1e3"); None when it isn't one."""
    s = v.strip().replace("_", "")
    if not s:
        return None
    if "," in s and "." not in s and s.count(",") == 1:
        s = s.replace(",", ".")
    try:
        n = float(s)
    except ValueError:
        return None
    return None if math.isnan(n) else n


def compare(left: str, op: str, right: str = "", case_sensitive: bool = False) -> bool:
    """Applies one operator to two rendered values (raises ConditionError for a bad pattern or operator)."""
    op = ALIASES.get(op, op)
    if op not in OPS:
        raise ConditionError(f"Unknown condition operator: {op}")
    if op == "is_empty":
        return not left.strip()
    if op == "not_empty":
        return bool(left.strip())
    if op == "matches":
        _check_regex(right, case_sensitive)
        return re.search(right, left[:MAX_REGEX_INPUT], _flags(case_sensitive)) is not None
    if op in NUMERIC_OPS:
        a, b = number(left), number(right)
        if a is None or b is None:
            return False
        return {"gt": a > b, "lt": a < b, "gte": a >= b, "lte": a <= b}[op]
    a, b = left.strip(), right.strip()
    if not case_sensitive:
        a, b = a.casefold(), b.casefold()
    if op == "contains":
        return b in a
    if op == "not_contains":
        return b not in a
    if op == "equals":
        return a == b
    if op == "not_equals":
        return a != b
    if op == "starts_with":
        return a.startswith(b)
    return a.endswith(b)  # ends_with


def evaluate(data: dict[str, Any], render: Callable[[str], str]) -> tuple[bool, list[dict[str, Any]]]:
    """Evaluates an IF node's conditions; ``render`` fills a template. Returns the result and, per condition,
    ``{left, op, right, result}`` with the rendered values (or ``error``). Raises ConditionError when nothing can be
    decided (no condition, a bad pattern)."""
    conds = conditions_of(data)
    match = match_of(data)
    if not conds:
        raise ConditionError("Add a condition to this IF")
    details: list[dict[str, Any]] = []
    for c in conds:
        left = render(c["left"])
        right = render(c["right"]) if takes_right(c["op"]) else ""
        d = {"left": left[:2000], "op": c["op"], "right": right[:2000]}
        try:
            d["result"] = compare(left, c["op"], right, c["case_sensitive"])
        except ConditionError as e:
            d["result"], d["error"] = None, str(e)
        details.append(d)
    errors = [d["error"] for d in details if d.get("error")]
    if errors:
        raise ConditionError(errors[0])
    results = [bool(d["result"]) for d in details]
    return (all(results) if match == "all" else any(results)), details


def from_filter(data: dict[str, Any]) -> dict[str, Any]:
    """The IF data that behaves like a legacy "Only if…" filter (whose single exit becomes TRUE).

    The filter continued when the input contained the (trimmed) text, case ignored, or - with no text - when the
    input wasn't empty; ``negate`` inverted it."""
    needle = str(data.get("contains") or "").strip()
    negate = bool(data.get("negate"))
    if needle:
        op = "not_contains" if negate else "contains"
    else:
        op = "is_empty" if negate else "not_empty"
    out = {k: v for k, v in data.items() if k not in ("contains", "negate")}
    out.update(match="all", conditions=[{"left": DEFAULT_LEFT, "op": op, "right": needle, "case_sensitive": False}])
    return out


def describe(c: dict[str, Any]) -> str:
    """One condition in words, e.g. ``{{input}} contains “x”``."""
    label = OPS.get(c.get("op") or "", (c.get("op") or "?", True))[0]
    s = f"{c.get('left') or DEFAULT_LEFT} {label}"
    return f"{s} “{c.get('right') or ''}”" if takes_right(c.get("op") or "") else s
