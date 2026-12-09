"""Set variable: the rules of the SET VARIABLE operator (``op.set_var``) and the global variable store.

Node data::

    {"title"?, "name": "REPORT_DIR", "value": "{{input}}", "scope": "global" | "run"}

- ``name``: an environment-variable-safe name, ``[A-Z_][A-Z0-9_]*`` (at most ``MAX_NAME`` characters). A few
  names the shell and BRAIN2 depend on (``PATH``, ``HOME``... and anything starting with ``BRAIN2_``) are refused.
  An empty name can be saved (the node is still being set up) but the step fails when it runs.
- ``value``: a template (``{{input}}``, ``{{node.<id>}}``, ``{{var.OTHER}}``...), rendered when the step runs.
- ``scope`` (default ``global``):
  - ``run``: only the later steps of the same run see it.
  - ``global``: also kept in ``<home>/internal-workflows/vars.json`` (machine-local, never synced, see
    ``VarStore``): every later terminal step of any run gets it, and every BRAIN2 terminal opened afterwards has it
    in its environment (``TerminalManager`` spawn env). Terminals that are already open are not changed.

The step passes its input on unchanged. Later terminal steps (Run in terminal, Ask an echo with a terminal echo)
get the variables exported before their command (``terminals.with_env``: posix ``export``, fish ``set -x``,
PowerShell ``$env:``); API echoes receive them in their extra context. Templates read them as ``{{var.NAME}}``.
"""

from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

NAME_RE = re.compile(r"[A-Z_][A-Z0-9_]*")
MAX_NAME = 64
MAX_VALUE = 32_000  # rendered value; environments have a size limit
MAX_TEMPLATE = 20_000
SCOPES = ("global", "run")
DEFAULT_SCOPE = "global"
STORE_FILE = "vars.json"
# Names the shell, the terminals or BRAIN2 itself depend on: setting them from a workflow would break terminals.
PROTECTED = frozenset({
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TERM", "TERM_PROGRAM", "COLORTERM", "IFS",
    "PS1", "PS2", "PS4", "LANG", "TMPDIR", "SHLVL", "_",
})


class VarError(ValueError):
    """A SET VARIABLE node (or a variable name) can't be used."""


def check_name(name: Any, *, allow_empty: bool = False) -> str:
    """The name, trimmed; raises VarError when it isn't a usable environment variable name."""
    if not isinstance(name, str):
        raise VarError("The variable name must be text")
    name = name.strip()
    if not name:
        if allow_empty:
            return ""
        raise VarError("Give the variable a name")
    if len(name) > MAX_NAME:
        raise VarError(f"The variable name can have at most {MAX_NAME} characters")
    if not NAME_RE.fullmatch(name):
        raise VarError(f"“{name}” isn't a valid variable name: use capital letters, digits and _ (not starting with a digit)")
    if name in PROTECTED or name.startswith("BRAIN2_"):
        raise VarError(f"{name} is used by the system: pick another name")
    return name


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Cleans the node data in place (fills the defaults; raises VarError) and returns it. An empty name is kept."""
    name = check_name(data.get("name", ""), allow_empty=True)
    value = data.get("value")
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise VarError("The value must be text")
    if len(value) > MAX_TEMPLATE:
        raise VarError(f"The value can have at most {MAX_TEMPLATE} characters")
    scope = data.get("scope") or DEFAULT_SCOPE
    if scope not in SCOPES:
        raise VarError("Scope must be “global” or “run”")
    data.update(name=name, value=value, scope=scope)
    return data


def check_value(value: str) -> str:
    """A rendered value: NUL can't go into an environment; too long values are refused."""
    value = value.replace("\x00", "")
    if len(value) > MAX_VALUE:
        raise VarError(f"The value is too long for a variable ({len(value)} characters, at most {MAX_VALUE})")
    return value


def context_text(env: dict[str, str]) -> str:
    """The variables, described for an API echo's extra (system) context."""
    if not env:
        return ""
    lines = [f"{k}={v}" for k, v in sorted(env.items())]
    return ("Workflow variables (also set as environment variables for terminal steps):\n" + "\n".join(lines))


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class VarStore:
    """Global workflow variables: ``<root>/vars.json`` (machine-local, never synced)::

        {"version": 1, "vars": {"NAME": {"value", "set_at", "workflow_id", "workflow", "node_id"}}}

    An unreadable file counts as empty (and is left on disk until the next set). Thread-safe."""

    def __init__(self, root: Path, publish: Callable[[dict], None] | None = None):
        self.root = Path(root)
        self.publish = publish or (lambda ev: None)
        self._lock = threading.Lock()

    @property
    def path(self) -> Path:
        return self.root / STORE_FILE

    def _read(self) -> dict[str, dict[str, Any]]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        items = raw.get("vars") if isinstance(raw, dict) else None
        if not isinstance(items, dict):
            return {}
        out: dict[str, dict[str, Any]] = {}
        for k, v in items.items():
            if isinstance(k, str) and NAME_RE.fullmatch(k):
                entry = v if isinstance(v, dict) else {"value": v}
                out[k] = {**entry, "value": str(entry.get("value") if entry.get("value") is not None else "")}
        return out

    def _write(self, items: dict[str, dict[str, Any]]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{STORE_FILE}.tmp")
        tmp.write_text(json.dumps({"version": 1, "vars": items}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)

    def values(self) -> dict[str, str]:
        """NAME -> value of every global variable."""
        with self._lock:
            return {k: v["value"] for k, v in self._read().items()}

    def get(self, name: str) -> str | None:
        return self.values().get(name)

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            items = self._read()
        return [{"name": k, **v} for k, v in sorted(items.items())]

    def set(self, name: str, value: str, **meta: Any) -> dict[str, Any]:
        name = check_name(name)
        value = check_value(value)
        entry = {"value": value, "set_at": now_iso(), **{k: v for k, v in meta.items() if v is not None}}
        with self._lock:
            items = self._read()
            items[name] = entry
            self._write(items)
        self.publish({"type": "workflow.vars"})
        return {"name": name, **entry}

    def delete(self, name: str) -> bool:
        with self._lock:
            items = self._read()
            if name not in items:
                return False
            del items[name]
            self._write(items)
        self.publish({"type": "workflow.vars"})
        return True
