"""Integrated terminals.

Every terminal runs the user's own shell (login shell on macOS/Linux, PowerShell
on Windows) inside a pseudo terminal, so all of the user's configuration —
PATH, git credential helpers, SSH agent, ``gh`` auth, prompts, aliases — just
works. The UI renders the stream with xterm.js.

Actions the app performs on the user's behalf (clone, fetch, push, sync, ...)
are *typed into* one of these terminals, so the user always sees exactly what
ran. To know when such a command finished (and with which exit code) we define
a tiny helper function ``b2done`` when the shell starts; each job's command line
ends with ``; b2done <job> <status>``, which prints an invisible OSC escape
sequence that we strip from the stream.
"""

from __future__ import annotations

import os
import re
import shlex
import shutil
import sys
import threading
import time
import uuid
from concurrent.futures import Future
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

IS_WINDOWS = sys.platform == "win32"
MAX_BUFFER = 512 * 1024  # scrollback kept for (re)attaching clients
MARK_RE = re.compile(rb"\x1b\]7337;([^;\x07]*);([^\x07]*)\x07")
MARK_PREFIX = b"\x1b]7337;"
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r")


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


# --------------------------------------------------------------------------- shells
def default_shell() -> list[str]:
    """The user's default shell, started as a login shell where that makes sense."""
    if IS_WINDOWS:
        for exe in ("pwsh.exe", "powershell.exe"):
            found = shutil.which(exe)
            if found:
                return [found, "-NoLogo"]
        return [os.environ.get("COMSPEC", "cmd.exe")]
    shell = os.environ.get("SHELL") or ""
    if not shell or not Path(shell).exists():
        try:
            import pwd

            shell = pwd.getpwuid(os.getuid()).pw_shell
        except Exception:  # pragma: no cover - exotic systems
            shell = "/bin/sh"
    return [shell, "-l"]


def shell_flavor(argv: list[str]) -> str:
    name = Path(argv[0]).name.lower().removesuffix(".exe")
    if name in ("pwsh", "powershell"):
        return "powershell"
    if name == "fish":
        return "fish"
    if name == "cmd":
        return "cmd"
    return "posix"


def quote(arg: str, flavor: str) -> str:
    """Quote one argument for the given shell."""
    if flavor == "powershell":
        return "'" + arg.replace("'", "''") + "'"
    if flavor == "cmd":
        return '"' + arg.replace('"', '""') + '"'
    return shlex.quote(arg)


def command_line(argv: list[str], flavor: str) -> str:
    """Build a readable command line: plain words stay unquoted."""
    safe = re.compile(r"^[A-Za-z0-9_@%+=:,./~-]+$")
    parts = []
    for i, a in enumerate(argv):
        # URLs are always quoted: zsh's url-quote-magic (oh-my-zsh) escapes the characters typed
        # after an unquoted URL, which turned "url; b2done" into "url\; b2done".
        if "://" in a and flavor in ("posix", "fish") and "'" not in a and "\\" not in a:
            parts.append(f"'{a}'")
        elif safe.match(a) and not (flavor == "powershell" and i > 0 and a.startswith("@")):
            parts.append(a)
        else:
            parts.append(quote(a, flavor))
    if flavor == "powershell" and parts and parts[0] != argv[0]:
        parts[0] = "& " + parts[0]  # a quoted program name needs the call operator
    return " ".join(parts)


# --------------------------------------------------------------------------- environment variables
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]+")


def env_value(value: str, flavor: str) -> str:
    """``value`` as one shell word for ``flavor``. Control characters (line breaks, tabs...) are written as
    escapes so the command stays on one line: posix ``$'\\n'``, fish ``\\n`` (outside quotes), PowerShell
    ``[char]10``."""
    value = value.replace("\x00", "")
    if flavor == "cmd":
        return value.replace("\r", "").replace("\n", " ")
    parts: list[str] = []
    pos = 0
    for m in _CONTROL_RE.finditer(value):
        if m.start() > pos:
            parts.append(_quote_text(value[pos:m.start()], flavor))
        parts.extend(_control(c, flavor) for c in m.group(0))
        pos = m.end()
    if pos < len(value) or not parts:
        parts.append(_quote_text(value[pos:], flavor))
    if flavor == "powershell":
        if len(parts) == 1:
            return parts[0]
        if parts[0].startswith("[char]"):
            parts.insert(0, "''")  # a string first, so + joins text (char + string would not)
        return "(" + " + ".join(parts) + ")"
    return "".join(parts)


