"""Run in terminal: the rules of the ``terminal.run`` DO node (and of the older ``repo.command`` it supersedes).

Node data::

    {"title"?, "command": "git status", "folder": {"kind": "vault" | "repo", "id": "..."} | {"kind": "path",
     "path": "~/projects"} | null, "terminal": "shared" | "new" | "repo", "timeout_min": 10, "fail_on_nonzero": true}

- ``command``: a template (``{{input}}``, ``{{node.<id>}}``, ``{{var.NAME}}``...) typed into a visible BRAIN2 terminal,
  in the user's own shell. It can be empty while the workflow is drafted; the step fails when it runs without one.
- ``folder``: where the command runs: a vault, a registered repo or a folder path (a template too, ``~`` allowed);
  empty = the user's home folder.
- ``terminal`` (default ``shared``):
  - ``shared``: the workflow's own terminal tab (key ``wf:<workflow id>``), reused by every run and step.
  - ``new``: a new terminal tab for each run of the step.
  - ``repo``: the repo's terminal tab (only with a repo folder), the one the repo's own actions use.
- ``timeout_min`` (default 10, 1 to 1440): how long the step waits (its turn in a busy terminal included). After it
  the command is interrupted (Ctrl+C) and the step fails with the end of its output.
- ``fail_on_nonzero`` (default true): a non-zero exit code fails the step; off, the run goes on.

The step's output is what the command printed (``MAX_OUTPUT`` characters at most, its end kept); the exit code is
``{{node.<id>.code}}``. Variables set by SET VARIABLE are exported before the command (for this command only).
Steps typing into the same terminal at the same time take turns. The step never switches the active terminal tab or
takes the focus: the terminal shows the command as it runs, and the user opens it when they want to.

Older ``repo.command`` nodes (``{repo_id, command}``, no ``folder``) run as before: in the repo's terminal, no
timeout (only the echoed command line is now left out of their output). Once edited in the new inspector they are stored in this shape (``repo_id``
kept in step with the folder) and run like ``terminal.run``.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from ..terminals import strip_ansi

_ECHO_RE = re.compile(r"b2done\s+[0-9a-f]+\b")
# What strip_ansi leaves: two-character escapes (ESC > keypad, ESC = ...) and charset switches (ESC ( B).
_ESC_RE = re.compile(r"\x1b[()*+\-./][ -~]|\x1b[ -~]?")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")

TERMINALS = ("shared", "new", "repo")
DEFAULT_TERMINAL = "shared"
FOLDER_KINDS = ("vault", "repo", "path")
DEFAULT_TIMEOUT_MIN = 10
MAX_TIMEOUT_MIN = 24 * 60
MAX_COMMAND = 20_000
MAX_PATH = 4096
MAX_OUTPUT = 100_000
SECONDS_PER_MINUTE: float = 60  # (tests shorten it)


class RunTerminalError(ValueError):
    """A Run in terminal node can't be saved or run."""


def is_legacy(node_type: str, d: dict[str, Any]) -> bool:
    """An older Run in terminal node (``repo.command`` without the new settings): it runs exactly as before."""
    return node_type == "repo.command" and "folder" not in d


def legacy_view(d: dict[str, Any]) -> dict[str, Any]:
    """How an older ``repo.command`` node reads in the new shape (its repo as the folder, the repo's terminal)."""
    repo = d.get("repo_id") if isinstance(d.get("repo_id"), str) else ""
    return {"command": d.get("command") if isinstance(d.get("command"), str) else "",
            "folder": {"kind": "repo", "id": repo} if repo else None,
            "terminal": "repo" if repo else DEFAULT_TERMINAL,
            "timeout_min": DEFAULT_TIMEOUT_MIN, "fail_on_nonzero": True}


def timeout_of(d: dict[str, Any]) -> int:
    raw = d.get("timeout_min")
    if raw is None or raw == "":
        return DEFAULT_TIMEOUT_MIN
    if isinstance(raw, bool):
        raise RunTerminalError("The timeout is a number of minutes")
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise RunTerminalError("The timeout is a number of minutes") from None
    if value != value or value < 1 or value > MAX_TIMEOUT_MIN:  # NaN, out of range
        raise RunTerminalError(f"The timeout must be between 1 and {MAX_TIMEOUT_MIN} minutes")
    return int(round(value))


def normalize(d: dict[str, Any]) -> dict[str, Any]:
    """Checks and fills a node's data in place (and returns it)."""
    command = d.get("command")
    if command is None:
        command = ""
    if not isinstance(command, str):
        raise RunTerminalError("The command must be text")
    if len(command) > MAX_COMMAND:
        raise RunTerminalError(f"The command can have at most {MAX_COMMAND:,} characters")
    d["command"] = command
    folder = d.get("folder")
    if not folder or not isinstance(folder, dict):
        d["folder"] = None
    else:
        kind = folder.get("kind")
        if kind not in FOLDER_KINDS:
            raise RunTerminalError("The folder must be a vault, a repo or a folder path")
        if kind == "path":
            path = folder.get("path") or ""
            if not isinstance(path, str):
                raise RunTerminalError("The folder path must be text")
            if len(path) > MAX_PATH:
                raise RunTerminalError("The folder path is too long")
            d["folder"] = {"kind": "path", "path": path.strip()} if path.strip() else None
        else:
            fid = folder.get("id") or ""
            if not isinstance(fid, str):
                raise RunTerminalError("The folder must be a vault, a repo or a folder path")
            d["folder"] = {"kind": kind, "id": fid} if fid else None
    terminal = d.get("terminal") or DEFAULT_TERMINAL
    if terminal not in TERMINALS:
        raise RunTerminalError("Terminal: pick the workflow's terminal, a new terminal or the repo's terminal")
    if terminal == "repo" and (d["folder"] or {}).get("kind") != "repo":
        terminal = DEFAULT_TERMINAL  # the repo's terminal only exists with a repo folder
    d["terminal"] = terminal
    d["timeout_min"] = timeout_of(d)
    fail = d.get("fail_on_nonzero", True)
    if fail is None:
        fail = True
    if not isinstance(fail, bool):
        raise RunTerminalError("“Fail on a non-zero exit code” is on or off")
    d["fail_on_nonzero"] = fail
    return d


