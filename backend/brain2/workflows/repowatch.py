"""Repo changed: the WHEN node (``trigger.repo``) that starts a workflow when a branch of a repo gets new commits.

Node data::

    {"title"?, "source": "local" | "remote",
     "repo_id": "<registered repo id>",        # local
     "url": "https://… | git@…: | ssh://… | file://…",   # remote
     "branch": "main",                          # "" = the repo's current branch (local) / default branch (remote)
     "watch_seconds": 60}

* Legacy nodes (``{"repo_id"}`` only) read as ``source: local`` on the repo's current branch.
* The monitor registers the node as a ``repo`` schedule whose interval is the watch time (default 60 s, at least 5).
* Every watch time the scheduler reads the branch's commit: local -> ``git rev-parse <branch>`` in the repo,
  remote -> ``git ls-remote <url> refs/heads/<branch>`` (never prompts: ``GIT_TERMINAL_PROMPT=0``, no terminal,
  a timeout). The first check stores the baseline; a different commit fires the workflow once with
  ``{repo, branch, old_sha, new_sha}`` and becomes the new baseline. Baselines live in
  ``internal-workflows/state.json`` (``watches``, next to File changed's).
* A repo that can't be read (not registered, folder gone, URL unreachable) or a branch that doesn't exist puts the
  node in a warning state and never fires.

This module holds the pure rules and the git calls; the WorkflowService drives the checks.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Any

from ..gitcli import login_env

DEFAULT_WATCH_SECONDS = 60
MIN_WATCH_SECONDS = 5
MAX_WATCH_SECONDS = 7 * 24 * 3600
GIT_TIMEOUT = 20.0  # seconds a git call may take (an unreachable host must not hang the scheduler)
LOCAL, REMOTE = "local", "remote"
SOURCES = (LOCAL, REMOTE)

_URL_RE = re.compile(r"^(https?://[^\s/]+/\S+|ssh://\S+|git://\S+|file://\S+|[\w.-]+@[^\s:]+:\S+)$")
_BAD_BRANCH = re.compile(r"[\s~^:?*\[\\]|\.\.|@\{|//|^/|/$|\.lock$|^-|\.$")


class RepoWatchError(ValueError):
    """The node's data can't be used (shown to the user on save) or the repo can't be read."""


def watch_of(data: dict[str, Any]) -> int:
    """How often the branch is checked, in seconds (``watch_seconds``; ``interval_seconds`` is read too)."""
    for k in ("watch_seconds", "interval_seconds"):
        v = data.get(k)
        if v is None or isinstance(v, bool):
            continue
        try:
            n = int(float(v))
        except (TypeError, ValueError):
            continue
        if n <= 0:
            continue
        return max(MIN_WATCH_SECONDS, min(MAX_WATCH_SECONDS, n))
    return DEFAULT_WATCH_SECONDS


def _str(v: Any) -> str:
    return v.strip() if isinstance(v, str) else ""


def source_of(data: dict[str, Any]) -> str:
    """``local`` or ``remote``; a legacy node (no ``source``) is local unless it only has a URL."""
    s = _str(data.get("source")).lower()
    if s in SOURCES:
        return s
    return REMOTE if _str(data.get("url")) and not _str(data.get("repo_id")) else LOCAL


def is_url(url: str) -> bool:
    """A git URL BRAIN2 can watch: https/http, ssh://, git://, file:// or scp-like ``user@host:path``."""
    return bool(_URL_RE.match(url)) and not url.startswith("-")


def valid_branch(branch: str) -> bool:
    """A branch name git accepts (``""`` = the current / default branch)."""
    return branch == "" or not _BAD_BRANCH.search(branch)