def _quote_text(text: str, flavor: str) -> str:
    if flavor == "fish":  # inside fish single quotes only \\ and \' are escapes
        return "'" + text.replace("\\", "\\\\").replace("'", "\\'") + "'"
    if flavor == "posix":
        return "'" + text.replace("'", "'\"'\"'") + "'"
    return quote(text, flavor)


def _control(c: str, flavor: str) -> str:
    named = {"\n": "n", "\t": "t", "\r": "r"}
    if flavor == "powershell":
        return f"[char]{ord(c)}"
    if flavor == "fish":
        return "\\" + named[c] if c in named else f"\\x{ord(c):02x}"
    return "$'\\" + named[c] + "'" if c in named else f"$'\\x{ord(c):02x}'"  # posix: ANSI-C quoting


def export_line(name: str, value: str, flavor: str) -> str:
    """One statement that sets ``name`` for the shell and the programs it starts."""
    if flavor == "powershell":
        return f"$env:{name} = {env_value(value, flavor)}"
    if flavor == "fish":
        return f"set -x {name} {env_value(value, flavor)}"
    if flavor == "cmd":
        return f'set "{name}={env_value(value, flavor)}"'
    return f"export {name}={env_value(value, flavor)}"


def with_env(cmd: str, env: dict[str, str] | None, flavor: str) -> str:
    """``cmd`` with ``env`` set for this command only, so a reused terminal's own shell is left as it was:
    posix runs it in a subshell, fish in a ``begin`` block with local exports, PowerShell saves the old values,
    sets them, runs the command and puts the old values back (removing the ones that weren't set), keeping the
    command's status in ``$__b2ok`` / ``$__b2code`` (``Terminal.run`` reports those: see ``PS_ENV_SUFFIX``)."""
    if not env:
        return cmd
    items = sorted(env.items())
    if flavor == "fish":
        sets = "; ".join(f"set -lx {k} {env_value(v, flavor)}" for k, v in items)
        return f"begin; {sets}; {cmd}; end"
    if flavor == "powershell":
        names = ", ".join(quote(k, flavor) for k, _ in items)
        sets = "; ".join(export_line(k, v, flavor) for k, v in items)
        return ("$__b2ok = $false; $__b2code = 1; $__b2env = @{}; "
                f"foreach ($__b2k in @({names})) {{ $__b2env[$__b2k] = [Environment]::GetEnvironmentVariable($__b2k) }}; "
                f"try {{ {sets}; {cmd}; $__b2ok = $?; $__b2code = $LASTEXITCODE }} "
                "catch { $__b2ok = $false; $__b2code = 1; $Host.UI.WriteErrorLine(\"$_\") } "
                "finally { foreach ($__b2k in $__b2env.Keys) "
                "{ [Environment]::SetEnvironmentVariable($__b2k, $__b2env[$__b2k]) } }; "
                "$global:LASTEXITCODE = $__b2code")
    if flavor == "cmd":
        return " & ".join(export_line(k, v, flavor) for k, v in items) + f" & {cmd}"
    return "(" + "; ".join(export_line(k, v, flavor) for k, v in items) + f"; {cmd})"


def unset_line(names: Iterable[str], flavor: str) -> str:
    """One statement that removes ``names`` from the shell for good (global variables that were cleared or
    replaced after the terminal started with them), or "" when there are none."""
    names = sorted(set(names))
    if not names:
        return ""
    if flavor == "powershell":
        return "; ".join(f"Remove-Item Env:{n} -ErrorAction SilentlyContinue" for n in names)
    if flavor == "fish":
        return "; ".join(f"set -e {n} 2>/dev/null" for n in names)
    if flavor == "cmd":
        return " & ".join(f'set "{n}="' for n in names)
    return "unset " + " ".join(names)


