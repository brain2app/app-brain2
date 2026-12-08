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

Every run records its ``origin`` (``"manual"``: started from the app with POST /run; ``"automatic"``: started
by the scheduler or an app event) and its ``trigger_node``. Runs and history lines written before origins existed
are reported with an inferred origin (trigger label "Run now" = manual, anything else = automatic).

While a run goes, a run context (``RunContext``) keeps every finished node's ``{output, exit, name}``, the run
variables (``vars``, set by SET VARIABLE) and the trigger payload. Templates (``render``) can use ``{{input}}``,
``{{trigger}}``, ``{{date}}``, ``{{time}}``, ``{{workflow}}``, ``{{node.<id>}}`` / ``{{node."Node name"}}`` (optionally
``.output`` / ``.exit`` / ``.name``), ``{{var.NAME}}`` and ``{{clock.<id>.time}}`` (``.date``, ``.datetime``);
anything unknown is left as written.

Join nodes (``JOIN_TYPES``) don't run once per arrival: they wait until every branch that could still reach them
has arrived or died (skipped, other exit taken, never reached), then run once with the list of inputs
(``RunContext.inputs``). A run can be stopped (``request_stop``): the running step finishes, nothing else starts and
the run ends as ``"stopped"``.

Triggers fire only while BRAIN2 runs: a scheduler thread checks schedules and calendar events every
20 s, and vault/repo triggers react to the app's own change events. An On Schedule trigger may name a ``clock``
(``clocks.ClockService``: the OS clock or a user clock in another timezone); its times are counted on that clock.
A clock that no longer exists falls back to the OS clock and the run records a warning (``run["warnings"]``).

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
from zoneinfo import ZoneInfo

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


# Node types that wait for every incoming branch and then run once with all the inputs (AGGREGATE TEXT).
JOIN_TYPES: set[str] = {"op.aggregate"}


def is_join(t: str | None) -> bool:
    """True for node types that join branches: they run once, after every incoming branch arrived or died."""
    return (t or "") in JOIN_TYPES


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
MANUAL, AUTOMATIC = "manual", "automatic"
MANUAL_LABEL = "Run now"
VAR_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
NODE_REF_RE = re.compile(r'node\.(?:"([^"]+)"|([\w-]+))(?:\.(output|exit|name))?')
VAR_REF_RE = re.compile(r"var\.([\w-]+)")
CLOCK_REF_RE = re.compile(r"clock\.([\w-]+)\.(time|date|datetime)")


class WorkflowError(Exception):
    status = 400


class WorkflowNotFound(WorkflowError):
    status = 404


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def origin_of(run: dict[str, Any]) -> str:
    """A run's origin; runs stored before origins existed: "Run now" = manual, anything else = automatic."""
    o = run.get("origin")
    if o in (MANUAL, AUTOMATIC):
        return o
    return MANUAL if run.get("trigger") == MANUAL_LABEL else AUTOMATIC


def node_name(node: dict[str, Any]) -> str:
    return str((node.get("data") or {}).get("title") or "").strip()


class RunContext:
    """What one run knows so far: finished nodes, variables, the trigger payload and the inputs of a join node."""

    def __init__(self, trigger: str = "", clock: Callable[[str, str], str | None] | None = None):
        self.nodes: dict[str, dict[str, str]] = {}
        self.vars: dict[str, str] = {}
        self.trigger = trigger
        self.inputs: list[str] = []
        self.clock = clock

    def record(self, node: dict[str, Any], output: str, exit_: str = DEFAULT_EXIT) -> None:
        self.nodes.pop(node["id"], None)  # re-insert: the latest run of a node is the last entry
        self.nodes[node["id"]] = {"output": output, "exit": exit_, "name": node_name(node)}

    def node(self, ref: str, by_name: bool = False) -> dict[str, str] | None:
        if not by_name:
            return self.nodes.get(ref)
        hits = [n for n in self.nodes.values() if n["name"] == ref] or \
               [n for n in self.nodes.values() if n["name"].casefold() == ref.strip().casefold()]
        return hits[-1] if hits else None

    def resolve(self, expr: str) -> str | None:
        """The value of one ``{{...}}`` expression, or None when it means nothing here."""
        m = NODE_REF_RE.fullmatch(expr)
        if m:
            n = self.node(m.group(1), by_name=True) if m.group(1) is not None else self.node(m.group(2))
            return None if n is None else n[m.group(3) or "output"]
        m = VAR_REF_RE.fullmatch(expr)
        if m:
            return self.vars.get(m.group(1))
        m = CLOCK_REF_RE.fullmatch(expr)
        if m and self.clock:
            return self.clock(m.group(1), m.group(2))
        return None


