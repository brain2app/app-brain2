"""Echoes: the user's agents.

Two kinds:

* **API agents** talk to any OpenAI-compatible endpoint (``{base_url}/models`` and
  ``{base_url}/chat/completions``): OpenAI, OpenRouter, Groq, Mistral, Gemini, Ollama, LM Studio…
* **Terminal agents** run a coding-agent CLI the user already has (Claude Code, Codex, OpenCode)
  non-interactively, in a visible terminal tab named after the agent.

Each echo is a folder in ``<home>/internal-echoes/<id>/`` so it can be read, edited and versioned
like notes::

    echo.json        name, kind, model, endpoint / cli (no secrets)
    purpose.md       why the agent exists and what it should do
    personality.md
    guidelines.md

API keys go to the OS keychain (``echo:<id>:api_key``), never to disk.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import tempfile
import threading
import time
import uuid
from concurrent.futures import TimeoutError as FutureTimeout
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import httpx

from ..gitcli import run as run_cmd
from ..gitcli import which
from ..terminals import TerminalManager, quote
from ..workflows.askecho import duration, last_message, tail
from ..workflows.setvar import context_text

KINDS = ("api", "terminal")
TEXTS = ("purpose", "personality", "guidelines")
NAME_MAX = 100
TIMEOUT = httpx.Timeout(15.0, read=180.0)

def _v(model_id: str, label: str) -> dict[str, str]:
    return {"id": model_id, "label": label}


#: What each coding agent's own model picker offers. Claude Code: an alias follows the newest
#: model of its family, a full id pins a version (``claude --model``), and ``--effort`` sets the
#: thinking level. Codex: its reasoning level (``-c model_reasoning_effort=…``). OpenCode lists
#: its models itself (``opencode models``, as ``provider/model``).
CLAUDE_FAMILIES = [
    {"family": "Default", "versions": [_v("default", "Claude Code's choice")]},
    {"family": "Fable", "versions": [_v("fable", "Latest"), _v("claude-fable-5-2", "5.2"),
                                     _v("claude-fable-5-1", "5.1"), _v("claude-fable-5", "5")]},
    {"family": "Opus", "versions": [_v("opus", "Latest"), _v("claude-opus-5-5", "5.5"), _v("claude-opus-5", "5"),
                                    _v("claude-opus-4-8", "4.8"), _v("claude-opus-4-7", "4.7"),
                                    _v("claude-opus-4-6", "4.6")]},
    {"family": "Sonnet", "versions": [_v("sonnet", "Latest"), _v("claude-sonnet-5-5", "5.5"),
                                      _v("claude-sonnet-5", "5"), _v("claude-sonnet-4-6", "4.6")]},
    {"family": "Haiku", "versions": [_v("haiku", "Latest"), _v("claude-haiku-5-5", "5.5"),
                                     _v("claude-haiku-4-5", "4.5")]},
]

CLIS: dict[str, dict[str, Any]] = {
    "claude": {"name": "Claude Code", "program": "claude", "families": CLAUDE_FAMILIES,
               "efforts": ["low", "medium", "high", "xhigh", "max"],
               "install": "https://claude.com/claude-code"},
    "codex": {"name": "Codex", "program": "codex",
              "families": [{"family": "Default", "versions": [_v("default", "Codex's choice")]}],
              "efforts": ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
              "install": "https://developers.openai.com/codex/cli"},
    "opencode": {"name": "OpenCode", "program": "opencode",
                 "families": [{"family": "Default", "versions": [_v("default", "OpenCode's choice")]}],
                 "efforts": [], "install": "https://opencode.ai"},
}

#: Reasoning levels an OpenAI-compatible API accepts as ``reasoning_effort`` (sent only when set).
API_EFFORTS = ["minimal", "low", "medium", "high"]


class EchoError(Exception):
    status = 400


class EchoNotFound(EchoError):
    status = 404


class EchoTimeout(EchoError):
    """The echo did not answer (or a queued run did not get its turn) within the caller's timeout."""
    status = 504
    timed_out = True


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def clean_base_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    if not url.startswith(("http://", "https://")):
        raise EchoError("The API address must start with http:// or https://")
    for suffix in ("/chat/completions", "/models"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
    return url


#: A prompt file larger than this is cut (it goes into every run's context).
FILE_MAX = 400_000


def read_prompt_file(path: str) -> str:
    """The text of a prompt file the user linked to a box (read fresh at every run)."""
    p = Path(path).expanduser()
    try:
        with p.open("r", encoding="utf-8", errors="replace") as f:
            return f.read(FILE_MAX)
    except OSError as e:
        raise EchoError(f"Could not read the prompt file {p}: {e.strerror or e}") from e


def prompt_text(echo: dict[str, Any], key: str) -> str:
    """A box's text: its linked file when one is set, else what was typed in the box."""
    path = (echo.get("files") or {}).get(key)
    return read_prompt_file(path) if path else (echo.get(key) or "")


def codex_families() -> list[dict[str, Any]]:
    """The models Codex itself offers, from the list it caches (``$CODEX_HOME/models_cache.json``),
    newest first, as Codex's own picker shows them."""
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    try:
        data = json.loads((home / "models_cache.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = data.get("models") if isinstance(data, dict) else data
    models = [m for m in items or [] if isinstance(m, dict) and m.get("slug") and m.get("visibility", "list") == "list"]
    models.sort(key=lambda m: m.get("priority", 999))
    return [{"family": "Models", "versions": [_v(m["slug"], m.get("display_name") or m["slug"]) for m in models]}] if models else []


def system_prompt(echo: dict[str, Any], extra: str | None = None) -> str:
    """The agent's standing instructions: who it is, why it exists, how it behaves."""
    parts = [f"You are {echo['name']}, an agent (an \"echo\") in BRAIN2, the user's personal assistant harness."]
    titles = {"purpose": "Purpose", "personality": "Personality", "guidelines": "Guidelines"}
    for key in TEXTS:
        text = prompt_text(echo, key).strip()
        if text:
            parts.append(f"## {titles[key]}\n\n{text}")
    if extra and extra.strip():
        parts.append(extra.strip())
    return "\n\n".join(parts)


class EchoService:
    def __init__(self, home: Path, terminals: TerminalManager, secrets, publish: Callable[[dict], None] | None = None,
                 http: Callable[[], httpx.Client] | None = None):
        self.root = Path(home) / "internal-echoes"
        self.terms = terminals
        self.secrets = secrets
        self.publish = publish or (lambda ev: None)
        self.http = http or (lambda: httpx.Client(timeout=TIMEOUT, follow_redirects=True))
        self._lock = threading.Lock()
        # One queue per terminal echo (its terminal key): runs asking the same terminal echo wait their turn
        # instead of typing into a busy terminal.
        self._queues: dict[str, threading.Lock] = {}
        self._waiting: dict[str, int] = {}

    # ------------------------------------------------------------ storage
    def _dir(self, echo_id: str) -> Path:
        if not echo_id or "/" in echo_id or "\\" in echo_id or echo_id.startswith("."):
            raise EchoNotFound("Echo not found")
        d = self.root / echo_id
        if not (d / "echo.json").is_file():
            raise EchoNotFound("Echo not found")
        return d

    def _read(self, d: Path) -> dict[str, Any]:
        meta = json.loads((d / "echo.json").read_text(encoding="utf-8"))
        for key in TEXTS:
            f = d / f"{key}.md"
            meta[key] = f.read_text(encoding="utf-8") if f.is_file() else ""
        # Boxes linked to a file show the file's current text (read-only in the app).
        file_text: dict[str, str] = {}
        file_error: dict[str, str] = {}
        for key, path in (meta.get("files") or {}).items():
            try:
                file_text[key] = read_prompt_file(path)
            except EchoError as e:
                file_error[key] = str(e)
        meta["file_text"] = file_text
        meta["file_error"] = file_error
        meta["has_key"] = self.secrets.has(self._key_name(meta["id"]))
        # An API echo that had a key on another computer (Sync & Backup never copies keys) needs one here.
        meta["key_missing"] = meta.get("kind") == "api" and bool(meta.get("uses_api_key")) and not meta["has_key"]
        return meta

    def _write(self, d: Path, echo: dict[str, Any]) -> None:
        d.mkdir(parents=True, exist_ok=True)
        meta = {k: v for k, v in echo.items() if k not in TEXTS and k not in ("has_key", "key_missing", "api_key", "file_text", "file_error")}
        _atomic(d / "echo.json", json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
        for key in TEXTS:
            _atomic(d / f"{key}.md", echo.get(key) or "")

    @staticmethod
    def _key_name(echo_id: str) -> str:
        return f"echo:{echo_id}:api_key"

    def secret_keys(self) -> list[str]:
        """Names of every API key an echo could have in the keychain (for the one-time index migration)."""
        if not self.root.is_dir():
            return []
        return [self._key_name(d.name) for d in self.root.iterdir() if (d / "echo.json").is_file()]

    def list(self) -> list[dict[str, Any]]:
        if not self.root.is_dir():
            return []
        out = []
        for d in self.root.iterdir():
            if (d / "echo.json").is_file():
                try:
                    out.append(self._read(d))
                except (OSError, ValueError):
                    continue
        return sorted(out, key=lambda e: (e.get("sort_order", 0), e.get("name", "").lower()))

    def get(self, echo_id: str) -> dict[str, Any]:
        return self._read(self._dir(echo_id))

    def _check(self, echo: dict[str, Any]) -> None:
        name = (echo.get("name") or "").strip()
        if not name:
            raise EchoError("Give the agent a name")
        if len(name) > NAME_MAX:
            raise EchoError(f"The name can have at most {NAME_MAX} characters")
        echo["name"] = name
        if echo.get("kind") not in KINDS:
            raise EchoError("An echo is either an API agent or a terminal agent")
        if echo["kind"] == "api":
            echo["base_url"] = clean_base_url(echo.get("base_url") or "")
            echo.pop("cli", None)
        else:
            if echo.get("cli") not in CLIS:
                raise EchoError("Pick Claude Code, Codex or OpenCode")
            echo.pop("base_url", None)
        echo["model"] = (echo.get("model") or "default").strip() or "default"
        effort = (echo.get("effort") or "").strip()
        allowed = API_EFFORTS if echo["kind"] == "api" else CLIS[echo["cli"]]["efforts"]
        if effort and effort not in allowed:
            raise EchoError(f"Effort must be one of: {', '.join(allowed) or 'none for this tool'}")
        echo["effort"] = effort or None
        files = echo.get("files") or {}
        if not isinstance(files, dict):
            raise EchoError("files must map a box (purpose, personality, guidelines) to a file path")
        clean: dict[str, str] = {}
        for key, path in files.items():
            if key not in TEXTS:
                raise EchoError(f"Unknown box: {key}")
            path = (path or "").strip()
            if not path:
                continue
            if not Path(path).expanduser().is_file():
                raise EchoError(f"No such file: {path}")
            clean[key] = str(Path(path).expanduser())
        echo["files"] = clean
        cwd = (echo.get("cwd") or "").strip()
        if cwd and not Path(cwd).expanduser().is_dir():
            raise EchoError(f"No such folder: {cwd}")
        echo["cwd"] = str(Path(cwd).expanduser()) if cwd else None

    def create(self, data: dict[str, Any]) -> dict[str, Any]:
        echo = {k: data.get(k) for k in ("name", "kind", "model", "effort", "base_url", "cli", "icon", "files", "cwd", *TEXTS) if data.get(k) is not None}
        self._check(echo)
        with self._lock:
            echo["id"] = uuid.uuid4().hex[:12]
            echo["created_at"] = echo["updated_at"] = now_iso()
            echo["sort_order"] = len(self.list())
            self._write(self.root / echo["id"], echo)
        if data.get("api_key"):
            self.secrets.set(self._key_name(echo["id"]), str(data["api_key"]).strip())
        self.publish({"type": "echoes.changed"})
        return self.get(echo["id"])

    def update(self, echo_id: str, data: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            d = self._dir(echo_id)
            echo = self._read(d)
            for k in ("name", "kind", "model", "effort", "base_url", "cli", "icon", "sort_order", "files", "cwd", *TEXTS):
                if k in data and data[k] is not None:
                    echo[k] = data[k]
            self._check(echo)
            echo["updated_at"] = now_iso()
            self._write(d, echo)
        if data.get("api_key"):
            self.secrets.set(self._key_name(echo_id), str(data["api_key"]).strip())
        self.publish({"type": "echoes.changed"})
        return self.get(echo_id)

    def copy(self, echo_id: str) -> dict[str, Any]:
        src = self.get(echo_id)
        data = {k: v for k, v in src.items() if k not in ("id", "created_at", "updated_at", "has_key", "key_missing", "sort_order", "file_text", "file_error")}
        data["name"] = f"{src['name']} copy"[:NAME_MAX]
        key = self.secrets.get(self._key_name(echo_id))
        if key:
            data["api_key"] = key
        return self.create(data)

    def delete(self, echo_id: str) -> None:
        d = self._dir(echo_id)
        shutil.rmtree(d)
        try:
            self.secrets.delete(self._key_name(echo_id))
        except Exception:  # noqa: BLE001 - nothing stored
            pass
        self.publish({"type": "echoes.changed"})

    # ------------------------------------------------------------ API agents
    def models(self, base_url: str, api_key: str | None) -> list[str]:
        """Validate an OpenAI-compatible endpoint and list the models it offers."""
        base = clean_base_url(base_url)
        headers = {"Authorization": f"Bearer {api_key.strip()}"} if api_key and api_key.strip() else {}
        try:
            with self.http() as c:
                r = c.get(f"{base}/models", headers=headers)
        except httpx.HTTPError as e:
            raise EchoError(f"Could not reach {base}: {e}") from e
        if r.status_code in (401, 403):
            raise EchoError("The API key was refused. Check it and try again.")
        if r.status_code >= 400:
            raise EchoError(f"{base}/models answered {r.status_code}. Is this an OpenAI-compatible API address?")
        try:
            body = r.json()
        except ValueError as e:
            raise EchoError("The address answered, but not with an OpenAI-compatible model list") from e
        items = body.get("data") if isinstance(body, dict) else body
        if not isinstance(items, list):
            items = body.get("models", []) if isinstance(body, dict) else []
        ids = sorted({str(m.get("id") or m.get("name")) for m in items if isinstance(m, dict) and (m.get("id") or m.get("name"))})
        if not ids:
            raise EchoError("The API answered but offers no models")
        return ids

    def echo_models(self, echo_id: str) -> dict[str, Any]:
        """What this echo's model can be set to: the models (and, for coding agents, their
        families and versions) and the effort levels its tool accepts."""
        echo = self.get(echo_id)
        if echo["kind"] == "api":
            return {"models": self.models(echo["base_url"], self.secrets.get(self._key_name(echo_id))),
                    "families": None, "efforts": API_EFFORTS}
        families = self.cli_families(echo["cli"])
        return {"models": [m["id"] for f in families for m in f["versions"]], "families": families,
                "efforts": CLIS[echo["cli"]]["efforts"]}

    def _chat(self, echo: dict[str, Any], prompt: str, extra: str | None, timeout: float | None = None) -> str:
        key = self.secrets.get(self._key_name(echo["id"]))
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        body = {"model": echo["model"], "messages": [
            {"role": "system", "content": system_prompt(echo, extra)},
            {"role": "user", "content": prompt},
        ]}
        if echo.get("effort"):
            body["reasoning_effort"] = echo["effort"]
        more = {"timeout": httpx.Timeout(15.0, read=timeout, write=60.0, pool=60.0)} if timeout else {}
        try:
            with self.http() as c:
                r = c.post(f"{echo['base_url']}/chat/completions", headers=headers, json=body, **more)
        except httpx.TimeoutException as e:
            if timeout:
                raise EchoTimeout(f"{echo['name']} did not answer within {duration(timeout)} (the timeout)") from e
            raise EchoError(f"{echo['base_url']} took too long to answer") from e
        except httpx.HTTPError as e:
            raise EchoError(f"Could not reach {echo['base_url']}: {e}") from e
        try:
            data = r.json()
        except ValueError:
            data = {}
        if r.status_code >= 400:
            msg = (data.get("error") or {}).get("message") if isinstance(data.get("error"), dict) else data.get("error")
            raise EchoError(f"The model answered {r.status_code}: {msg or r.text[:300]}")
        try:
            return data["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError) as e:
            raise EchoError("Unexpected answer from the API") from e

    # ------------------------------------------------------------ terminal agents
    def clis(self) -> list[dict[str, Any]]:
        return [{"id": k, "name": v["name"], "installed": bool(which(v["program"])), "families": self.cli_families(k),
                 "models": [m["id"] for f in self.cli_families(k) for m in f["versions"]],
                 "efforts": v["efforts"], "install": v["install"]} for k, v in CLIS.items()]

    def cli_families(self, cli: str) -> list[dict[str, Any]]:
        families = [dict(f, versions=list(f["versions"])) for f in CLIS[cli]["families"]]
        if cli == "opencode" and which("opencode"):
            try:
                out = run_cmd(["opencode", "models"], check=False, timeout=15)
            except Exception:  # noqa: BLE001 - listing is a convenience
                out = ""
            by_provider: dict[str, list[dict[str, str]]] = {}
            for ln in out.splitlines():
                ln = ln.strip()
                if "/" in ln and " " not in ln:
                    provider, _, model = ln.partition("/")
                    by_provider.setdefault(provider, []).append(_v(ln, model))
            families += [{"family": p, "versions": v} for p, v in sorted(by_provider.items())]
        if cli == "codex":
            families += codex_families()
        return families

    def cli_models(self, cli: str) -> list[str]:
        return [m["id"] for f in self.cli_families(cli) for m in f["versions"]]

    def cli_command(self, echo: dict[str, Any], prompt_file: str, system_file: str, flavor: str,
                    last_file: str | None = None) -> str:
        """The command line typed into the agent's terminal. Prompts are read from files so long,
        multi-line text never has to be quoted on the command line. Agents run with full permissions
        (the user's choice): they act without asking for approval. ``last_file``: where Codex writes its last
        message (``--output-last-message``)."""
        if flavor == "powershell":
            read = lambda f: f"(Get-Content -Raw -LiteralPath {quote(f, flavor)})"  # noqa: E731
        elif flavor == "fish":
            read = lambda f: f"(cat {quote(f, flavor)} | string collect)"  # noqa: E731
        else:
            read = lambda f: f"\"$(cat {quote(f, flavor)})\""  # noqa: E731
        model = echo.get("model") or "default"
        cli = echo["cli"]
        if cli == "claude":
            parts = ["claude", "-p", read(prompt_file), "--append-system-prompt", read(system_file),
                     "--dangerously-skip-permissions"]
            if model != "default":
                parts += ["--model", quote(model, flavor)]
            if echo.get("effort"):
                parts += ["--effort", quote(echo["effort"], flavor)]
        elif cli == "codex":
            # Codex has no separate system prompt flag: the instructions lead the prompt file.
            parts = ["codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"]
            if model != "default":
                parts += ["-m", quote(model, flavor)]
            if echo.get("effort"):
                parts += ["-c", quote(f"model_reasoning_effort={echo['effort']}", flavor)]
            if last_file:
                parts += ["--output-last-message", quote(last_file, flavor)]
            parts.append(read(prompt_file))
        else:
            parts = ["opencode", "run"]
            if model != "default":
                parts += ["--model", quote(model, flavor)]
            parts.append(read(prompt_file))
        return " ".join(parts)

    # ------------------------------------------------------------ queue (terminal echoes)
    @staticmethod
    def terminal_key(echo_id: str) -> str:
        return f"echo:{echo_id}"

    def _queue(self, key: str) -> threading.Lock:
        with self._lock:
            return self._queues.setdefault(key, threading.Lock())

    def queued(self, echo_id: str) -> int:
        """How many runs wait for this terminal echo (not counting the one running)."""
        with self._lock:
            return self._waiting.get(self.terminal_key(echo_id), 0)

    def busy(self, echo_id: str) -> bool:
        return self._queue(self.terminal_key(echo_id)).locked()

    def _acquire(self, key: str, timeout: float | None) -> bool:
        q = self._queue(key)
        if q.acquire(blocking=False):
            return True
        with self._lock:
            self._waiting[key] = self._waiting.get(key, 0) + 1
        try:
            return q.acquire(timeout=timeout if timeout is not None else -1)
        finally:
            with self._lock:
                self._waiting[key] -= 1
                if not self._waiting[key]:
                    del self._waiting[key]

    def run(self, echo_id: str, prompt: str, cwd: str | None = None, extra: str | None = None,
            wait: bool = False, timeout: float | None = None, env: dict[str, str] | None = None,
            last: bool = False) -> dict[str, Any]:
        """Ask the agent to do ``prompt``. API agents answer directly; terminal agents run in their own
        visible terminal tab (``wait`` returns their output once they finish). ``env``: variables (a workflow's
        SET VARIABLE) exported before a terminal agent's command, or described in an API agent's extra context.
        ``timeout`` (seconds, with ``wait``): how long to wait, queue included; ``EchoTimeout`` after it.
        ``last``: return only the agent's last message.

        Runs on the same terminal echo never overlap: a run waits until the one before it finished. Without
        ``wait`` a busy echo answers at once with ``queued`` and its command is typed when its turn comes."""
        echo = self.get(echo_id)
        if not prompt.strip():
            raise EchoError("Tell the agent what to do")
        if echo["kind"] == "api":
            if env:
                extra = "\n\n".join(p for p in (extra, context_text(env)) if p)
            more = {"timeout": timeout} if wait and timeout else {}
            return {"kind": "api", "output": self._chat(echo, prompt, extra, **more)}
        if not which(CLIS[echo["cli"]]["program"]):
            raise EchoError(f"{CLIS[echo['cli']]['name']} is not installed. Install it from {CLIS[echo['cli']]['install']}")
        # Where the agent works: the caller's folder (a workflow step), else the agent's own folder,
        # else the user's home folder.
        cwd = cwd or echo.get("cwd") or str(Path.home())
        system = system_prompt(echo, extra)  # before the terminal opens: a missing prompt file fails early
        key = self.terminal_key(echo_id)
        if not wait:
            if self._acquire(key, 0):
                try:
                    res, job, work = self._start(echo, prompt, system, cwd, env, last)
                except BaseException:
                    self._queue(key).release()
                    raise
                threading.Thread(target=self._release_after, args=(key, job, work), daemon=True,
                                 name=f"echo-{echo_id}").start()
                return res
            term = self.terms.create(cwd=cwd, title=echo["name"], key=key)
            threading.Thread(target=self._run_later, args=(echo, prompt, system, cwd, env, last), daemon=True,
                             name=f"echo-{echo_id}-queued").start()
            return {"kind": "terminal", "terminal_id": term.id, "job_id": None, "queued": True}
        started = time.monotonic()
        if not self._acquire(key, timeout):
            raise EchoTimeout(f"{echo['name']} was busy with another run for {duration(timeout or 0)} (the timeout): "
                              "this run never got its turn")
        try:
            left = None if timeout is None else max(1.0, timeout - (time.monotonic() - started))
            res, job, work = self._start(echo, prompt, system, cwd, env, last)
            try:
                done = job.future.result(timeout=left)
            except FutureTimeout:
                self._interrupt(res["terminal_id"], job)
                partial = self._read_output(work, last=False)
                shutil.rmtree(work, ignore_errors=True)
                end = tail(partial)
                raise EchoTimeout(f"{echo['name']} did not finish within {duration(timeout or 0)} (the timeout) and was "
                                  "interrupted" + (f". Last lines of its output:\n{end}" if end else "")) from None
            res["code"] = done["code"]
            out = self._read_output(work, last, echo["cli"])
            res["output"] = out if out is not None else (done.get("output") or "")
            if last and out is None and echo["cli"] != "claude":
                res["output"] = last_message(res["output"])
            shutil.rmtree(work, ignore_errors=True)
            return res
        finally:
            self._queue(key).release()

    def _start(self, echo: dict[str, Any], prompt: str, system: str, cwd: str, env: dict[str, str] | None,
               last: bool) -> tuple[dict[str, Any], Any, Path]:
        """Types the agent's command into its terminal (the caller holds the echo's queue)."""
        echo_id = echo["id"]
        term = self.terms.create(cwd=cwd, title=echo["name"], key=self.terminal_key(echo_id))
        work = Path(tempfile.mkdtemp(prefix="brain2-echo-"))
        task = prompt if echo["cli"] == "claude" else f"{system}\n\n---\n\n{prompt}"
        (work / "prompt.md").write_text(task, encoding="utf-8")
        (work / "system.md").write_text(system, encoding="utf-8")
        out_file = work / "output.txt"
        last_file = str(work / "last.txt") if last and echo["cli"] == "codex" else None
        if term.flavor == "powershell":
            cmd = self.cli_command(echo, str(work / "prompt.md"), str(work / "system.md"), term.flavor, last_file)
            job = term.run(captured_ps(cmd, str(out_file)), cwd=cwd, env=env)
        else:  # bash/zsh/fish: an sh script (see ``wrapper_script``), with the variables set inside it
            cmd = self.cli_command(echo, str(work / "prompt.md"), str(work / "system.md"), "posix", last_file)
            if echo["cli"] == "opencode":
                cmd = f"OPENCODE_CONFIG_CONTENT='{{\"permission\":\"allow\"}}' {cmd}"
            script = work / "run.sh"
            script.write_text(wrapper_script(cmd, str(out_file), env), encoding="utf-8")
            job = term.run(f"sh {quote(str(script), term.flavor)}", cwd=cwd)
        self.publish({"type": "echo.run", "echo_id": echo_id, "terminal_id": term.id, "job_id": job.id})
        return {"kind": "terminal", "terminal_id": term.id, "job_id": job.id}, job, work

    @staticmethod
    def _read_output(work: Path, last: bool, cli: str = "") -> str | None:
        """What the agent printed (``output.txt``); with ``last`` its last message: Codex's own ``last.txt``
        when it wrote one; Claude Code (``-p``) prints only its last message anyway; else the last block of the
        output. ``None`` when nothing was captured."""
        if cli == "claude":
            last = False
        if last:
            try:
                text = (work / "last.txt").read_text(encoding="utf-8", errors="replace").strip()
                if text:
                    return text
            except OSError:
                pass
        try:
            text = (work / "output.txt").read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            return None
        return last_message(text) if last else text

    def _interrupt(self, terminal_id: str, job: Any, grace: float = 10.0) -> None:
        """Stops a job that ran out of time (Ctrl+C, again after a moment if the agent is still running), so
        the terminal is free for the next queued run. A job whose end was never reported after ``grace``
        seconds (the shell dropped the line, the agent ignores Ctrl+C) is ended here (code 130), so nothing
        waits on it forever."""
        try:
            term = self.terms.get(terminal_id)
            term.write("\x03")
        except Exception:  # noqa: BLE001 - the terminal is gone: nothing to stop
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

    def _release_after(self, key: str, job: Any, work: Path) -> None:
        try:
            job.future.result()
        except Exception:  # noqa: BLE001
            pass
        finally:
            shutil.rmtree(work, ignore_errors=True)
            self._queue(key).release()

    def _run_later(self, echo: dict[str, Any], prompt: str, system: str, cwd: str, env: dict[str, str] | None,
                   last: bool) -> None:
        """A run asked without waiting while the echo was busy: typed when its turn comes."""
        key = self.terminal_key(echo["id"])
        self._acquire(key, None)
        try:
            _res, job, work = self._start(echo, prompt, system, cwd, env, last)
        except Exception:  # noqa: BLE001 - the terminal closed meanwhile: nothing to run
            self._queue(key).release()
            return
        self._release_after(key, job, work)


def captured_ps(cmd: str, out_file: str) -> str:
    """PowerShell: ``cmd`` with everything it prints (stderr lines turned into plain text) copied to
    ``out_file``; a non-zero ``$LASTEXITCODE`` sets ``$?``, so ``b2done`` reports the agent's own status."""
    return (f"{cmd} 2>&1 | ForEach-Object {{ \"$_\" }} | Tee-Object -FilePath {quote(out_file, 'powershell')}; "
            "if ($LASTEXITCODE) { Write-Error \"exit code $LASTEXITCODE\" -ErrorAction SilentlyContinue }")


def wrapper_script(cmd: str, out_file: str, env: dict[str, str] | None = None) -> str:
    """The sh script a terminal echo runs (bash/zsh/fish terminals type ``sh <script>``): ``cmd`` (written for
    sh) with everything it prints, stdout and stderr, shown in the terminal and copied to ``out_file``, and
    the script's exit status is the agent's own (not ``tee``'s), so ``b2done`` reports a failed agent as
    failed. ``env``: exported first (a script file keeps line breaks inside quotes as they are).

    The agent writes into a FIFO that a background ``tee`` copies. The script survives Ctrl+C (its trap) and
    ``tee`` ignores it (a background job), so only the agent stops and the script exits 130: the shell then
    goes on to ``b2done``, instead of dropping the rest of the line as an interactive shell does when a
    command dies of SIGINT. Once the agent is gone ``tee`` gets 2 seconds to copy the rest, then it is
    stopped, so a leftover child still holding the output open never keeps the job running. Typing only
    ``sh <script>`` also keeps the typed line short (a long line can be cut by the terminal)."""
    out, fifo = shlex.quote(out_file), shlex.quote(out_file + ".fifo")
    lines = ["trap : INT"]
    lines += [f"export {k}={shlex.quote(v.replace(chr(0), ''))}" for k, v in sorted((env or {}).items())]
    lines += [
        f"rm -f {fifo}; mkfifo {fifo} || exit 1",
        f"tee {out} < {fifo} &",
        "b2t=$!",
        f"{cmd} > {fifo} 2>&1",
        "b2c=$?",
        "b2w=0",
        "while kill -0 $b2t 2>/dev/null && [ $b2w -lt 20 ]; do sleep 0.1; b2w=$((b2w+1)); done",
        "kill $b2t 2>/dev/null",
        f"rm -f {fifo}",
        "exit $b2c",
    ]
    return "\n".join(lines) + "\n"


def _atomic(path: Path, text: str) -> None:
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