# Startup script typed into every new shell. Everything echoed before the "ready" marker is
# dropped from the stream, so the user never sees it: we define the ``b2done`` helper, move to
# the requested folder (rc files may have changed directory), leave any Python virtual env the
# rc files activated, then clear the screen so the terminal opens clean.
INIT = {
    "posix": (
        " b2done() {{ printf '\\033]7337;%s;%s\\007' \"$1\" \"$2\"; }};{cd}"
        " if type deactivate >/dev/null 2>&1; then deactivate >/dev/null 2>&1; fi;"
        " if [ -n \"$CONDA_PREFIX\" ] && [ \"${{CONDA_SHLVL:-0}}\" -gt 0 ] 2>/dev/null; then"
        " while [ \"${{CONDA_SHLVL:-0}}\" -gt 0 ]; do conda deactivate >/dev/null 2>&1 || break; done; fi;"
        " unset VIRTUAL_ENV;"
        " printf '\\033]7337;ready;0\\007'; clear\r"
    ),
    "fish": (
        " function b2done; printf '\\e]7337;%s;%s\\a' $argv[1] $argv[2]; end;{cd}"
        " functions -q deactivate; and deactivate >/dev/null 2>&1;"
        " set -q CONDA_PREFIX; and type -q conda; and conda deactivate >/dev/null 2>&1;"
        " set -e VIRTUAL_ENV;"
        " printf '\\e]7337;ready;0\\a'; clear\r"
    ),
    "powershell": (
        " function b2done($i, $ok, $c) {{ if ($ok) {{ $c = 0 }} elseif (-not $c) {{ $c = 1 }}; "
        "[Console]::Write([char]27 + ']7337;' + $i + ';' + $c + [char]7) }};{cd}"
        " if (Get-Command deactivate -ErrorAction SilentlyContinue) {{ deactivate }};"
        " if ($env:CONDA_PREFIX -and (Get-Command conda -ErrorAction SilentlyContinue)) {{ conda deactivate *> $null }};"
        " Remove-Item Env:VIRTUAL_ENV -ErrorAction SilentlyContinue;"
        " [Console]::Write([char]27 + ']7337;ready;0' + [char]7); Clear-Host\r"
    ),
}


def init_script(flavor: str, cwd: str | None) -> str:
    cd = ""
    if cwd:
        if flavor == "powershell":
            cd = f" Set-Location -LiteralPath {quote(cwd, flavor)};"
        else:
            cd = f" cd {quote(cwd, flavor)} 2>/dev/null;" if flavor == "posix" else f" cd {quote(cwd, flavor)};"
    return INIT[flavor].format(cd=cd)


SUFFIX = {
    "posix": " ; b2done {id} $?",
    "fish": " ; b2done {id} $status",
    "powershell": " ; b2done {id} $? $LASTEXITCODE",
}
# PowerShell after ``with_env``: the command's status was kept before the old variables were put back.
PS_ENV_SUFFIX = " ; b2done {id} $__b2ok $__b2code"


def terminal_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("ELECTRON_", "VITE_", "BRAIN2_TOKEN"))}
    env.pop("PYTHONUNBUFFERED", None)
    # BRAIN2's backend may itself run inside a virtual env: never leak it into the user's shell.
    venv = env.pop("VIRTUAL_ENV", None)
    for k in ("VIRTUAL_ENV_PROMPT", "PYTHONHOME", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "CONDA_SHLVL",
              "CONDA_PROMPT_MODIFIER", "_OLD_VIRTUAL_PATH", "_OLD_VIRTUAL_PS1"):
        env.pop(k, None)
    if venv:
        bindir = os.path.join(venv, "Scripts" if IS_WINDOWS else "bin")
        parts = env.get("PATH", "").split(os.pathsep)
        env["PATH"] = os.pathsep.join(p for p in parts if os.path.normpath(p) != os.path.normpath(bindir))
    env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "TERM_PROGRAM": "BRAIN2"})
    if not IS_WINDOWS:
        env.setdefault("LANG", "en_US.UTF-8")
    return env


# --------------------------------------------------------------------------- pty backends
class _Pty:
    def __init__(self, argv: list[str], cwd: str, env: dict[str, str], cols: int, rows: int):
        if IS_WINDOWS:  # pragma: no cover - exercised on Windows only
            from winpty import PtyProcess  # type: ignore[import-not-found]

            self._p = PtyProcess.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))
            self._text = True
        else:
            import warnings

            from ptyprocess import PtyProcess

            with warnings.catch_warnings():  # fork+exec right away: safe despite our threads
                warnings.simplefilter("ignore", DeprecationWarning)
                self._p = PtyProcess.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))
            self._text = False
        self.pid = self._p.pid

    def read(self) -> bytes:
        data = self._p.read(65536)
        return data.encode("utf-8", "replace") if isinstance(data, str) else data

    def write(self, data: str) -> None:
        self._p.write(data if self._text else data.encode("utf-8"))

    def resize(self, cols: int, rows: int) -> None:
        self._p.setwinsize(rows, cols)

    def alive(self) -> bool:
        return self._p.isalive()

    def kill(self) -> None:
        try:
            self._p.terminate(force=True)
        except Exception:
            pass