def render(template: str, vars: dict[str, str], ctx: RunContext | None = None) -> str:
    """Fill ``{{name}}`` from ``vars`` and node / var / clock references from ``ctx``; unknown ones stay as written."""
    def sub(m: re.Match) -> str:
        expr = m.group(1)
        if expr in vars:
            return str(vars[expr])
        value = ctx.resolve(expr) if ctx else None
        return m.group(0) if value is None else str(value)
    return VAR_RE.sub(sub, template or "")


class Stop(Exception):
    """A filter stopped this branch (not an error)."""


class WorkflowService:
    def __init__(self, home: Path, publish: Callable[[dict], None], *, vaults=None, repos=None, echoes=None,
                 calendars=None, clocks=None, clock: Callable[[], datetime] | None = None):
        self.root = Path(home) / "internal-workflows"
        self.publish = publish
        self.vaults = vaults
        self.repos = repos
        self.echoes = echoes
        self.calendars = calendars
        self.clocks = clocks  # ClockService: user clocks in other timezones (schedules pick one)
        self.clock = clock or (lambda: datetime.now().astimezone())
        self._lock = threading.Lock()
        self._runs_lock = threading.Lock()
        self._fired: dict[str, Any] = {}  # schedule/calendar de-duplication
        self._own_writes: dict[tuple[str, str], float] = {}  # (vault, path) written by a workflow
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._active: set[str] = set()
        self._stops: dict[str, threading.Event] = {}  # run id -> stop flag, while the run executes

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
            runs = json.loads(self._runs_file(wid).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        for r in runs if isinstance(runs, list) else []:
            if isinstance(r, dict):
                r["origin"] = origin_of(r)  # runs stored before origins existed
                r.setdefault("trigger_node", None)
        return runs if isinstance(runs, list) else []

    def _store_run(self, run: dict[str, Any]) -> None:
        with self._runs_lock:
            runs = [r for r in self.runs(run["workflow_id"]) if r["id"] != run["id"]]
            runs.insert(0, run)
            self.root.mkdir(parents=True, exist_ok=True)
            self._runs_file(run["workflow_id"]).write_text(json.dumps(runs[:MAX_RUNS], ensure_ascii=False), encoding="utf-8")
        self.publish({"type": "workflow.run", "workflow_id": run["workflow_id"], "run": run})

    def start(self, wid: str, trigger_id: str | None = None, payload: str = "", label: str = MANUAL_LABEL,
              wait: bool = False, origin: str | None = None, warnings: list[str] | None = None) -> dict[str, Any]:
        """Start a run from ``trigger_id`` (default: the first manual trigger, else every trigger).
        ``origin`` is "manual" (the user asked for it) or "automatic" (scheduler, app events); when it's not given,
        a run labelled "Run now" is manual and anything else automatic."""
        wf = self.get(wid)
        triggers = [n for n in wf["nodes"] if is_when(n["type"])]
        if trigger_id:
            starts = [n for n in triggers if n["id"] == trigger_id]
        else:
            starts = [n for n in triggers if n["type"] == "trigger.manual"] or triggers
        if not starts:
            raise WorkflowError("Add a trigger to start this workflow")
        if origin not in (MANUAL, AUTOMATIC):
            origin = MANUAL if label == MANUAL_LABEL else AUTOMATIC
        run = {"id": uuid.uuid4().hex[:10], "workflow_id": wid, "trigger": label, "origin": origin,
               "trigger_node": starts[0]["id"], "started_at": now_iso(), "finished_at": None, "status": "running",
               "steps": []}
        if warnings:
            run["warnings"] = list(warnings)
        flag = threading.Event()
        with self._runs_lock:
            self._stops[run["id"]] = flag
        self._store_run(run)
        t = threading.Thread(target=self._execute, args=(wf, starts, payload, run), daemon=True, name=f"workflow-{wid}")
        t.start()
        if wait:
            t.join()
            return self.runs(wid)[0]
        return run

    def request_stop(self, wid: str, run_id: str) -> dict[str, Any]:
        """Stop a run: the step that is running finishes, nothing else starts, the run ends as "stopped".
        A run left "running" by an earlier BRAIN2 session is marked stopped at once."""
        self.get(wid)  # 404 for an unknown workflow
        run = next((r for r in self.runs(wid) if r.get("id") == run_id), None)
        if not run:
            raise WorkflowNotFound("Run not found")
        with self._runs_lock:
            flag = self._stops.get(run_id)
        if flag is not None:
            flag.set()
            run["stop_requested"] = True
            return run
        if run.get("status") == "running":  # nothing executes it any more
            run.update(status="stopped", stop_requested=True, finished_at=now_iso())
            for st in run.get("steps", []):
                if st.get("status") == "running":
                    st.update(status="error", error="Stopped", finished_at=run["finished_at"])
            self._store_run(run)
        return run

    def now_on(self, clock_id: str | None) -> tuple[datetime, str | None]:
        """The current time on a clock (``None`` / "os" = the computer's clock) and, when the clock doesn't
        exist (any more), a warning: the OS clock is used instead."""
        base = self.clock()
        if (clock_id or "") in ("", "os", "local"):
            return base, None
        if self.clocks is not None:
            c, known = self.clocks.resolve(clock_id)
            if known and c:
                return self.clocks.now(clock_id, base), None
        return base, f"Clock “{clock_id}” doesn't exist any more; the OS clock was used instead."

    def clock_usage(self, clock_id: str) -> list[str]:
        """Names of the workflows with an On Schedule trigger that uses this clock."""
        return [w["name"] for w in self.list()
                if any(n["type"] == "trigger.schedule" and (n.get("data") or {}).get("clock") == clock_id for n in w["nodes"])]

    def _clock_value(self, clock_id: str, field: str) -> str | None:
        """``{{clock.<id>.<field>}}``: "os" (or "local") is the computer's clock; any other id is a user clock."""
        if clock_id not in ("os", "local"):
            if self.clocks is None or not self.clocks.resolve(clock_id)[1]:
                return None
            now = self.clocks.now(clock_id, self.clock())
        else:
            now = self.clock()
        return {"time": now.strftime("%H:%M"), "date": now.strftime("%Y-%m-%d"),
                "datetime": now.strftime("%Y-%m-%d %H:%M")}.get(field)

    def _execute(self, wf: dict[str, Any], starts: list[dict], payload: str, run: dict[str, Any]) -> None:
        try:
            self._execute_graph(wf, starts, payload, run)
        finally:
            with self._runs_lock:
                self._stops.pop(run["id"], None)

    def _execute_graph(self, wf: dict[str, Any], starts: list[dict], payload: str, run: dict[str, Any]) -> None:
        nodes = {n["id"]: n for n in wf["nodes"]}
        # (source, exit) -> targets, in edge order; an edge without an exit leaves from "out".
        out_edges: dict[tuple[str, str], list[str]] = {}
        succ: dict[str, set[str]] = {}
        for e in wf["edges"]:
            out_edges.setdefault((e["source"], e.get("source_handle") or DEFAULT_EXIT), []).append(e["target"])
            succ.setdefault(e["source"], set()).add(e["target"])
        reach_cache: dict[str, set[str]] = {}

        def reach(src: str) -> set[str]:
            """Every node reachable from ``src`` along any exit (not counting ``src`` unless on a cycle)."""
            if src not in reach_cache:
                seen: set[str] = set()
                stack = list(succ.get(src, ()))
                while stack:
                    n = stack.pop()
                    if n not in seen:
                        seen.add(n)
                        stack.extend(succ.get(n, ()))
                reach_cache[src] = seen
            return reach_cache[src]

        with self._runs_lock:
            flag = self._stops.get(run["id"]) or threading.Event()
        ctx = RunContext(payload, self._clock_value)
        queue: deque[tuple[str, str]] = deque()
        joins: dict[str, list[str]] = {}  # join node -> inputs that arrived, waiting for the other branches
        for s in starts:
            run["steps"].append(self._step(s, "", payload, "done"))
            ctx.record(s, payload)
            for t in out_edges.get((s["id"], DEFAULT_EXIT), []):
                queue.append((t, payload))
        self._store_run(run)

        def ready_join() -> str | None:
            """A waiting join node that nothing still queued or waiting can reach any more."""
            for j in joins:
                if any(j == q or j in reach(q) for q, _ in queue):
                    continue
                if any(j in reach(o) for o in joins if o != j):
                    continue
                return j
            return None

        steps = 0
        failed = False
        stopped = False
        while steps < MAX_STEPS:
            if flag.is_set():
                stopped = True
                break
            j = ready_join()
            if j is not None:
                inputs = joins.pop(j)
                node_id, data = j, "\n\n".join(inputs)
            elif queue:
                node_id, data = queue.popleft()
                inputs = [data]
                if is_join((nodes.get(node_id) or {}).get("type")):
                    joins.setdefault(node_id, []).append(data)
                    continue
            else:
                break
            node = nodes.get(node_id)
            if not node:
                continue
            steps += 1
            ctx.inputs = inputs
            step = self._step(node, data, "", "running")
            run["steps"].append(step)
            self._store_run(run)
            try:
                result = self._run_node(wf, node, data, payload, ctx)
                output, exit_ = result if isinstance(result, tuple) else (result, DEFAULT_EXIT)
                step.update(status="done", output=output, finished_at=now_iso())
                if exit_ != DEFAULT_EXIT or len(exits(node["type"])) > 1:
                    step["exit"] = exit_
                ctx.record(node, output, exit_)
                for t in out_edges.get((node_id, exit_), []):
                    queue.append((t, output))
            except Stop as e:
                step.update(status="skipped", output=str(e), finished_at=now_iso())
            except Exception as e:  # noqa: BLE001 - recorded on the step, the rest of the run stops
                step.update(status="error", error=str(e) or e.__class__.__name__, finished_at=now_iso())
                failed = True
                break
            self._store_run(run)
        if not failed and not stopped and flag.is_set():
            stopped = True  # asked to stop while the last step ran
        if stopped:
            run["stop_requested"] = True
        run["status"] = "error" if failed else ("stopped" if stopped or queue or joins else "done")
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
                "origin": origin_of(run), "trigger_node": run.get("trigger_node"), "status": run["status"], "started_at": run["started_at"], "finished_at": run.get("finished_at"),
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
                    r["origin"] = origin_of(r)  # lines written before origins existed
                    r.setdefault("trigger_node", None)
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
                        for at, label in self._daily_times(nd, d0, d1, int(hh) if hh.isdigit() else -1,
                                                           int(mm) if mm.isdigit() else (0 if not mm else -1)):
                            if at >= now:
                                planned.append({**base, "at": at.isoformat(), "label": label})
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

    def _daily_times(self, nd: dict, d0: datetime, d1: datetime, hh: int, mm: int) -> list[tuple[datetime, str]]:
        """The daily / weekdays schedule times inside the local day ``[d0, d1)``, as local datetimes.
        With a user clock the time of day (and the weekday) is counted on that clock, so it can fall at any
        local hour, or twice / never in one local day."""
        if not (0 <= hh < 24 and 0 <= mm < 60):
            return []
        every = nd.get("every") or "daily"
        kind = "Daily" if every == "daily" else "Weekdays"
        tz = self.clocks.tz_of(nd.get("clock")) if self.clocks is not None and nd.get("clock") else None
        if not tz:
            at = d0.replace(hour=hh, minute=mm)
            if every == "weekdays" and at.weekday() >= 5:
                return []
            return [(at, f"{kind} at {at:%H:%M}")]
        z = ZoneInfo(tz)
        name = self.clocks.name_of(nd.get("clock"))
        out = []
        first = d0.astimezone(z).date() - timedelta(days=1)
        for i in range(3):
            day = first + timedelta(days=i)
            if every == "weekdays" and day.weekday() >= 5:
                continue
            at_clock = datetime(day.year, day.month, day.day, hh, mm, tzinfo=z)
            at = at_clock.astimezone(d0.tzinfo)
            if d0 <= at < d1:
                out.append((at, f"{kind} at {hh:02d}:{mm:02d} ({name})"))
        return out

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

    def _run_node(self, wf: dict, node: dict, data: str, payload: str,
                  ctx: RunContext | None = None) -> str | tuple[str, str]:
        """Runs one step: returns its output (leaves from the "out" exit) or ``(output, exit)``.
        ``ctx`` is the run so far: earlier node outputs, variables and, for a join node, every input."""
        d = node.get("data") or {}
        vars = self._vars(wf, data, payload)
        ctx = ctx or RunContext(payload, self._clock_value)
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
            prompt = render(template, vars, ctx)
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
            path = render(d.get("path") or "Workflow output {{date}}.md", vars, ctx).strip().lstrip("/")
            if not path.endswith(".md") and "." not in Path(path).name:
                path += ".md"
            text = render(d.get("content") or "{{input}}", vars, ctx)
            mode = d.get("mode") or "append"
            if mode == "append":
                try:
                    old = self.vaults.read_file(d["vault_id"], path).get("content") or ""
                except Exception:  # noqa: BLE001 - new file
                    old = ""
                text = (old.rstrip("\n") + "\n\n" + text) if old.strip() else text
            self._own_writes[(d["vault_id"], path)] = time.time()
            self.vaults.write_file(d["vault_id"], path, text)
            return text if mode != "append" else render(d.get("content") or "{{input}}", vars, ctx)
        if kind == "repo.command":
            if not self.repos or not d.get("repo_id") or not (d.get("command") or "").strip():
                raise WorkflowError("Pick the repo and the command to run")
            res = self.repos.run_in_repo(d["repo_id"], render(d["command"], vars, ctx))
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
            self.start(wf["id"], node["id"], payload, label, origin=AUTOMATIC)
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
        """``now`` is the computer's time; a schedule with a ``clock`` counts its times on that clock."""
        now, warning = self.now_on(d.get("clock")) if d.get("clock") else (now, None)
        every = d.get("every") or "daily"
        k = f"{wf['id']}:{n['id']}:sched"
        if every == "minutes":
            minutes = max(1, int(d.get("minutes") or 60))
            last = self._fired.get(k)
            if last is None:
                self._fired[k] = now  # first interval starts now
            elif (now - last).total_seconds() >= minutes * 60:
                self._fired[k] = now
                self._start_safe(wf, n, f"Scheduled run at {now:%Y-%m-%d %H:%M}", f"Every {minutes} min", warning)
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
            on = f" ({self.clocks.name_of(d['clock'])})" if d.get("clock") and self.clocks is not None and not warning else ""
            self._start_safe(wf, n, f"Scheduled run at {now:%Y-%m-%d %H:%M}", f"Daily at {at:%H:%M}{on}", warning)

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

    def _start_safe(self, wf: dict, n: dict, payload: str, label: str, warning: str | None = None) -> None:
        try:
            self.start(wf["id"], n["id"], payload, label, origin=AUTOMATIC, warnings=[warning] if warning else None)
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