def target_of(data: dict[str, Any]) -> tuple[str, str, str] | None:
    """``(source, repo_id or url, branch)`` of the watched branch, or None while the node isn't set up."""
    src = source_of(data)
    where = _str(data.get("repo_id") if src == LOCAL else data.get("url"))
    if not where:
        return None
    return src, where, _str(data.get("branch"))


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    """Check and clean the node's data in place (on save). A node without a repo yet is fine: it just waits."""
    raw = data.get("watch_seconds")
    if raw is not None and raw != "":
        if isinstance(raw, bool):
            raise RepoWatchError("The watch time must be a number of seconds")
        try:
            n = int(float(raw))
        except (TypeError, ValueError):
            raise RepoWatchError("The watch time must be a number of seconds") from None
        if n <= 0:
            raise RepoWatchError("The watch time must be more than 0 seconds")
        data["watch_seconds"] = watch_of(data)
    elif raw == "":
        data.pop("watch_seconds")
    for k in ("source", "repo_id", "url", "branch"):
        v = data.get(k)
        if v is not None and not isinstance(v, str):
            raise RepoWatchError(f"Invalid {k.replace('_', ' ')}")
    # A legacy node ({repo_id} only) is saved back untouched: missing keys read as local, current branch, 60 s.
    if "source" in data:
        data["source"] = source_of(data)
    for k in ("repo_id", "url", "branch"):
        if k in data:
            data[k] = _str(data[k])
    url = data.get("url") or ""
    if url and not is_url(url):
        raise RepoWatchError("The URL must be an https://, ssh://, git@host:… or file:// address")
    if not valid_branch(data.get("branch") or ""):
        raise RepoWatchError(f"“{data['branch']}” isn't a valid branch name")
    return data


# ---------------------------------------------------------------- git
def _git(args: list[str], cwd: str | Path | None = None, timeout: float = GIT_TIMEOUT) -> tuple[int, str, str]:
    """Run git without any way to ask the user anything: no terminal prompt, no askpass, its own session (ssh can't
    open the controlling terminal), stdin closed, a timeout. ``(code, stdout, stderr)``."""
    env = dict(login_env())
    env.update(GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never", GIT_ASKPASS="", SSH_ASKPASS="", LC_ALL="C")
    env.pop("GIT_DIR", None)
    try:
        p = subprocess.run(["git", "-c", "core.quotepath=off", "-c", "color.ui=never", *args],
                           cwd=str(cwd) if cwd else None, env=env, capture_output=True, timeout=timeout,
                           stdin=subprocess.DEVNULL, start_new_session=os.name != "nt")
    except FileNotFoundError:
        raise RepoWatchError("git is not installed or not on PATH") from None
    except subprocess.TimeoutExpired:
        raise RepoWatchError(f"git didn't answer within {int(timeout)} s") from None
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace").strip()


def _first_line(err: str, fallback: str) -> str:
    lines = [ln.strip() for ln in err.splitlines() if ln.strip()]
    msg = next((ln for ln in lines if ln.lower().startswith(("fatal:", "error:"))), lines[0] if lines else fallback)
    return re.sub(r"^(fatal|error):\s*", "", msg)[:300] or fallback


def check_local_path(path: str | Path) -> Path:
    """The repo's folder, or RepoWatchError when it's gone or not a git repository."""
    p = Path(path)
    if not p.is_dir():
        raise RepoWatchError(f"The folder {p} doesn't exist")
    code, out, _ = _git(["rev-parse", "--show-toplevel"], cwd=p)
    if code != 0 or not out.strip():
        raise RepoWatchError(f"{p} isn't a git repository")
    return p


def local_branches(path: str | Path) -> tuple[list[str], str]:
    """``(branch names, current branch)`` of a local repo (current = "" on a detached HEAD)."""
    p = check_local_path(path)
    code, out, err = _git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], cwd=p)
    if code != 0:
        raise RepoWatchError(_first_line(err, "Can't list the branches"))
    _, cur, _ = _git(["branch", "--show-current"], cwd=p)
    return [b for b in out.splitlines() if b.strip()], cur.strip()


