"""Cases: the rules of the CASE operator (``op.case``): several labelled groups of conditions in one node.

Node data::

    {"title"?, "match": "first" | "any",
     "cases": [{"label": "Urgent", "mode": "all" | "any",
                "conditions": [{"left", "op", "right", "case_sensitive"}, ...]}, ...]}

Each case is a group of IF conditions (``conditions.py``: same operators, same templates); its ``mode`` says
whether every condition (``all``) or at least one (``any``) must hold. A case stored with ``match`` instead of
``mode`` (the IF spelling) is read the same way. A case without a label is called "Case <n>".

``match`` (the node's):

- ``first`` (default): the cases are tried top to bottom and the first one that holds wins; the cases below it
  are not evaluated.
- ``any``: every case is evaluated; all the ones that hold are matched.

The CASE node passes its input on unchanged. It leaves by ``true`` when a case matched, ``false`` otherwise. The
matched case label is available to later nodes as ``{{node.<id>.case}}`` (``{{node."Name".case}}``); with
``match = any`` and several matches, the labels are joined with ", " in case order. With no match it's empty.
"""

from __future__ import annotations

from typing import Any, Callable

from . import conditions as condlib

MAX_CASES = 20
MAX_LABEL = 80
MATCH_MODES = ("first", "any")
CASE_MODES = condlib.MATCH_MODES  # all | any
LABEL_JOIN = ", "


class CaseError(condlib.ConditionError):
    """A CASE node can't be used (shown on save or recorded on the step)."""


def default_label(i: int) -> str:
    return f"Case {i + 1}"


def normalize_case(c: Any, i: int) -> dict[str, Any]:
    """One case, cleaned up: ``{label, mode, conditions}`` (raises CaseError)."""
    if not isinstance(c, dict):
        raise CaseError(f"{default_label(i)} must be an object")
    label = c.get("label")
    if label is not None and not isinstance(label, str):
        raise CaseError(f"The label of {default_label(i)} must be text")
    label = (label or "").strip()[:MAX_LABEL] or default_label(i)
    mode = c.get("mode", c.get("match")) or "all"
    if mode not in CASE_MODES:
        raise CaseError(f"{label}: match must be “all” or “any”")
    raw = c.get("conditions")
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise CaseError(f"{label}: the conditions must be a list")
    if len(raw) > condlib.MAX_CONDITIONS:
        raise CaseError(f"{label}: a case takes at most {condlib.MAX_CONDITIONS} conditions")
    try:
        conds = [condlib.normalize_condition(x) for x in raw]
    except condlib.ConditionError as e:
        raise CaseError(f"{label}: {e}") from None
    return {"label": label, "mode": mode, "conditions": conds}


def cases_of(data: dict[str, Any]) -> list[dict[str, Any]]:
    raw = data.get("cases")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise CaseError("The cases must be a list")
    if len(raw) > MAX_CASES:
        raise CaseError(f"A CASE takes at most {MAX_CASES} cases")
    return [normalize_case(c, i) for i, c in enumerate(raw)]


def match_of(data: dict[str, Any]) -> str:
    m = data.get("match") or "first"
    if m not in MATCH_MODES:
        raise CaseError("Match must be “first” or “any”")
    return m


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Rewrites a CASE node's data in place to ``{cases: [...], match}`` (keeps other keys such as title)."""
    cases = cases_of(data)
    data["match"] = match_of(data)
    data["cases"] = cases
    return data


def evaluate_case(case: dict[str, Any], render: Callable[[str], str]) -> tuple[bool, list[dict[str, Any]]]:
    """One case's result and per-condition details (raises CaseError when it can't be decided)."""
    if not case["conditions"]:
        raise CaseError(f"{case['label']}: add a condition to this case")
    try:
        return condlib.evaluate({"conditions": case["conditions"], "match": case["mode"]}, render)
    except condlib.ConditionError as e:
        raise CaseError(f"{case['label']}: {e}") from None


def evaluate(data: dict[str, Any], render: Callable[[str], str]) -> tuple[list[str], list[dict[str, Any]]]:
    """Evaluates a CASE node: the labels of the matched cases (in case order; at most one with ``first``) and,
    per evaluated case, ``{label, result}``. Raises CaseError when there's no case or a case can't be decided."""
    cases = cases_of(data)
    match = match_of(data)
    if not cases:
        raise CaseError("Add a case to this CASE")
    matched: list[str] = []
    details: list[dict[str, Any]] = []
    for c in cases:
        ok, _ = evaluate_case(c, render)
        details.append({"label": c["label"], "result": ok})
        if ok:
            matched.append(c["label"])
            if match == "first":
                break
    return matched, details


def label_of(matched: list[str]) -> str:
    """The value of ``{{node.<id>.case}}``."""
    return LABEL_JOIN.join(matched)