# --------------------------------------------------------------------------- terminals
@dataclass
class Job:
    id: str
    command: str
    start: int  # buffer offset when the job was submitted
    future: Future = field(default_factory=Future)
    # Buffer offset where the command itself started running (its "start" marker): the output begins
    # here, after the echoed command line and whatever prompt the shell printed (dash prints it late).
    begin: int | None = None


class TerminalError(Exception):
    status = 400


class Terminal:
    def __init__(self, manager: "TerminalManager", tid: str, title: str, cwd: str, key: str | None,
                 shell: list[str], cols: int = 100, rows: int = 24):
        self.manager = manager
        self.id = tid
        self.title = title
        self.cwd = cwd
        self.key = key
        self.shell = shell
        self.flavor = shell_flavor(shell)
        self.created_at = time.time()
        # A background terminal (git syncs) runs out of sight: it is not listed until something shows it.
        self.background = False
        self.exit_code: int | None = None
        self._buffer = bytearray()
        self._dropped = 0  # bytes trimmed from the front of the buffer
        self._carry = b""
        self._subs: list[Callable[[bytes], None]] = []
        self._lock = threading.RLock()
        self._jobs: dict[str, Job] = {}
        self._ready = threading.Event()
        self._pre: bytearray = bytearray()  # output swallowed until the helper is installed
        self._manager = manager
        spawn = manager.spawn_env()
        # Global variables this shell started with: removed again once they are cleared (``run``).
        self._spawned: set[str] = set(spawn)
        self._pty = _Pty(shell, cwd, {**terminal_env(), **spawn}, cols, rows)
        threading.Thread(target=self._reader, name=f"term-{tid}", daemon=True).start()
        if self.flavor in INIT:
            self._pty.write(init_script(self.flavor, cwd))
            threading.Timer(4.0, self._force_ready).start()
        else:
            self._ready.set()

    # ------------------------------------------------------------ io
    def _force_ready(self) -> None:
        if not self._ready.is_set():
            with self._lock:
                pre, self._pre = bytes(self._pre), bytearray()
                self._ready.set()
            self._emit(pre)

    def _reader(self) -> None:
        while True:
            try:
                data = self._pty.read()
            except (EOFError, OSError):
                break
            if not data:
                if not self._pty.alive():
                    break
                continue
            self._feed(data)
        self.exit_code = 0
        for job in list(self._jobs.values()):
            if not job.future.done():
                job.future.set_result({"code": -1, "output": "Terminal closed"})
        self._emit(b"\r\n\x1b[2m[process exited]\x1b[0m\r\n")
        self.manager._on_exit(self)

    def _feed(self, data: bytes) -> None:
        data = self._carry + data
        self._carry = b""
        # Keep an incomplete marker for the next chunk.
        cut = data.rfind(MARK_PREFIX)
        if cut != -1 and b"\x07" not in data[cut:]:
            data, self._carry = data[:cut], data[cut:]
            if len(self._carry) > 256:  # not ours after all
                data, self._carry = data + self._carry, b""
        if not self._ready.is_set():
            ready = re.search(rb"\x1b\]7337;ready;[^\x07]*\x07", data)
            with self._lock:
                if not ready:
                    self._pre.extend(data)
                    return
                self._pre = bytearray()
                self._ready.set()
            # Everything before "ready" was the startup noise + helper definition echo: drop it.
            data = data[ready.end():]
        # A job's output ends at its marker: what follows (the next prompt) belongs to no job.
        pos = 0
        for m in MARK_RE.finditer(data):
            self._emit(data[pos:m.start()])
            self._finish(m.group(1).decode(errors="replace"), m.group(2).decode(errors="replace"))
            pos = m.end()
        self._emit(data[pos:])

    def _emit(self, data: bytes) -> None:
        if not data:
            return
        with self._lock:
            self._buffer.extend(data)
            if len(self._buffer) > MAX_BUFFER:
                drop = len(self._buffer) - MAX_BUFFER
                del self._buffer[:drop]
                self._dropped += drop
            subs = list(self._subs)
        for fn in subs:
            try:
                fn(data)
            except Exception:
                pass

    def _finish(self, job_id: str, code: str) -> None:
        if code == "start":
            job = self._jobs.get(job_id)
            if job and job.begin is None:
                with self._lock:
                    job.begin = self._dropped + len(self._buffer)
            return
        job = self._jobs.pop(job_id, None)
        if not job or job.future.done():
            return
        try:
            exit_code = int(code.strip() or "0")
        except ValueError:
            exit_code = 1
        with self._lock:
            start = max(0, (job.start if job.begin is None else job.begin) - self._dropped)
            raw = bytes(self._buffer[start:])
        output = strip_ansi(raw.decode("utf-8", "replace"))
        job.future.set_result({"code": exit_code, "output": output})
        self.manager.publish({"type": "terminal.job", "terminal_id": self.id, "job_id": job_id, "code": exit_code})

    def output_since(self, job: Job) -> str:
        """What the terminal printed since ``job`` was typed (so far, ANSI stripped): a running job's output."""
        with self._lock:
            start = max(0, (job.start if job.begin is None else job.begin) - self._dropped)
            raw = bytes(self._buffer[start:])
        return strip_ansi(raw.decode("utf-8", "replace"))

    def snapshot(self) -> bytes:
        with self._lock:
            return bytes(self._buffer)

    def subscribe(self, fn: Callable[[bytes], None]) -> Callable[[], None]:
        with self._lock:
            self._subs.append(fn)

        def unsubscribe() -> None:
            with self._lock:
                if fn in self._subs:
                    self._subs.remove(fn)

        return unsubscribe

    def write(self, data: str) -> None:
        if self.exit_code is None:
            self._pty.write(data)

    def resize(self, cols: int, rows: int) -> None:
        if self.exit_code is None and cols > 0 and rows > 0:
            try:
                self._pty.resize(cols, rows)
            except Exception:
                pass

    # ------------------------------------------------------------ jobs
    def run(self, argv: list[str] | str, cwd: str | None = None, env: dict[str, str] | None = None) -> Job:
        """Type a command into the terminal; the returned job resolves with its exit code + output. ``env``:
        variables exported for this command only (``with_env``)."""
        if self.exit_code is not None:
            raise TerminalError("This terminal has exited")
        if self.flavor not in SUFFIX:
            raise TerminalError("Commands can only be run in bash/zsh/fish/PowerShell terminals")
        self._ready.wait(5)
        cmd = argv if isinstance(argv, str) else command_line(argv, self.flavor)
        wrapped = with_env(cmd, env, self.flavor)
        suffix = PS_ENV_SUFFIX if self.flavor == "powershell" and wrapped != cmd else SUFFIX[self.flavor]
        cmd = wrapped
        if cwd:
            cmd = f"cd {quote(cwd, self.flavor)} && {cmd}" if self.flavor != "powershell" else \
                f"Set-Location -LiteralPath {quote(cwd, self.flavor)}; {cmd}"
        stale = self._stale_globals()
        if stale:
            cmd = f"{unset_line(stale, self.flavor)}; {cmd}"
        job_id = uuid.uuid4().hex[:8]
        if self.flavor in ("posix", "fish"):
            # Invisible marker printed when the command starts running (see Job.begin).
            cmd = f"b2done {job_id} start; {cmd}"
        with self._lock:
            job = Job(job_id, cmd, self._dropped + len(self._buffer))
            self._jobs[job_id] = job
        clear_line = "" if self.flavor == "powershell" else "\x05\x15"  # end-of-line, kill line
        self._pty.write(clear_line + cmd + suffix.format(id=job_id) + "\r")
        return job

    def _stale_globals(self) -> set[str]:
        """Global variables this shell started with that are no longer global (cleared since): they are
        removed before the next command, so they never reach it. Replaced values need nothing here: workflow
        steps export the current ones. Nothing is removed when the store can't be read."""
        if not self._spawned:
            return set()
        current = self._manager.global_names()
        if current is None:
            return set()
        stale = self._spawned - current
        self._spawned -= stale
        return stale

    def run_wait(self, argv: list[str] | str, cwd: str | None = None, timeout: float | None = None,
                 env: dict[str, str] | None = None) -> dict[str, Any]:
        job = self.run(argv, cwd, env)
        return job.future.result(timeout=timeout)

    def info(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "cwd": self.cwd,
            "key": self.key,
            "shell": Path(self.shell[0]).name,
            "flavor": self.flavor,
            "alive": self.exit_code is None,
            "created_at": self.created_at,
        }

    def close(self) -> None:
        self._pty.kill()