def local_sha(path: str | Path, branch: str) -> tuple[str | None, str]:
    """``(sha, branch)`` of ``branch`` in a local repo; ``branch == ""`` reads HEAD (the current branch).
    sha None = the branch doesn't exist."""
    p = check_local_path(path)
    if not branch:
        _, cur, _ = _git(["branch", "--show-current"], cwd=p)
        code, out, _ = _git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd=p)
        return (out.strip() or None) if code == 0 else None, cur.strip() or "HEAD"
    if not valid_branch(branch):
        raise RepoWatchError(f"“{branch}” isn't a valid branch name")
    code, out, _ = _git(["rev-parse", "--verify", "--quiet", f"refs/heads/{branch}^{{commit}}"], cwd=p)
    return ((out.strip() or None) if code == 0 else None), branch


def remote_refs(url: str, timeout: float = GIT_TIMEOUT) -> tuple[dict[str, str], str]:
    """``({branch: sha}, default branch)`` of a remote (``git ls-remote --symref``); RepoWatchError when unreachable."""
    if not is_url(url):
        raise RepoWatchError("The URL must be an https://, ssh://, git@host:… or file:// address")
    code, out, err = _git(["ls-remote", "--symref", url], timeout=timeout)
    if code != 0:
        raise RepoWatchError(_first_line(err, f"Can't reach {url}"))
    heads: dict[str, str] = {}
    default = ""
    for line in out.splitlines():
        if line.startswith("ref: ") and line.endswith("\tHEAD"):
            ref = line[5:].split("\t", 1)[0]
            default = ref.removeprefix("refs/heads/")
            continue
        sha, _, ref = line.partition("\t")
        if ref.startswith("refs/heads/"):
            heads[ref[len("refs/heads/"):]] = sha.strip()
    return heads, default


def remote_sha(url: str, branch: str, timeout: float = GIT_TIMEOUT) -> tuple[str | None, str]:
    """``(sha, branch)`` of a remote branch (``git ls-remote <url> refs/heads/<branch>``); ``branch == ""`` = the
    remote's default branch. sha None = the branch doesn't exist."""
    if not is_url(url):
        raise RepoWatchError("The URL must be an https://, ssh://, git@host:… or file:// address")
    if not branch:
        heads, default = remote_refs(url, timeout)
        return heads.get(default), default or "HEAD"
    if not valid_branch(branch):
        raise RepoWatchError(f"“{branch}” isn't a valid branch name")
    code, out, err = _git(["ls-remote", url, f"refs/heads/{branch}"], timeout=timeout)
    if code != 0:
        raise RepoWatchError(_first_line(err, f"Can't reach {url}"))
    for line in out.splitlines():
        sha, _, ref = line.partition("\t")
        if ref.strip() == f"refs/heads/{branch}":
            return sha.strip(), branch
    return None, branch


# ---------------------------------------------------------------- words
def short(sha: str | None) -> str:
    return (sha or "")[:7]


def repo_label(url: str) -> str:
    """A short name for a remote URL: ``https://github.com/me/app.git`` -> ``me/app``."""
    tail = re.sub(r"\.git/?$", "", url.rstrip("/"))
    tail = tail.split(":", 1)[1] if re.match(r"^[\w.-]+@[^\s:/]+:", tail) else tail
    parts = [p for p in re.split(r"[/:]", tail) if p]
    return "/".join(parts[-2:]) if len(parts) >= 2 else (parts[-1] if parts else url)


def describe_seconds(s: int) -> str:
    if s % 3600 == 0 and s >= 3600:
        return f"{s // 3600} h"
    if s % 60 == 0 and s >= 60:
        return f"{s // 60} min"
    return f"{s} s"


def describe(data: dict[str, Any], repo_name: str | None = None) -> str:
    """One line for the monitor: "Checks app · main every 1 min"."""
    t = target_of(data)
    every = describe_seconds(watch_of(data))
    if t is None:
        return f"No repo picked yet · every {every}"
    src, where, branch = t
    name = repo_name or (repo_label(where) if src == REMOTE else "a repo")
    return f"Checks {name} · {branch or ('current branch' if src == LOCAL else 'default branch')} every {every}"
