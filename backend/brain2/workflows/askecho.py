"""Ask an echo: the rules of the ``agent`` DO node (the stored type string never changes).

Node data::

    {"title"?, "echo_id": "...", "prompt": "{{input}}", "folder": {"kind": "vault" | "repo", "id": "..."} | null,
     "timeout_min": 60, "output": "full" | "last"}

- ``echo_id``: the echo (API or terminal agent) that does the work. It can be empty while the workflow is drafted;
  the step fails with a clear message when it runs without one.
- ``prompt``: a template (``{{input}}``, ``{{node.<id>}}``, ``{{var.NAME}}``...). When it doesn't use ``{{input}}``,
  the previous step's result is added below it, so the echo always sees what it works on.
- ``folder``: where a terminal agent works (a vault or a repo); empty = the echo's own folder (or home).
- ``timeout_min`` (default 60, 1 to 1440): how long the step waits for the echo. A run waiting in the queue of a
  busy terminal echo waits at most this long too. When it is over the step fails with a clear error and a terminal
  agent is interrupted (Ctrl+C), so the next queued run gets a free terminal.
- ``output`` (default ``full``): ``full`` = everything the echo printed; ``last`` = only its last message
  (``last_message``): Codex writes it to a file itself, other terminal agents' output is cut to its last block.

Nodes from before wave 4 store only ``echo_id``, ``prompt`` and ``folder``: they run as before (their fixed timeout
was 60 minutes, the full output). Saving a workflow never rewrites them (``check``): the defaults are only applied
when the step runs.

A terminal echo has one terminal tab (``echo:<id>``): runs that ask the same terminal echo at the same time are
queued (``EchoService``) instead of typing into a busy terminal. The step never switches the active terminal tab or
takes the focus: the echo's terminal is only revealed when the user asks for it.
"""

from __future__ import annotations

import re
from typing import Any

from ..terminals import strip_ansi

OUTPUTS = ("full", "last")
DEFAULT_OUTPUT = "full"
DEFAULT_PROMPT = "{{input}}"
DEFAULT_TIMEOUT_MIN = 60
MAX_TIMEOUT_MIN = 24 * 60
MAX_PROMPT = 200_000
FOLDER_KINDS = ("vault", "repo")
SECONDS_PER_MINUTE: float = 60  # (tests shorten it)
TAIL_LINES = 20
TAIL_CHARS = 2000


class AskEchoError(ValueError):
    """An Ask an echo node can't be saved or run."""


def normalize(d: dict[str, Any]) -> dict[str, Any]:
    """Checks and fills a node's data in place (and returns it)."""
    echo_id = d.get("echo_id") or ""
    if not isinstance(echo_id, str):
        raise AskEchoError("Pick the echo for this step")
    d["echo_id"] = echo_id
    prompt = d.get("prompt")
    if prompt is None or prompt == "":
        prompt = DEFAULT_PROMPT
    if not isinstance(prompt, str):
        raise AskEchoError("The prompt must be text")
    if len(prompt) > MAX_PROMPT:
        raise AskEchoError(f"The prompt can have at most {MAX_PROMPT:,} characters")
    d["prompt"] = prompt
    folder = d.get("folder")
    if not folder or not isinstance(folder, dict) or not folder.get("id"):
        d["folder"] = None
    else:
        if folder.get("kind") not in FOLDER_KINDS or not isinstance(folder.get("id"), str):
            raise AskEchoError("The working folder must be a vault or a repo")
        d["folder"] = {"kind": folder["kind"], "id": folder["id"]}
    d["timeout_min"] = timeout_of(d)
    output = d.get("output") or DEFAULT_OUTPUT
    if output not in OUTPUTS:
        raise AskEchoError("Output: pick the full output or the last message")
    d["output"] = output
    return d


def check(d: dict[str, Any]) -> dict[str, Any]:
    """Validates a node's data when the workflow is saved. Only the new settings that are present are stored in
    their clean form (a timeout typed as "30" becomes 30); everything else is kept exactly as it was."""
    clean = normalize(dict(d))
    for key in ("timeout_min", "output"):
        if key in d:
            d[key] = clean[key]
    return d


def timeout_of(d: dict[str, Any]) -> int:
    """The step's timeout in minutes (default 60)."""
    raw = d.get("timeout_min")
    if raw is None or raw == "":
        return DEFAULT_TIMEOUT_MIN
    if isinstance(raw, bool):
        raise AskEchoError("The timeout is a number of minutes")
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise AskEchoError("The timeout is a number of minutes") from None
    if value != value or value < 1 or value > MAX_TIMEOUT_MIN:  # NaN, out of range
        raise AskEchoError(f"The timeout must be between 1 and {MAX_TIMEOUT_MIN} minutes")
    return int(round(value))


def minutes(n: float) -> str:
    n = int(round(n))
    if n % 60 == 0 and n >= 60:
        h = n // 60
        return f"{h} hour{'s' if h != 1 else ''}"
    return f"{n} minute{'s' if n != 1 else ''}"


def duration(seconds: float) -> str:
    """A timeout as people say it: "45 seconds", "5 minutes", "2 hours"."""
    if seconds < 60:
        n = max(1, int(round(seconds)))
        return f"{n} second{'s' if n != 1 else ''}"
    return minutes(seconds / 60)


def tail(text: str, lines: int = TAIL_LINES, chars: int = TAIL_CHARS) -> str:
    """The end of an output (for error messages): its last non-empty lines, at most ``chars`` characters."""
    rows = [ln.rstrip() for ln in strip_ansi(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    while rows and not rows[-1].strip():
        rows.pop()
    out = "\n".join(rows[-lines:]).strip("\n")
    if len(out) > chars:
        out = "…" + out[-(chars - 1):]
    return out


_BLANKS = re.compile(r"\n\s*\n")


def last_message(text: str) -> str:
    """The agent's last message in an output that holds more (tool calls, logs): its last block of text
    (blocks are separated by blank lines)."""
    clean = strip_ansi(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not clean:
        return ""
    blocks = [b.strip() for b in _BLANKS.split(clean) if b.strip()]
    return blocks[-1] if blocks else clean


def context_text(workflow: str, step: str, trigger: str = "", folder: str | None = None) -> str:
    """What the echo is told about the workflow it runs in (added to its standing instructions)."""
    parts = [f"You are running as the step “{step}” of the BRAIN2 workflow “{workflow}”."]
    if trigger.strip():
        first = trigger.strip().splitlines()[0][:200]
        parts.append(f"The run was started by: {first}")
    if folder:
        parts.append(f"Work in this folder: {folder}")
    parts.append("Answer with the result only: it is passed to the next step.")
    return " ".join(parts)


def exit_error(label: str, echo: str, code: Any, output: str) -> str:
    """The step's error when the echo ends with a non-zero exit code: the code and the end of its output."""
    end = tail(output)
    msg = f"{label}: {echo} stopped with exit code {code}"
    return f"{msg}. Last lines of its output:\n{end}" if end else f"{msg} (it printed nothing)"