class TerminalManager:
    def __init__(self, publish: Callable[[dict], None] | None = None, shell: list[str] | None = None):
        self._terms: dict[str, Terminal] = {}
        self._lock = threading.Lock()
        self._publish = publish
        self.shell = shell
        # Extra variables every terminal opened from now on starts with (the workflows' global variables).
        self.env_provider: Callable[[], dict[str, str]] | None = None

    def spawn_env(self) -> dict[str, str]:
        if not self.env_provider:
            return {}
        try:
            return {k: v.replace("\x00", "") for k, v in self.env_provider().items()}
        except Exception:  # noqa: BLE001 - a broken store never stops a terminal from opening
            return {}

    def global_names(self) -> set[str] | None:
        """The names of the global variables right now; None when they can't be read."""
        if not self.env_provider:
            return set()
        try:
            return set(self.env_provider())
        except Exception:  # noqa: BLE001
            return None

    def publish(self, event: dict) -> None:
        if self._publish:
            self._publish(event)

    def list(self) -> list[dict[str, Any]]:
        """The terminals the app shows (background ones stay out until shown)."""
        with self._lock:
            return [t.info() for t in sorted(self._terms.values(), key=lambda t: t.created_at) if not t.background]

    def get(self, tid: str) -> Terminal:
        with self._lock:
            t = self._terms.get(tid)
        if not t:
            err = TerminalError("Terminal not found")
            err.status = 404
            raise err
        return t

    def by_key(self, key: str) -> Terminal | None:
        with self._lock:
            for t in self._terms.values():
                if t.key == key and t.exit_code is None:
                    return t
        return None

    def create(self, cwd: str | None = None, title: str | None = None, key: str | None = None,
               shell: list[str] | None = None, background: bool = False) -> Terminal:
        """``background``: run out of sight (not listed). Asking for the same key without it shows that terminal."""
        if key:
            existing = self.by_key(key)
            if existing:
                changed = False
                if title and existing.title != title:
                    existing.title, changed = title, True
                if existing.background and not background:
                    existing.background, changed = False, True
                if changed:
                    self.publish({"type": "terminals.changed"})
                return existing
        home = str(Path.home())
        cwd = cwd if cwd and Path(cwd).is_dir() else home
        argv = shell or self.shell or default_shell()
        tid = uuid.uuid4().hex[:10]
        term = Terminal(self, tid, title or Path(argv[0]).name.removesuffix(".exe"), cwd, key, argv)
        term.background = background
        with self._lock:
            self._terms[tid] = term
        if not background:
            self.publish({"type": "terminals.changed"})
        return term

    def cd(self, tid: str, path: str) -> Job:
        t = self.get(tid)
        t.cwd = path
        return t.run(["cd", path])

    def ensure(self, key: str, title: str, cwd: str | None = None, background: bool = False) -> Terminal:
        return self.create(cwd=cwd, title=title, key=key, background=background)

    def close_background(self, key: str) -> bool:
        """Close the terminal of ``key`` if it is still out of sight (a terminal the user is looking at stays)."""
        t = self.by_key(key)
        if not t or not t.background:
            return False
        with self._lock:
            self._terms.pop(t.id, None)
        t.close()
        return True

    def rename(self, tid: str, title: str) -> dict[str, Any]:
        t = self.get(tid)
        t.title = title.strip() or t.title
        self.publish({"type": "terminals.changed"})
        return t.info()

    def close(self, tid: str) -> None:
        t = self.get(tid)
        with self._lock:
            self._terms.pop(tid, None)
        t.close()
        self.publish({"type": "terminals.changed"})

    def _on_exit(self, term: Terminal) -> None:
        self.publish({"type": "terminals.changed"})

    def close_all(self) -> None:
        with self._lock:
            terms = list(self._terms.values())
            self._terms.clear()
        for t in terms:
            t.close()