def check(node_type: str, d: dict[str, Any]) -> dict[str, Any]:
    """Validates a node's data when the workflow is saved. Older ``repo.command`` nodes are left exactly as they
    are; the others are stored in their clean form (with ``repo_id`` following a repo folder, so a BRAIN2 from
    before this node still finds the repo)."""
    if is_legacy(node_type, d):
        if d.get("command") is not None and not isinstance(d.get("command"), str):
            raise RunTerminalError("The command must be text")
        return d
    normalize(d)
    if node_type == "repo.command":
        folder = d.get("folder") or {}
        if folder.get("kind") == "repo":
            d["repo_id"] = folder["id"]
    return d


def terminal_key(workflow_id: str, mode: str, run_id: str = "", node_id: str = "") -> str:
    """The key of the terminal a step types into (``shared`` / ``new``; the repo's own key is the repos')."""
    if mode == "new":
        return f"wf:{workflow_id}:{run_id}:{node_id}"
    return f"wf:{workflow_id}"


def terminal_title(workflow: str, mode: str, step: str) -> str:
    return f"{step} · {workflow}" if mode == "new" else f"Workflow · {workflow}"


def resolve_path(raw: str) -> Path:
    """A folder path typed in the node: ``~`` expanded; it must be an existing absolute folder."""
    p = Path(raw.strip()).expanduser()
    if not p.is_absolute():
        raise RunTerminalError(f"“{raw.strip()}” is not a full folder path (start it with / or ~)")
    if not p.is_dir():
        raise RunTerminalError(f"The folder “{p}” doesn't exist")
    return p


def _plain(raw: str) -> str:
    """Terminal text as plain lines: escape sequences gone (colors, cursor moves, keypad / charset switches),
    backspaces applied (a line editor redrawing what was typed), carriage returns and other control characters
    dropped."""
    text = strip_ansi(raw or "").replace("\r\n", "\n")
    text = _ESC_RE.sub("", text)
    out: list[str] = []
    for ch in text:
        if ch == "\x08":
            if out and out[-1] != "\n":
                out.pop()
        elif ch == "\n" or ch == "\t" or not _CTRL_RE.match(ch):
            out.append(ch)
    return "".join(out)


def clean_output(raw: str, job_id: str | None) -> str:
    """The command's own output from what the terminal showed. Everything up to the end of the echoed command
    line (the line that ends with the internal ``; b2done <job> $?``; without a job id, the last such line) is left
    out, and so are escape and control sequences, backspaces (applied) and trailing blank lines."""
    text = _plain(raw)
    hits: list[re.Match[str]] = []
    if job_id:
        hits = list(re.finditer(r"b2done\s+" + r"\s*".join(map(re.escape, job_id)) + r"\b", text))
    if not job_id or not hits:  # the job is unknown (or its line was garbled): the last echoed command line
        hits = list(_ECHO_RE.finditer(text))
    if hits:
        nl = text.find("\n", hits[-1].start())
        text = "" if nl == -1 else text[nl + 1:]
    lines = [line.rstrip() for line in text.split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    while lines and not lines[0]:
        lines.pop(0)
    return "\n".join(lines)


def cap(text: str, limit: int = MAX_OUTPUT) -> str:
    """At most ``limit`` characters: the end is kept (where a command reports how it went)."""
    if len(text) <= limit:
        return text
    cut = len(text) - limit
    return f"[… {cut:,} earlier characters left out]\n" + text[cut:]


def interrupt(term: Any, job: Any, grace: float = 10.0) -> None:
    """Stops a command that ran out of time or whose run was stopped: Ctrl+C, again after a moment. A job whose
    end is still not reported after ``grace`` seconds is ended here (code 130), so nothing waits on it forever."""
    try:
        term.write("\x03")
    except Exception:  # noqa: BLE001 - the terminal is gone
        return
    first = min(3.0, grace / 3)
    for i, wait in enumerate((first, grace - first)):
        try:
            job.future.result(timeout=wait)
            return
        except Exception:  # noqa: BLE001 - still running
            pass
        if i == 0:
            try:
                term.write("\x03")
            except Exception:  # noqa: BLE001
                return
    try:
        job.future.set_result({"code": 130, "output": "Interrupted"})
    except Exception:  # noqa: BLE001 - it ended meanwhile
        pass


def partial(term: Any, job: Any) -> str:
    """What a still running command printed so far (empty when the terminal can't tell)."""
    read = getattr(term, "output_since", None)
    try:
        return clean_output(read(job), getattr(job, "id", None)) if read else ""
    except Exception:  # noqa: BLE001
        return ""


