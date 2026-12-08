"""Workflows: visual graphs that connect triggers, echoes (agents), vaults and repos.

A workflow is a JSON file in ``<home>/internal-workflows/<id>.json``::

    {"id", "name", "enabled", "nodes": [{"id", "type", "x", "y", "data": {...}}],
     "edges": [{"id", "source", "target", "source_handle"}]}

Triggers start a run; every other node receives the previous node's output as ``{{input}}`` and
passes its own output on along its outgoing edges. A node has one or more named exits (``NODE_EXITS``,
default ``["out"]``; IF/CASE have ``true``/``false``) and each exit can connect to any number of nodes.
An edge leaves from one exit (``source_handle``; edges saved before exits existed mean ``"out"``). A step
returns its output, or ``(output, exit)``; only the edges of that exit are followed. A workflow can have as many triggers as the user
wants. Runs are kept (last 50) in ``<id>.runs.json`` and streamed to the UI as ``workflow.run``.
Every finished run also leaves a one-line summary in ``history/<YYYY-MM-DD>.jsonl`` (the local day
it started), which the monitor reads to show any past day.

Triggers fire only while BRAIN2 runs: a scheduler thread checks schedules and calendar events every
20 s, and vault/repo triggers react to the app's own change events.

Every node type belongs to one category (``NODE_TYPES``), shown in the editor in this order:

WHEN        trigger.manual · trigger.schedule · trigger.repo · trigger.calendar · (legacy) trigger.vault
OPERATORS   (legacy) filter
DO          agent · vault.write · repo.command

Stored type strings never change, so older workflow files keep loading. ``RESERVED_TYPES`` lists the ids
that later node kinds will use; they are rejected until their node is implemented.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from fnmatch import fnmatch
from pathlib import Path
from typing import Any, Callable

WHEN, OPERATOR, DO = "when", "operator", "do"
CATEGORIES = (WHEN, OPERATOR, DO)

# Every node type BRAIN2 can store and run, with its category.
NODE_TYPES: dict[str, str] = {
    "trigger.manual": WHEN,
    "trigger.schedule": WHEN,
    "trigger.repo": WHEN,
    "trigger.calendar": WHEN,
    "trigger.vault": WHEN,  # legacy: "Note changed", superseded by trigger.file
    "filter": OPERATOR,  # legacy: "Only if…", superseded by op.if
    "agent": DO,  # Ask an echo
    "vault.write": DO,  # Write a doc
    "repo.command": DO,  # Run in terminal (legacy storage, superseded by terminal.run)
}

# Ids reserved for node kinds that are not implemented yet: still rejected by validation.
RESERVED_TYPES: dict[str, str] = {
    "trigger.always": WHEN,
    "trigger.file": WHEN,
    "trigger.message": WHEN,
    "op.if": OPERATOR,
    "op.case": OPERATOR,
    "op.aggregate": OPERATOR,
    "op.set_var": OPERATOR,
    "doc.update": DO,
    "terminal.run": DO,
    "do.beep": DO,
    "do.open_file": DO,
}


DEFAULT_EXIT = "out"

# The named exits of node types that have more than the default one (order = top to bottom on the canvas).
NODE_EXITS: dict[str, list[str]] = {
    "op.if": ["true", "false"],
    "op.case": ["true", "false"],
}


def exits(t: str | None) -> list[str]:
    """The exits a node of type ``t`` can connect from (default: the single ``"out"`` exit)."""
    return list(NODE_EXITS.get(t or "", [DEFAULT_EXIT]))


def category(t: str | None) -> str | None:
    """The category of a known node type (``None`` when it's unknown or not implemented yet)."""
    return NODE_TYPES.get(t or "")


def is_when(t: str | None) -> bool:
    """True for nodes that start a run (nothing may connect into them)."""
    return category(t) == WHEN


MAX_STEPS = 60
MAX_RUNS = 50
VAR_RE = re.compile(r"\{\{\s*(\w+)\s*\}\}")


class WorkflowError(Exception):
    status = 400


class WorkflowNotFound(WorkflowError):
    status = 404


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def render(template: str, vars: dict[str, str]) -> str:
    return VAR_RE.sub(lambda m: vars.get(m.group(1), m.group(0)), template or "")


class Stop(Exception):
    """A filter stopped this branch (not an error)."""


class WorkflowService:
    def __init__(self, home: Path, publish: Callable[[dict], None], *, vaults=None, repos=None, echoes=None,
                 calendars=None, clock: Callable[[], datetime] | None = None):
        self.root = Path(home) / "internal-workflows"
        self.publish = publish
        self.vaults = vaults
        self.repos = repos
        self.echoes = echoes
        self.calendars = calendars
        self.clock = clock or (lambda: datetime.now().astimezone())
        self._lock = threading.Lock()
        self._runs_lock = threading.Lock()
        self._fired: dict[str, Any] = {}  # schedule/calendar de-duplication
        self._own_writes: dict[tuple[str, str], float] = {}  # (vault, path) written by a workflow
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._active: set[str] = set()

    # ------------------------------------------------------------ storage
    def _file(self, wid: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{6,32}", wid or ""):
            raise WorkflowNotFound("Workflow not found")
        return self.root / f"{wid}.json"

    def list(self) -> list[dict[str, Any]]:
        if not self.root.is_dir():
            return []
        out = []
        for f in self.root.glob("*.json"):
            if f.name.endswith(".runs.json"):
                continue
            try:
                wf = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            wf["last_run"] = (self.runs(wf["id"])[:1] or [None])[0]
            out.append(wf)
        return sorted(out, key=lambda w: (w.get("sort_order", 0), w.get("name", "").lower()))

    def get(self, wid: str) -> dict[str, Any]:
        f = self._file(wid)
        if not f.is_file():
            raise WorkflowNotFound("Workflow not found")
        return json.loads(f.read_text(encoding="utf-8"))

    def _save(self, wf: dict[str, Any]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        f = self._file(wf["id"])
        tmp = f.with_name(f".{f.name}.tmp")
        tmp.write_text(json.dumps(wf, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, f)

    def _check(self, wf: dict[str, Any]) -> None:
        name = (wf.get("name") or "").strip()
        if not name:
            raise WorkflowError("Give the workflow a name")
        wf["name"] = name[:120]
        nodes = wf.get("nodes") or []
        ids = set()
        for n in nodes:
            if n.get("type") not in NODE_TYPES:
                if n.get("type") in RESERVED_TYPES:
                    raise WorkflowError(f"This kind of node isn't available yet: {n.get('type')}")
                raise WorkflowError(f"Unknown step type: {n.get('type')}")
            if not n.get("id") or n["id"] in ids:
                raise WorkflowError("Every step needs a unique id")
            ids.add(n["id"])
            n.setdefault("data", {})
        types = {n["id"]: n["type"] for n in nodes}
        edges = []
        seen: set[tuple[str, str, str]] = set()
        for e in wf.get("edges") or []:
            if e.get("source") in ids and e.get("target") in ids and e["source"] != e["target"]:
                if is_when(types[e["target"]]):
                    raise WorkflowError("Nothing can connect into a WHEN node: WHEN nodes start the workflow")
                handle = e.get("source_handle") or DEFAULT_EXIT  # edges from before exits existed
                if not isinstance(handle, str) or handle not in exits(types[e["source"]]):
                    raise WorkflowError(f"A {types[e['source']]} node has no exit called “{handle}”")
                key = (e["source"], handle, e["target"])
                if key in seen:
                    continue  # the same exit connected twice to the same node
                seen.add(key)
                edge = {"id": e.get("id") or uuid.uuid4().hex[:8], "source": e["source"], "target": e["target"]}
                if e.get("source_handle"):
                    edge["source_handle"] = handle  # older edges stay as they were stored (= "out")
                edges.append(edge)
        wf["nodes"], wf["edges"] = nodes, edges
        wf["enabled"] = bool(wf.get("enabled", False))

    def create(self, data: dict[str, Any]) -> dict[str, Any]:
        wf = {"name": data.get("name"), "enabled": False, "nodes": data.get("nodes") or [
            {"id": "t1", "type": "trigger.manual", "x": 80, "y": 160, "data": {}},
        ], "edges": data.get("edges") or []}
        self._check(wf)
        with self._lock:
            wf["id"] = uuid.uuid4().hex[:12]
            wf["created_at"] = wf["updated_at"] = now_iso()
            wf["sort_order"] = len(self.list())
            self._save(wf)
        self.publish({"type": "workflows.changed"})
        return wf

    def update(self, wid: str, data: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            wf = self.get(wid)
            for k in ("name", "enabled", "nodes", "edges", "sort_order", "viewport"):
                if k in data and data[k] is not None:
                    wf[k] = data[k]
            self._check(wf)
            wf["updated_at"] = now_iso()
            self._save(wf)
        self.publish({"type": "workflows.changed"})
        return wf

    def delete(self, wid: str) -> None:
        f = self._file(wid)
        if not f.is_file():
            raise WorkflowNotFound("Workflow not found")
        f.unlink()
        self._runs_file(wid).unlink(missing_ok=True)
        self.publish({"type": "workflows.changed"})

    def duplicate(self, wid: str) -> dict[str, Any]:
        wf = self.get(wid)
        return self.create({"name": f"{wf['name']} copy", "nodes": wf["nodes"], "edges": wf["edges"]})

    # ------------------------------------------------------------ runs
    def _runs_file(self, wid: str) -> Path:
        return self.root / f"{wid}.runs.json"

    def runs(self, wid: str) -> list[dict[str, Any]]:
        try:
            return json.loads(self._runs_file(wid).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []

    def _store_run(self, run: dict[str, Any]) -> None:
        with self._runs_lock:
            runs = [r for r in self.runs(run["workflow_id"]) if r["id"] != run["id"]]
            runs.insert(0, run)
            self.root.mkdir(parents=True, exist_ok=True)
            self._runs_file(run["workflow_id"]).write_text(json.dumps(runs[:MAX_RUNS], ensure_ascii=False), encoding="utf-8")
        self.publish({"type": "workflow.run", "workflow_id": run["workflow_id"], "run": run})

    def start(self, wid: str, trigger_id: str | None = None, payload: str = "", label: str = "Run now",
              wait: bool = False) -> dict[str, Any]:
        """Start a run from ``trigger_id`` (default: the first manual trigger, else every trigger)."""
        wf = self.get(wid)
        triggers = [n for n in wf["nodes"] if is_when(n["type"])]
        if trigger_id:
            starts = [n for n in triggers if n["id"] == trigger_id]
        else:
            starts = [n for n in triggers if n["type"] == "trigger.manual"] or triggers
        if not starts:
            raise WorkflowError("Add a trigger to start this workflow")
        run = {"id": uuid.uuid4().hex[:10], "workflow_id": wid, "trigger": label, "started_at": now_iso(),
               "finished_at": None, "status": "running", "steps": []}
        self._store_run(run)
        t = threading.Thread(target=self._execute, args=(wf, starts, payload, run), daemon=True, name=f"workflow-{wid}")
        t.start()
        if wait:
            t.join()
            return self.runs(wid)[0]
        return run

    def _execute(self, wf: dict[str, Any], starts: list[dict], payload: str, run: dict[str, Any]) -> None:
        nodes = {n["id"]: n for n in wf["nodes"]}
        # (source, exit) -> targets, in edge order; an edge without an exit leaves from "out".
        out_edges: dict[tuple[str, str], list[str]] = {}
        for e in wf["edges"]:
            out_edges.setdefault((e["source"], e.get("source_handle") or DEFAULT_EXIT), []).append(e["target"])
        queue: deque[tuple[str, str]] = deque()
        for s in starts:
            run["steps"].append(self._step(s, "", payload, "done"))
            for t in out_edges.get((s["id"], DEFAULT_EXIT), []):
                queue.append((t, payload))
        self._store_run(run)
        steps = 0
        failed = False
        while queue and steps < MAX_STEPS:
            node_id, data = queue.popleft()
            node = nodes.get(node_id)
            if not node:
                continue
            steps += 1
            step = self._step(node, data, "", "running")
            run["steps"].append(step)
            self._store_run(run)
            try:
                result = self._run_node(wf, node, data, payload)
                output, exit_ = result if isinstance(result, tuple) else (result, DEFAULT_EXIT)
                step.update(status="done", output=output, finished_at=now_iso())
                if exit_ != DEFAULT_EXIT or len(exits(node["type"])) > 1:
                    step["exit"] = exit_
                for t in out_edges.get((node_id, exit_), []):
                    queue.append((t, output))
            except Stop as e:
                step.update(status="skipped", output=str(e), finished_at=now_iso())
            except Exception as e:  # noqa: BLE001 - recorded on the step, the rest of the run stops
                step.update(status="error", error=str(e) or e.__class__.__name__, finished_at=now_iso())
                failed = True
                break
            self._store_run(run)
        run["status"] = "error" if failed else ("stopped" if queue else "done")
        run["finished_at"] = now_iso()
        self._store_run(run)
        self._record_history(wf, run)

    # ------------------------------------------------------------ history + monitor
    def _history_file(self, day: str) -> Path:
        return self.root / "history" / f"{day}.jsonl"

    @staticmethod
    def _local(iso: str) -> datetime:
        return datetime.fromisoformat(iso).astimezone()

    def _summary(self, wf_name: str, run: dict[str, Any]) -> dict[str, Any]:
        err = next((st.get("error") for st in run.get("steps", []) if st.get("error")), None)
        return {"id": run["id"], "workflow_id": run["workflow_id"], "workflow": wf_name, "trigger": run.get("trigger"),
                "status": run["status"], "started_at": run["started_at"], "finished_at": run.get("finished_at"),
                "steps": max(0, len(run.get("steps", [])) - 1), "error": err}

    def _record_history(self, wf: dict[str, Any], run: dict[str, Any]) -> None:
        try:
            f = self._history_file(self._local(run["started_at"]).strftime("%Y-%m-%d"))
            f.parent.mkdir(parents=True, exist_ok=True)
            with self._runs_lock, f.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(self._summary(wf["name"], run), ensure_ascii=False) + "\n")
        except (OSError, ValueError):
            pass  # the monitor is a convenience; the run itself is stored

    def monitor(self, day: str) -> dict[str, Any]:
        """One local day: the runs that happened (or are running) and what is planned to run.
        Vault and repo triggers can't be predicted: they're listed as "listening"."""
        try:
            d0 = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=self.clock().tzinfo)
        except ValueError as e:
            raise WorkflowError("day must be YYYY-MM-DD") from e
        d1 = d0 + timedelta(days=1)
        now = self.clock()
        wfs = self.list()
        names = {w["id"]: w["name"] for w in wfs}
        runs: dict[str, dict[str, Any]] = {}
        try:
            for ln in self._history_file(day).read_text(encoding="utf-8").splitlines():
                try:
                    r = json.loads(ln)
                    runs[r["id"]] = r
                except (ValueError, KeyError):
                    continue
        except OSError:
            pass
        # Runs still going (or from before the history existed) come from the per-workflow run lists.
        for w in wfs:
            for r in self.runs(w["id"]):
                try:
                    started = self._local(r["started_at"])
                except (KeyError, ValueError):
                    continue
                if d0 <= started < d1 and (r["id"] not in runs or r["status"] == "running"):
                    runs[r["id"]] = self._summary(w["name"], r)
        for r in runs.values():
            r["workflow"] = names.get(r["workflow_id"], r.get("workflow"))
        planned: list[dict[str, Any]] = []
        listening: list[dict[str, Any]] = []
        if d1 > now:
            start = max(d0, now)
            for w in wfs:
                if not w.get("enabled"):
                    continue
                for n in w["nodes"]:
                    nd = n.get("data") or {}
                    base = {"workflow_id": w["id"], "workflow": w["name"], "node_id": n["id"]}
                    if n["type"] == "trigger.schedule":
                        every = nd.get("every") or "daily"
                        if every == "minutes":
                            minutes = max(1, int(nd.get("minutes") or 60))
                            k = self._fired.get(f"{w['id']}:{n['id']}:sched")
                            nxt = (k + timedelta(minutes=minutes)) if isinstance(k, datetime) else start + timedelta(minutes=minutes)
                            while nxt < start:
                                nxt += timedelta(minutes=minutes)
                            if nxt < d1:
                                count = int((d1 - nxt).total_seconds() // (minutes * 60)) + 1
                                planned.append({**base, "at": nxt.isoformat(), "label": f"Every {minutes} min",
                                                "repeat": {"minutes": minutes, "count": count}})
                            continue
                        hh, _, mm = (nd.get("time") or "09:00").partition(":")
                        try:
                            at = d0.replace(hour=int(hh), minute=int(mm or 0))
                        except ValueError:
                            continue
                        if every == "weekdays" and at.weekday() >= 5:
                            continue
                        if at >= now:
                            planned.append({**base, "at": at.isoformat(), "label": f"Daily at {at:%H:%M}"
                                            if every == "daily" else f"Weekdays at {at:%H:%M}"})
                    elif n["type"] == "trigger.calendar" and self.calendars:
                        lead = max(0, int(nd.get("minutes_before") or 10))
                        try:
                            events = self.calendars.events((start + timedelta(minutes=lead)).astimezone(timezone.utc).isoformat(),
                                                           (d1 + timedelta(minutes=lead)).astimezone(timezone.utc).isoformat(),
                                                           [nd["calendar_id"]] if nd.get("calendar_id") else None)
                        except Exception:  # noqa: BLE001 - calendars may be syncing
                            events = []
                        for ev in events:
                            ev_start = str(ev.get("start") or "")
                            if len(ev_start) <= 10:
                                continue  # all-day events don't trigger
                            try:
                                at = datetime.fromisoformat(ev_start.replace("Z", "+00:00")).astimezone() - timedelta(minutes=lead)
                            except ValueError:
                                continue
                            if start <= at < d1:
                                planned.append({**base, "at": at.isoformat(),
                                                "label": f"{lead} min before “{ev.get('title') or 'event'}”"})
                    elif n["type"] in ("trigger.vault", "trigger.repo"):
                        listening.append({**base, "label": "When a note changes" if n["type"] == "trigger.vault" else "When the repo changes"})
        planned.sort(key=lambda p: p["at"])
        return {"day": day, "today": now.strftime("%Y-%m-%d"),
                "runs": sorted(runs.values(), key=lambda r: r["started_at"], reverse=True),
                "planned": planned, "listening": listening}

    @staticmethod
    def _step(node: dict, data: str, output: str, status: str) -> dict[str, Any]:
        return {"node_id": node["id"], "type": node["type"], "status": status, "input": data[:20000],
                "output": output[:20000], "started_at": now_iso(), "finished_at": now_iso() if status == "done" else None}

    def _vars(self, wf: dict, data: str, payload: str) -> dict[str, str]:
        now = self.clock()
        return {"input": data, "trigger": payload, "date": now.strftime("%Y-%m-%d"), "time": now.strftime("%H:%M"),
                "workflow": wf["name"]}

    def _folder(self, ref: dict | None) -> str | None:
        if not ref or not ref.get("id"):
            return None
        if ref.get("kind") == "vault" and self.vaults:
            return str(self.vaults.root(ref["id"]))
        if ref.get("kind") == "repo" and self.repos:
            return str(self.repos.path(ref["id"]))
        return None

    def _run_node(self, wf: dict, node: dict, data: str, payload: str) -> str | tuple[str, str]:
        """Runs one step: returns its output (leaves from the "out" exit) or ``(output, exit)``."""
        d = node.get("data") or {}
        vars = self._vars(wf, data, payload)
        kind = node["type"]
        if kind == "filter":
            needle = (d.get("contains") or "").strip()
            hit = needle.lower() in data.lower() if needle else bool(data.strip())
            if hit == bool(d.get("negate")):
                raise Stop(f"Stopped: the input {'contains' if d.get('negate') else 'does not contain'} “{needle}”" if needle else "Stopped: empty input")
            return data
        if kind == "agent":
            if not self.echoes or not d.get("echo_id"):
                raise WorkflowError("Pick the echo (agent) for this step")
            template = d.get("prompt") or "{{input}}"
            prompt = render(template, vars)
            if "{{input}}" not in template.replace(" ", "") and data.strip():
                prompt += f"\n\n---\nInput from the previous step:\n\n{data}"
            folder = self._folder(d.get("folder"))
            extra = (f"You are running as a step of the BRAIN2 workflow “{wf['name']}”."
                     + (f" Work in this folder: {folder}" if folder else "")
                     + " Answer with the result only: it is passed to the next step.")
            res = self.echoes.run(d["echo_id"], prompt, cwd=folder, extra=extra, wait=True, timeout=3600)
            if res.get("code") not in (None, 0):
                raise WorkflowError(f"The agent stopped with exit code {res['code']}")
            return res.get("output") or ""
        if kind == "vault.write":
            if not self.vaults or not d.get("vault_id"):
                raise WorkflowError("Pick the vault to write to")
            path = render(d.get("path") or "Workflow output {{date}}.md", vars).strip().lstrip("/")
            if not path.endswith(".md") and "." not in Path(path).name:
                path += ".md"
            text = render(d.get("content") or "{{input}}", vars)
            mode = d.get("mode") or "append"
            if mode == "append":
                try:
                    old = self.vaults.read_file(d["vault_id"], path).get("content") or ""
                except Exception:  # noqa: BLE001 - new file
                    old = ""
                text = (old.rstrip("\n") + "\n\n" + text) if old.strip() else text
            self._own_writes[(d["vault_id"], path)] = time.time()
            self.vaults.write_file(d["vault_id"], path, text)
            return text if mode != "append" else render(d.get("content") or "{{input}}", vars)
        if kind == "repo.command":
            if not self.repos or not d.get("repo_id") or not (d.get("command") or "").strip():
                raise WorkflowError("Pick the repo and the command to run")
            res = self.repos.run_in_repo(d["repo_id"], render(d["command"], vars))
            if res.get("code"):
                raise WorkflowError(res.get("error") or f"The command stopped with exit code {res['code']}")
            return res.get("output") or ""
        raise WorkflowError(f"{kind} can't run as a step")

    # ------------------------------------------------------------ automatic triggers
    def _enabled(self) -> list[dict[str, Any]]:
        return [w for w in self.list() if w.get("enabled")]

    def on_event(self, ev: dict[str, Any]) -> None:
        """Bus subscriber: vault and repo changes start the workflows that listen for them."""
        t = ev.get("type")
        if t not in ("vault.changed", "repo.changed"):
            return
        now = time.time()
        for wf in self._enabled():
            for n in wf["nodes"]:
                d = n.get("data") or {}
                if t == "vault.changed" and n["type"] == "trigger.vault" and d.get("vault_id") == ev.get("vault_id"):
                    folder = (d.get("folder") or "").strip("/")
                    pattern = d.get("pattern") or "*.md"
                    paths = [p for p in ev.get("paths") or []
                             if (not folder or p.startswith(folder + "/")) and fnmatch(Path(p).name, pattern)
                             and now - self._own_writes.get((ev["vault_id"], p), 0) > 10]
                    if paths:
                        self._fire(wf, n, "\n".join(paths), f"Changed: {', '.join(paths[:3])}", key=f"{n['id']}:{'|'.join(paths)}", within=5)
                if t == "repo.changed" and ev.get("origin") == "head" and n["type"] == "trigger.repo" and d.get("repo_id") == ev.get("repo_id"):
                    self._fire(wf, n, f"Repository changed: now on {ev.get('branch') or 'a detached HEAD'}", "Repo changed",
                               key=f"{n['id']}", within=3)

    def _fire(self, wf: dict, node: dict, payload: str, label: str, key: str, within: float = 0) -> None:
        k = f"{wf['id']}:{key}"
        last = self._fired.get(k, 0)
        if within and time.time() - last < within:
            return
        self._fired[k] = time.time()
        try:
            self.start(wf["id"], node["id"], payload, label)
        except WorkflowError:
            pass

    def tick(self) -> None:
        """Called every ~20 s: schedules and upcoming calendar events."""
        now = self.clock()
        for wf in self._enabled():
            for n in wf["nodes"]:
                d = n.get("data") or {}
                if n["type"] == "trigger.schedule":
                    self._tick_schedule(wf, n, d, now)
                elif n["type"] == "trigger.calendar" and self.calendars:
                    self._tick_calendar(wf, n, d, now)

    def _tick_schedule(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        every = d.get("every") or "daily"
        k = f"{wf['id']}:{n['id']}:sched"
        if every == "minutes":
            minutes = max(1, int(d.get("minutes") or 60))
            last = self._fired.get(k)
            if last is None:
                self._fired[k] = now  # first interval starts now
            elif (now - last).total_seconds() >= minutes * 60:
                self._fired[k] = now
                self._start_safe(wf, n, f"Scheduled run at {now:%Y-%m-%d %H:%M}", f"Every {minutes} min")
            return
        hh, _, mm = (d.get("time") or "09:00").partition(":")
        try:
            at = now.replace(hour=int(hh), minute=int(mm or 0), second=0, microsecond=0)
        except ValueError:
            return
        if every == "weekdays" and now.weekday() >= 5:
            return
        if at <= now < at + timedelta(minutes=5) and self._fired.get(k) != now.date():
            self._fired[k] = now.date()
            self._start_safe(wf, n, f"Scheduled run at {now:%Y-%m-%d %H:%M}", f"Daily at {at:%H:%M}")

    def _tick_calendar(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        lead = max(0, int(d.get("minutes_before") or 10))
        start = now.astimezone(timezone.utc)
        end = start + timedelta(minutes=lead)
        try:
            events = self.calendars.events(start.isoformat(), end.isoformat(), [d["calendar_id"]] if d.get("calendar_id") else None)
        except Exception:  # noqa: BLE001 - calendars may be syncing
            return
        for ev in events:
            ev_start = str(ev.get("start") or "")
            if ev_start < start.isoformat()[:len(ev_start)] and len(ev_start) > 10:
                continue  # already started
            k = f"{wf['id']}:{n['id']}:{ev.get('id')}:{ev_start}"
            if k in self._fired:
                continue
            self._fired[k] = True
            text = f"Event: {ev.get('title') or '(no title)'}\nStarts: {ev_start}\n" + (f"Where: {ev['location']}\n" if ev.get("location") else "") \
                + (f"\n{ev['description']}" if ev.get("description") else "")
            self._start_safe(wf, n, text, f"Event: {ev.get('title') or 'event'}")

    def _start_safe(self, wf: dict, n: dict, payload: str, label: str) -> None:
        try:
            self.start(wf["id"], n["id"], payload, label)
        except WorkflowError:
            pass

    def start_scheduler(self, interval: float = 20.0) -> None:
        if self._thread:
            return
        self._stop.clear()

        def loop() -> None:
            while not self._stop.wait(interval):
                try:
                    self.tick()
                except Exception:  # noqa: BLE001 - keep the scheduler alive
                    pass

        self._thread = threading.Thread(target=loop, name="workflow-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3)
            self._thread = None
