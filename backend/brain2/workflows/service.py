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
``.output`` / ``.exit`` / ``.name``; a CASE node also ``.case``, its matched case label; Write / Update a doc ``.path``, the path written), ``{{var.NAME}}`` and ``{{clock.<id>.time}}`` (``.date``, ``.datetime``);
anything unknown is left as written.

Join nodes (``JOIN_TYPES``) don't run once per arrival: they wait until every branch that could still reach them
has arrived or died (skipped, other exit taken, never reached), then run once with the list of inputs
(``RunContext.inputs``, with the node each came from in ``RunContext.input_sources``). AGGREGATE TEXT
(``op.aggregate``, rules in ``aggregate.py``) is the join node: it combines what it received into one text. A run can be stopped (``request_stop``): the running step finishes, nothing else starts and
the run ends as ``"stopped"``.

Background workflows can be paused (menu bar / tray, ``set_paused``; kept in ``state.json``): while paused no automatic
run starts (``WorkflowsPaused``), what falls due meanwhile is skipped rather than run late, and manual runs still work.

Triggers fire only while BRAIN2 runs: a scheduler thread checks schedules and calendar events every
20 s, and vault/repo triggers react to the app's own change events. An On Schedule trigger runs a CRON expression
(``cron.py``; data ``{cron, clock_id, widget?}``; older ``{every, time, minutes, clock}`` data is converted when
read, see ``cron.schedule_spec``) on a clock (``clocks.ClockService``: the OS clock or a user clock in another
timezone); its times are counted on that clock. A clock that no longer exists falls back to the OS clock and the
run records a warning (``run["warnings"]``).

Each scheduled minute fires once: the last fired minute of every schedule node is kept in
``internal-workflows/state.json`` (machine-local scheduler state, never synced), so a restart never fires the same
minute twice, and a run missed by more than ``SCHEDULE_GRACE`` (the app was closed, the computer slept) is skipped.
``planned(start, end)`` lists the upcoming scheduled runs for the monitor.

Every WHEN node that runs on time (On Schedule, Always on, File changed, Repo changed, Calendar event) has one
entry in the monitor's schedule registry (``monitor.MonitorRegistry``, ``internal-monitor/monitor.json``). It is
kept in sync on create / update / delete / duplicate and rebuilt from the workflow files at startup (and whenever
they change on disk); the scheduler and ``planned`` read their schedules from it. ``list()`` reports each
workflow's ``schedule_count``.

Always on (``trigger.always``, rules in ``always.py``) keeps a workflow running: the scheduler starts the node's next
run ``pause_seconds`` after the last one finished (never while a run of the workflow is going), only inside its
optional active window (counted on its clock), and backs off after 3 failed runs in a row. The loop state is kept in
memory (``always_status`` for the Inspector and the monitor's ``ongoing`` list); turning the workflow off stops it at
the next tick. The scheduler sleeps less than its 20 s when a loop is due sooner.

File changed (``trigger.file``, rules in ``filewatch.py``) watches one vault file: every ``watch_seconds`` (the
interval of its ``file`` entry in the monitor) the scheduler computes the file's MD5; the first check stores the
baseline (``state.json`` -> ``watches``), a different hash fires the workflow once. The trigger payload is the file's
content (``{{trigger.vault}}``, ``{{trigger.path}}`` and ``{{trigger.content}}`` read its parts). A missing file is a
warning, never a fire. A write by a Write a doc step of the same workflow moves the baseline, so it doesn't retrigger;
a change seen while a run of the workflow is going waits for the run to end.

Repo changed (``trigger.repo``, rules and git calls in ``repowatch.py``) watches one branch of a local (registered)
repo or a remote URL: every ``watch_seconds`` it reads the branch's commit (``git rev-parse`` / ``git ls-remote``,
never prompting, in a background thread so a slow host doesn't hold the scheduler). The first check is the baseline
(``state.json`` -> ``watches``), a new commit fires the workflow once with ``{{trigger.repo}}``,
``{{trigger.branch}}``, ``{{trigger.old_sha}}`` and ``{{trigger.new_sha}}``. A legacy node (``{repo_id}``) is local
on the current branch; a HEAD change seen by the repos watcher checks local nodes of that repo at once.

Calendar event (``trigger.calendar``, rules in ``calevent.py``) fires for the events of a calendar: any event, one
picked event, or any event happening at a date + hour; at the event's start plus a signed offset (legacy
``minutes_before`` = before) or at a custom CRON time during the event's day (all-day events only fire at a custom
time). Each fire has a dedupe key ``<workflow>:<node>:<event id>:<event start>`` kept in ``state.json``
(``calendar``), so an event fires once, even across restarts; ``planned`` lists the coming fires for the monitor.

Every node type belongs to one category (``NODE_TYPES``), shown in the editor in this order:

WHEN        trigger.manual · trigger.schedule · trigger.always · trigger.file · trigger.repo · trigger.calendar · (legacy) trigger.vault
OPERATORS   op.if · op.case · op.aggregate · op.set_var · (legacy) filter
DO          vault.write · doc.update · agent · terminal.run · do.beep · do.open_file · (legacy) repo.command

SET VARIABLE (``op.set_var``, rules and the global store in ``setvar.py``) sets ``{{var.NAME}}`` for the rest of the
run; with the ``global`` scope (default) it is also kept in ``internal-workflows/vars.json`` and seen by every later
run and every BRAIN2 terminal opened afterwards. Terminal steps get the variables exported before their command
(``_step_env``: global ones, then this run's), API echoes get them in their extra context.

Write a doc (``vault.write``, rules in ``writedoc.py``) writes a note from a folder + file name + content template; when
the note exists it overwrites it, writes a new copy next to it or stops (``if_exists``). Nodes from before wave 4
(``path`` + ``mode``) keep running exactly as before. Its output is the path written.

Update a doc (``doc.update``, rules in ``updatedoc.py``) changes a note in place: append, prepend (below the
frontmatter), replace all, replace a heading's section or insert below a heading; a missing note is created or stops
the run (``create_if_missing``). Its output is the path updated (``{{node.<id>.path}}``).

Ask an echo (``agent``, rules in ``askecho.py``) sends a prompt to an API or terminal echo with the run's variables
and the workflow context, waits at most ``timeout_min`` (default 60) and passes on its full output or its last
message. A non-zero exit fails the step with the end of the output; runs asking the same terminal echo are queued.

Run in terminal (``terminal.run``, rules in ``runterm.py``) types a command into a visible BRAIN2 terminal (the
workflow's shared tab, a new tab or the repo's tab) in a vault, a repo or a folder path, with the run's variables
exported first. Its output is what the command printed, its exit code is ``{{node.<id>.code}}``; a non-zero code fails
the step unless ``fail_on_nonzero`` is off. Older ``repo.command`` nodes run exactly as before until edited.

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
from concurrent.futures import TimeoutError as FutureTimeout
from datetime import datetime, timedelta, timezone
from fnmatch import fnmatch
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from . import aggregate as agglib
from . import askecho as asklib
from . import always as alwayslib
from . import beep as beeplib
from . import calevent as calevlib
from . import cases as caselib
from . import conditions as condlib
from . import cron as cronlib
from . import filewatch as filelib
from . import openfile as openlib
from . import repowatch as repolib
from . import runterm as termlib
from . import setvar as varlib
from . import updatedoc as updlib
from . import writedoc as doclib
from .clocks import OS_ALIASES, os_timezone_name
from .monitor import MonitorRegistry

WHEN, OPERATOR, DO = "when", "operator", "do"
CATEGORIES = (WHEN, OPERATOR, DO)

# Every node type BRAIN2 can store and run, with its category.
NODE_TYPES: dict[str, str] = {
    "trigger.manual": WHEN,
    "trigger.schedule": WHEN,
    "trigger.always": WHEN,  # Always on: re-runs after each run, with a pause (always.py)
    "trigger.file": WHEN,  # File changed: MD5 watch of one vault file (filewatch.py)
    "trigger.repo": WHEN,  # Repo changed: commit watch of a local or remote branch (repowatch.py)
    "trigger.calendar": WHEN,  # Calendar event: any / one event / a date + hour, at the event's or a custom time
    "trigger.vault": WHEN,  # legacy: "Note changed", superseded by trigger.file
    "op.if": OPERATOR,  # IF: conditions (conditions.py), exits TRUE / FALSE, passes its input on unchanged
    "op.case": OPERATOR,  # CASE: labelled condition groups (cases.py), exits TRUE / FALSE, label in {{node.<id>.case}}
    "op.aggregate": OPERATOR,  # AGGREGATE TEXT: join node, combines every incoming message into one (aggregate.py)
    "op.set_var": OPERATOR,  # SET VARIABLE: {{var.NAME}} + exported to later terminal steps (setvar.py)
    "filter": OPERATOR,  # legacy: "Only if…", superseded by op.if
    "agent": DO,  # Ask an echo
    "vault.write": DO,  # Write a doc
    "doc.update": DO,  # Update a doc: append / prepend / replace / a heading's section of a note (updatedoc.py)
    "terminal.run": DO,  # Run in terminal: a command in a visible terminal, in a vault / repo / folder (runterm.py)
    "repo.command": DO,  # legacy: Run in terminal in a repo's terminal, superseded by terminal.run
    "do.beep": DO,  # Beep a sound: publishes workflow.notify, the app plays it (beep.py)
    "do.open_file": DO,  # Open a file: checks the file, publishes workflow.notify, the app opens it (openfile.py)
}

# Ids reserved for node kinds that are not implemented yet: still rejected by validation.
RESERVED_TYPES: dict[str, str] = {
    "trigger.message": WHEN,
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
NODE_REF_RE = re.compile(r'node\.(?:"([^"]+)"|([\w-]+))(?:\.(output|exit|name|case|path|code))?')
VAR_REF_RE = re.compile(r"var\.([\w-]+)")
CLOCK_REF_RE = re.compile(r"clock\.([\w-]+)\.(time|date|datetime)")
TRIGGER_REF_RE = re.compile(r"trigger\.([\w-]+)")
WF_ID_RE = re.compile(r"[0-9a-f]{6,32}")
STATE_FILE = "state.json"  # scheduler state (last fired minute per schedule node); machine-local, never synced
SCHEDULE_GRACE = timedelta(minutes=5)  # a scheduled minute later than this is skipped, not run late
PLANNED_LIMIT = 5000  # most planned runs listed per schedule node and range
MONITOR_MAX_DAYS = 42  # the monitor's longest range (a month view of six weeks)
DENSE_PER_DAY = 24  # in the week / month monitor, a node with more runs than this in a day is one "repeat" entry
HISTORY_MAX_DAYS = 366  # the execution log's longest range
HISTORY_PAGE = 50  # the execution log's default page size
HISTORY_MAX_PAGE = 200
RUN_STATUSES = ("running", "done", "error", "stopped")


class WorkflowError(Exception):
    status = 400


class WorkflowNotFound(WorkflowError):
    status = 404


class WorkflowsPaused(WorkflowError):
    """An automatic run was refused: background workflows are paused (menu bar / tray, Settings → Workflow)."""
    status = 409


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

    def __init__(self, trigger: str = "", clock: Callable[[str, str], str | None] | None = None,
                 trigger_data: dict[str, Any] | None = None):
        self.nodes: dict[str, dict[str, str]] = {}
        self.vars: dict[str, str] = {}
        self.trigger = trigger
        self.trigger_data = trigger_data or {}  # named parts of the trigger payload, e.g. File changed's path
        self.inputs: list[str] = []
        self.input_sources: list[str] = []  # the node each of ``inputs`` came from (same order)
        self.clock = clock
        # The global variables (SET VARIABLE, scope global), read when a {{var.NAME}} isn't one of this run's.
        self.global_vars: Callable[[], dict[str, str]] | None = None
        self.run_id: str | None = None
        self.stop: threading.Event | None = None  # set when the user stops the run (long steps check it)

    def record(self, node: dict[str, Any], output: str, exit_: str = DEFAULT_EXIT,
               extra: dict[str, str] | None = None) -> None:
        """``extra``: more named values of the node (a CASE node's ``case``), read as ``{{node.<id>.<name>}}``."""
        self.nodes.pop(node["id"], None)  # re-insert: the latest run of a node is the last entry
        self.nodes[node["id"]] = {**(extra or {}), "output": output, "exit": exit_, "name": node_name(node)}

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
            return None if n is None else n.get(m.group(3) or "output")
        m = VAR_REF_RE.fullmatch(expr)
        if m:
            if m.group(1) in self.vars:
                return self.vars[m.group(1)]
            return (self.global_vars() if self.global_vars else {}).get(m.group(1))
        m = CLOCK_REF_RE.fullmatch(expr)
        if m and self.clock:
            return self.clock(m.group(1), m.group(2))
        m = TRIGGER_REF_RE.fullmatch(expr)
        if m and m.group(1) in self.trigger_data:
            return str(self.trigger_data[m.group(1)])
        return None


def is_reference(expr: str) -> bool:
    """True for a node / var / clock / trigger reference (``node.x``, ``var.X``...)."""
    return any(r.fullmatch(expr) for r in (NODE_REF_RE, VAR_REF_RE, CLOCK_REF_RE, TRIGGER_REF_RE))


def render(template: str, vars: dict[str, str], ctx: RunContext | None = None, *,
           missing: list[str] | None = None) -> str:
    """Fill ``{{name}}`` from ``vars`` and node / var / clock references from ``ctx``; unknown ones stay as written.
    With ``missing`` (a list), a reference that has no value in this run becomes empty text and is added to it
    (conditions read "a node that didn't run" as empty)."""
    def sub(m: re.Match) -> str:
        expr = m.group(1)
        if expr in vars:
            return str(vars[expr])
        value = ctx.resolve(expr) if ctx else None
        if value is None and missing is not None and is_reference(expr):
            missing.append(expr)
            return ""
        return m.group(0) if value is None else str(value)
    return VAR_RE.sub(sub, template or "")


class Stop(Exception):
    """A filter stopped this branch (not an error)."""


class WorkflowService:
    def __init__(self, home: Path, publish: Callable[[dict], None], *, vaults=None, repos=None, echoes=None,
                 calendars=None, clocks=None, terminals=None, clock: Callable[[], datetime] | None = None):
        self.root = Path(home) / "internal-workflows"
        self.publish = publish
        self.vaults = vaults
        self.repos = repos
        self.echoes = echoes
        self.calendars = calendars
        self.terminals = terminals  # TerminalManager: Run in terminal steps type into visible terminals
        self._term_locks: dict[str, threading.Lock] = {}  # terminal key -> its turn (Run in terminal steps)
        self.clocks = clocks  # ClockService: user clocks in other timezones (schedules pick one)
        self.clock = clock or (lambda: datetime.now().astimezone())
        self._lock = threading.Lock()
        self._runs_lock = threading.Lock()
        self._fired: dict[str, Any] = {}  # schedule/calendar de-duplication
        self._state: dict[str, Any] | None = None  # state.json, loaded on first use
        self._state_lock = threading.Lock()
        self._own_writes: dict[tuple[str, str], float] = {}  # (vault, path) written by a workflow
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._active: set[str] = set()
        self._stops: dict[str, threading.Event] = {}  # run id -> stop flag, while the run executes
        self._live: dict[str, str] = {}  # run id -> workflow id, while the run executes
        # Always on loops: "<workflow id>:<node id>" -> {run_id, next_at, errors, ...}; machine-local, in memory.
        self._always: dict[str, dict[str, Any]] = {}
        self._always_lock = threading.RLock()
        # File changed watches: "<workflow id>:<node id>" -> next check time and the last check's outcome (memory);
        # the MD5 baselines are in state.json ("watches"). The lock keeps a check and a workflow's own write apart.
        self._watch_next: dict[str, datetime] = {}
        self._watch_info: dict[str, dict[str, Any]] = {}
        self._watch_alive: set[str] = set()
        self._watch_lock = threading.RLock()
        # Repo changed: watches whose git check is running now (in its own thread; never two at once per node).
        self._repo_checking: set[str] = set()
        self._wake = threading.Event()  # wakes the scheduler early (a run finished, a workflow changed)
        # The monitor's schedule registry (internal-monitor/monitor.json), rebuilt from the workflow files now.
        self.registry = MonitorRegistry(Path(home))
        # Global variables set by SET VARIABLE (internal-workflows/vars.json, machine-local).
        self.variables = varlib.VarStore(self.root, publish)
        self._files_sig: tuple | None = None
        self.refresh_registry(force=True)

    # ------------------------------------------------------------ storage
    def _file(self, wid: str) -> Path:
        if not WF_ID_RE.fullmatch(wid or ""):
            raise WorkflowNotFound("Workflow not found")
        return self.root / f"{wid}.json"

    def _workflow_files(self) -> list[Path]:
        if not self.root.is_dir():
            return []
        # run lists, scheduler state and other files are not workflows
        return [f for f in self.root.glob("*.json") if not f.name.endswith(".runs.json") and WF_ID_RE.fullmatch(f.stem)]

    def _adopt_odd_files(self) -> None:
        """A workflow file whose name is not a valid id (copied in by hand, or from an older build) gets a new
        id and is renamed to it, with its run list, instead of being skipped silently. Only files that look
        like a workflow (a name and a node list) are touched: vars.json, state.json, monitor.json and the
        like are left alone."""
        if not self.root.is_dir():
            return
        for f in self.root.glob("*.json"):
            if f.name.endswith(".runs.json") or f.name.startswith(".") or WF_ID_RE.fullmatch(f.stem):
                continue
            try:
                wf = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if not (isinstance(wf, dict) and isinstance(wf.get("nodes"), list) and isinstance(wf.get("name"), str)):
                continue
            with self._lock:
                if not f.is_file():
                    continue
                wf["id"] = uuid.uuid4().hex[:12]
                wf.setdefault("edges", [])
                wf["updated_at"] = now_iso()
                self._save(wf)
                runs = f.with_name(f"{f.stem}.runs.json")
                if runs.is_file():
                    os.replace(runs, self._runs_file(wf["id"]))
                f.unlink()
            self.publish({"type": "workflows.changed"})

    def _workflows(self) -> list[dict[str, Any]]:
        """Every readable workflow file, as stored, in the user's order."""
        out = []
        for f in self._workflow_files():
            try:
                wf = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(wf, dict) and wf.get("id") == f.stem:
                out.append(wf)
        return sorted(out, key=lambda w: (w.get("sort_order", 0), str(w.get("name", "")).lower()))

    def list(self) -> list[dict[str, Any]]:
        self.refresh_registry()  # schedule counts include workflow files that appeared on disk since the last tick
        out = self._workflows()
        counts = self.registry.counts()
        for wf in out:
            wf["last_run"] = (self.runs(wf["id"])[:1] or [None])[0]
            wf["schedule_count"] = counts.get(wf["id"], 0)  # entries in the monitor's schedule registry
        return out

    # ------------------------------------------------------------ monitor schedule registry
    def _files_signature(self) -> tuple:
        sig = []
        for f in self._workflow_files():
            try:
                st = f.stat()
            except OSError:
                continue
            sig.append((f.name, st.st_mtime_ns, st.st_size))
        return tuple(sorted(sig))

    def refresh_registry(self, force: bool = False) -> None:
        """Rebuild the registry from the workflow files when they changed on disk (startup, files changed
        outside the app, e.g. a sync); cheap when nothing changed (only the files are stat'ed)."""
        self._adopt_odd_files()
        if not force and self._files_signature() == self._files_sig:
            return
        with self._lock:
            sig = self._files_signature()  # taken before the files are read: a change after it is seen next time
            self.registry.rebuild(self._workflows())
            self._files_sig = sig

    def _note_own_write(self, wid: str) -> None:
        """After the app saved or deleted one workflow file (and synced its registry entries), record that
        one file's new state in the known signature, and only that file's: any other change on disk since
        the last rebuild (a file pulled by a sync or copied in) still differs, so the next
        refresh_registry() rebuilds for it. Call with the lock held."""
        if self._files_sig is None:
            return
        name = f"{wid}.json"
        known = [e for e in self._files_sig if e[0] != name]
        try:
            st = self._file(wid).stat()
            known.append((name, st.st_mtime_ns, st.st_size))
        except OSError:
            pass  # deleted
        self._files_sig = tuple(sorted(known))

    def monitor_schedules(self, workflow_id: str | None = None) -> list[dict[str, Any]]:
        """The registry's entries (optionally of one workflow), with the workflow and node names."""
        self.refresh_registry()
        wfs = {w["id"]: w for w in self._workflows()}
        out = []
        for e in self.registry.list(workflow_id):
            wf = wfs.get(e["workflow_id"]) or {}
            node = next((n for n in wf.get("nodes") or [] if n.get("id") == e["node_id"]), None)
            out.append({**e, "workflow": wf.get("name"), "node": node_name(node) if node else None})
        return out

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
                raise WorkflowError("Every step needs a unique ID")
            ids.add(n["id"])
            n.setdefault("data", {})
            if n["type"] == "trigger.schedule":
                self._check_schedule(n)
            elif n["type"] == "trigger.always":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    alwayslib.normalize(n["data"])
                except alwayslib.AlwaysError as e:
                    raise WorkflowError(f"{node_name(n) or 'Always on'}: {e}") from None
            elif n["type"] == "trigger.file":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    filelib.normalize(n["data"])
                except filelib.FileWatchError as e:
                    raise WorkflowError(f"{node_name(n) or 'File changed'}: {e}") from None
            elif n["type"] == "trigger.repo":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    repolib.normalize(n["data"])
                except repolib.RepoWatchError as e:
                    raise WorkflowError(f"{node_name(n) or 'Repo changed'}: {e}") from None
            elif n["type"] == "trigger.calendar":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    calevlib.normalize(n["data"])
                except calevlib.CalendarTriggerError as e:
                    raise WorkflowError(f"{node_name(n) or 'Calendar event'}: {e}") from None
            elif n["type"] == "do.beep":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    beeplib.normalize(n["data"])
                except beeplib.BeepError as e:
                    raise WorkflowError(f"{node_name(n) or 'Beep a sound'}: {e}") from None
            elif n["type"] == "do.open_file":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    openlib.normalize(n["data"])
                except openlib.OpenFileError as e:
                    raise WorkflowError(f"{node_name(n) or 'Open a file'}: {e}") from None
            elif n["type"] == "op.if":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    condlib.normalize(n["data"])
                except condlib.ConditionError as e:
                    raise WorkflowError(f"{node_name(n) or 'IF'}: {e}") from None
            elif n["type"] == "op.case":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    caselib.normalize(n["data"])
                except condlib.ConditionError as e:
                    raise WorkflowError(f"{node_name(n) or 'CASE'}: {e}") from None
            elif n["type"] == "op.set_var":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    varlib.normalize(n["data"])
                except varlib.VarError as e:
                    raise WorkflowError(f"{node_name(n) or 'SET VARIABLE'}: {e}") from None
            elif n["type"] == "op.aggregate":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    agglib.normalize(n["data"])
                except agglib.AggregateError as e:
                    raise WorkflowError(f"{node_name(n) or 'AGGREGATE TEXT'}: {e}") from None
            elif n["type"] == "agent":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    asklib.check(n["data"])
                except asklib.AskEchoError as e:
                    raise WorkflowError(f"{node_name(n) or 'Ask an echo'}: {e}") from None
            elif n["type"] == "vault.write":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    doclib.normalize(n["data"])
                except doclib.WriteDocError as e:
                    raise WorkflowError(f"{node_name(n) or 'Write a doc'}: {e}") from None
            elif n["type"] == "doc.update":
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    updlib.normalize(n["data"])
                except updlib.UpdateDocError as e:
                    raise WorkflowError(f"{node_name(n) or 'Update a doc'}: {e}") from None
            elif n["type"] in ("terminal.run", "repo.command"):
                if not isinstance(n.get("data"), dict):
                    n["data"] = {}
                try:
                    termlib.check(n["type"], n["data"])
                except termlib.RunTerminalError as e:
                    raise WorkflowError(f"{node_name(n) or 'Run in terminal'}: {e}") from None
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

    @staticmethod
    def _check_schedule(n: dict[str, Any]) -> None:
        """A CRON expression typed by the user must be readable (legacy data is converted when read)."""
        d = n.get("data")
        if not isinstance(d, dict):
            n["data"] = d = {}
        raw = d.get("cron")
        start = d.get("start")
        if start is None or (isinstance(start, str) and not start.strip()):
            d.pop("start", None)
        elif not isinstance(start, str) or cronlib.start_of(d) is None:
            raise WorkflowError(f"{node_name(n) or 'On schedule'}: the start date must be a day like 2026-01-31")
        else:
            d["start"] = cronlib.start_of(d).isoformat()  # type: ignore[union-attr]
        if "widget" in d and not isinstance(d["widget"], dict):
            d.pop("widget")  # only the editor reads it
        if "cron_manual" in d:
            d["cron_manual"] = bool(d["cron_manual"])
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            d.pop("cron", None)
            return
        if not isinstance(raw, str):
            raise WorkflowError("The CRON expression must be text")
        try:
            cronlib.validate(raw)
        except cronlib.CronError as e:
            raise WorkflowError(f"{node_name(n) or 'On schedule'}: {e}") from None
        d["cron"] = " ".join(raw.split())

    def create(self, data: dict[str, Any]) -> dict[str, Any]:
        wf = {"name": data.get("name"), "enabled": bool(data.get("enabled")), "nodes": data.get("nodes") or [
            {"id": "t1", "type": "trigger.manual", "x": 80, "y": 160, "data": {}},
        ], "edges": data.get("edges") or []}
        self._check(wf)
        with self._lock:
            wf["id"] = uuid.uuid4().hex[:12]
            wf["created_at"] = wf["updated_at"] = now_iso()
            wf["sort_order"] = len(self._workflows())
            self._save(wf)
            self.registry.sync(wf)
            self._note_own_write(wf["id"])
        if wf["enabled"]:
            self._wake.set()  # an Always on loop or schedule starts at the next tick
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
            self.registry.sync(wf)
            self._note_own_write(wf["id"])
        self._wake.set()  # an Always on loop starts or stops at the next tick, not 20 s later
        self.publish({"type": "workflows.changed"})
        return wf

    def delete(self, wid: str) -> None:
        f = self._file(wid)
        if not f.is_file():
            raise WorkflowNotFound("Workflow not found")
        with self._lock:
            f.unlink()
            self.registry.remove(wid)
            self._note_own_write(wid)
        self._runs_file(wid).unlink(missing_ok=True)
        self._forget_schedules(wid)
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
            # Written to a temporary file and swapped in, so a reader never sees a half-written list.
            path = self._runs_file(run["workflow_id"])
            tmp = path.with_name(f".{path.name}.tmp")
            tmp.write_text(json.dumps(runs[:MAX_RUNS], ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, path)
        self.publish({"type": "workflow.run", "workflow_id": run["workflow_id"], "run": run})

    def start(self, wid: str, trigger_id: str | None = None, payload: str = "", label: str = MANUAL_LABEL,
              wait: bool = False, origin: str | None = None, warnings: list[str] | None = None,
              trigger_data: dict[str, Any] | None = None) -> dict[str, Any]:
        """Start a run from ``trigger_id`` (default: the first manual trigger, else every trigger).
        ``origin`` is "manual" (the user asked for it) or "automatic" (scheduler, app events); when it's not given,
        a run labelled "Run now" is manual and anything else automatic. ``trigger_data`` = named parts of the
        payload (``{{trigger.<name>}}``); a File changed node started by hand reads its file now."""
        wf = self.get(wid)
        triggers = [n for n in wf["nodes"] if is_when(n["type"])]
        if trigger_id:
            starts = [n for n in triggers if n["id"] == trigger_id]
        else:
            starts = [n for n in triggers if n["type"] == "trigger.manual"] or triggers
        if not starts:
            raise WorkflowError("Add a trigger to start this workflow")
        if trigger_data is None and not payload and len(starts) == 1 and starts[0]["type"] == "trigger.file":
            got = self._file_payload(starts[0].get("data") or {})
            if got is not None:
                payload, trigger_data = got
        if trigger_data is None and not payload and len(starts) == 1 and starts[0]["type"] == "trigger.repo":
            got = self._repo_manual_payload(wid, starts[0])
            if got is not None:
                payload, trigger_data = got
        if trigger_data is None and not payload and len(starts) == 1 and starts[0]["type"] == "trigger.calendar":
            got = self._calendar_manual_payload(starts[0].get("data") or {})
            if got is not None:
                payload, trigger_data = got
        if origin not in (MANUAL, AUTOMATIC):
            origin = MANUAL if label == MANUAL_LABEL else AUTOMATIC
        if origin == AUTOMATIC and self.is_paused():
            raise WorkflowsPaused("Background workflows are paused")
        run = {"id": uuid.uuid4().hex[:10], "workflow_id": wid, "trigger": label, "origin": origin,
               "trigger_node": starts[0]["id"], "started_at": now_iso(), "finished_at": None, "status": "running",
               "steps": []}
        if warnings:
            run["warnings"] = list(warnings)
        if trigger_data:
            run["trigger_data"] = {k: v for k, v in trigger_data.items() if k != "content"}  # the content is the payload
        flag = threading.Event()
        with self._runs_lock:
            self._stops[run["id"]] = flag
            self._live[run["id"]] = wid
        self._store_run(run)
        t = threading.Thread(target=self._execute, args=(wf, starts, payload, run, trigger_data), daemon=True,
                             name=f"workflow-{wid}")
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
        return base, f"Clock “{clock_id}” doesn't exist anymore; the OS clock was used instead."

    def clock_usage(self, clock_id: str) -> list[str]:
        """Names of the workflows with an On Schedule trigger that uses this clock."""
        return [w["name"] for w in self.list()
                if any((n["type"] == "trigger.schedule"
                        or (n["type"] == "trigger.always" and alwayslib.window_of(n.get("data") or {}) is not None))
                       and cronlib.clock_of(n.get("data") or {}) == clock_id
                       for n in w["nodes"])]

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

    def _execute(self, wf: dict[str, Any], starts: list[dict], payload: str, run: dict[str, Any],
                 trigger_data: dict[str, Any] | None = None) -> None:
        try:
            self._execute_graph(wf, starts, payload, run, trigger_data)
        except Exception as e:  # noqa: BLE001 - a run never stays "running" because the engine failed
            run.update(status="error", finished_at=now_iso(), error=str(e) or e.__class__.__name__)
            try:
                self._store_run(run)
            except Exception:  # noqa: BLE001
                pass
        finally:
            with self._runs_lock:
                self._stops.pop(run["id"], None)
            try:
                self._always_done(run)  # before the run stops counting as live: wait_idle() sees the next run planned
            finally:
                with self._runs_lock:
                    self._live.pop(run["id"], None)

    def running(self, wid: str) -> bool:
        """True while a run of the workflow executes in this process."""
        with self._runs_lock:
            return wid in self._live.values()

    def wait_idle(self, timeout: float = 10.0) -> bool:
        """Wait until no run executes (tests, shutdown); False on timeout."""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            with self._runs_lock:
                idle = not self._live
            with self._watch_lock:
                idle = idle and not self._repo_checking
            if idle:
                return True
            time.sleep(0.01)
        return False

    def _execute_graph(self, wf: dict[str, Any], starts: list[dict], payload: str, run: dict[str, Any],
                       trigger_data: dict[str, Any] | None = None) -> None:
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
        ctx = RunContext(payload, self._clock_value, trigger_data)
        ctx.global_vars = self.variables.values
        ctx.run_id, ctx.stop = run["id"], flag
        queue: deque[tuple[str, str, str]] = deque()  # (node, input, the node the input came from)
        # join node -> (source, input) that arrived, waiting for the other branches
        joins: dict[str, list[tuple[str, str]]] = {}
        for s in starts:
            run["steps"].append(self._step(s, "", payload, "done"))
            ctx.record(s, payload)
            for t in out_edges.get((s["id"], DEFAULT_EXIT), []):
                queue.append((t, payload, s["id"]))
        self._store_run(run)

        def ready_join() -> str | None:
            """A waiting join node that nothing still queued or waiting can reach any more."""
            for j in joins:
                if any(j == q or j in reach(q) for q, _, _ in queue):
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
                arrived = joins.pop(j)
                sources, inputs = [a[0] for a in arrived], [a[1] for a in arrived]
                node_id, data = j, "\n\n".join(inputs)
            elif queue:
                node_id, data, src = queue.popleft()
                sources, inputs = [src], [data]
                if is_join((nodes.get(node_id) or {}).get("type")):
                    joins.setdefault(node_id, []).append((src, data))
                    continue
            else:
                break
            node = nodes.get(node_id)
            if not node:
                continue
            steps += 1
            ctx.inputs, ctx.input_sources = inputs, sources
            step = self._step(node, data, "", "running")
            run["steps"].append(step)
            self._store_run(run)
            try:
                result = self._run_node(wf, node, data, payload, ctx)
                if not isinstance(result, tuple):
                    result = (result, DEFAULT_EXIT)
                output, exit_ = result[0], result[1]
                extra: dict[str, str] = result[2] if len(result) > 2 else {}
                step.update(status="done", output=output, finished_at=now_iso(), **extra)
                if exit_ != DEFAULT_EXIT or len(exits(node["type"])) > 1:
                    step["exit"] = exit_
                ctx.record(node, output, exit_, extra)
                for t in out_edges.get((node_id, exit_), []):
                    queue.append((t, output, node_id))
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

    def monitor(self, day: str | None = None, start: str | None = None, end: str | None = None) -> dict[str, Any]:
        """The monitor for one local day (``day``, the day view) or a range of days (``start`` .. ``end``, both
        ``YYYY-MM-DD`` and included, at most ``MONITOR_MAX_DAYS``: the week and month views).

        Returns ``{start, end, today, runs, planned, listening, always}`` (plus ``day`` and ``ongoing``, the
        older names, for the day view). ``runs`` are the runs that happened (or are running) in the range;
        ``planned`` the coming scheduled runs, each computed on its schedule's clock and given on the computer's
        timezone. Vault and repo triggers can't be predicted: they're listed as ``listening``; Always on loops
        run all the time, so they're in ``always``, not ``planned``.

        The day view folds a node's runs at a fixed spacing (3 or more) into one entry with ``repeat``; ranges
        fold a node's runs of a day only when there are more than ``DENSE_PER_DAY`` of them."""
        legacy = day is not None and start is None and end is None
        if legacy:
            start = end = day
        if not start:
            raise WorkflowError("Give a day, or a start (and an end) day, as YYYY-MM-DD")
        end = end or start
        try:
            first_day = datetime.strptime(start, "%Y-%m-%d").date()
            last_day = datetime.strptime(end, "%Y-%m-%d").date()
        except ValueError as e:
            raise WorkflowError("Days must be YYYY-MM-DD") from e
        if last_day < first_day:
            raise WorkflowError("The end day must be the start day or later")
        if (last_day - first_day).days + 1 > MONITOR_MAX_DAYS:
            raise WorkflowError(f"Ask for at most {MONITOR_MAX_DAYS} days at a time")
        now = self.clock()
        z = self._os_zone(now)
        d0 = datetime.combine(first_day, datetime.min.time(), tzinfo=z)
        d1 = datetime.combine(last_day + timedelta(days=1), datetime.min.time(), tzinfo=z)
        wfs = self.list()
        runs = self._range_runs(first_day, last_day, wfs, z)
        planned: list[dict[str, Any]] = []
        listening: list[dict[str, Any]] = []
        ongoing: list[dict[str, Any]] = []
        if d1 > now:
            listening, ongoing = self._monitor_waiting(wfs)
            items = self.planned(max(d0, now), d1, workflows=wfs, limit=PLANNED_LIMIT if legacy else None)
            for p in items:
                p["day"] = datetime.fromisoformat(p["at"]).astimezone(z).date().isoformat()
            planned = self._compress(items) if legacy else self._collapse_dense(items)
        planned.sort(key=lambda p: p["at"])
        out = {"start": first_day.isoformat(), "end": last_day.isoformat(), "today": now.astimezone(z).strftime("%Y-%m-%d"),
               "runs": sorted(runs.values(), key=lambda r: r["started_at"], reverse=True),
               "planned": planned, "listening": listening, "always": ongoing}
        if legacy:
            out["today"] = now.strftime("%Y-%m-%d")
            out["day"] = day
            out["ongoing"] = ongoing
        return out

    def history(self, start: str, end: str | None = None, workflow_id: str | None = None, origin: str | None = None,
                status: str | None = None, offset: int = 0, limit: int = HISTORY_PAGE) -> dict[str, Any]:
        """The execution log: every run that started on the local days ``start`` .. ``end`` (``YYYY-MM-DD``, both
        included, at most ``HISTORY_MAX_DAYS``), newest first, optionally of one workflow, one origin ("manual" /
        "automatic") and one status, ``limit`` runs from ``offset``.

        Returns ``{start, end, total, offset, limit, runs, counts}``. ``total`` is the number of runs that match
        every filter; ``counts`` gives ``all``, ``manual`` and ``automatic`` for the workflow and status filters
        (so the origin switch can show how many runs each choice has). Lines written before origins existed
        are given an inferred origin."""
        try:
            first_day = datetime.strptime(start, "%Y-%m-%d").date()
            last_day = datetime.strptime(end or start, "%Y-%m-%d").date()
        except (TypeError, ValueError) as e:
            raise WorkflowError("Days must be YYYY-MM-DD") from e
        if last_day < first_day:
            raise WorkflowError("The end day must be the start day or later")
        if (last_day - first_day).days + 1 > HISTORY_MAX_DAYS:
            raise WorkflowError(f"Ask for at most {HISTORY_MAX_DAYS} days at a time")
        origin = origin or None
        status = status or None
        workflow_id = workflow_id or None
        if origin not in (None, MANUAL, AUTOMATIC):
            raise WorkflowError('The origin must be "manual" or "automatic"')
        if status not in (None, *RUN_STATUSES):
            raise WorkflowError(f"The status must be one of: {', '.join(RUN_STATUSES)}")
        try:
            offset, limit = int(offset), int(limit)
        except (TypeError, ValueError) as e:
            raise WorkflowError("offset and limit must be numbers") from e
        if offset < 0:
            raise WorkflowError("offset can't be negative")
        if not 1 <= limit <= HISTORY_MAX_PAGE:
            raise WorkflowError(f"limit must be between 1 and {HISTORY_MAX_PAGE}")
        z = self._os_zone(self.clock())
        runs = list(self._range_runs(first_day, last_day, self.list(), z).values())
        runs = [r for r in runs if (workflow_id is None or r.get("workflow_id") == workflow_id)
                and (status is None or r.get("status") == status)]
        counts = {"all": len(runs), MANUAL: sum(r["origin"] == MANUAL for r in runs),
                  AUTOMATIC: sum(r["origin"] == AUTOMATIC for r in runs)}
        if origin:
            runs = [r for r in runs if r["origin"] == origin]

        def started(r: dict[str, Any]) -> float:
            try:
                return datetime.fromisoformat(r["started_at"]).timestamp()
            except (KeyError, TypeError, ValueError):
                return 0.0
        runs.sort(key=lambda r: (started(r), str(r.get("id"))), reverse=True)
        return {"start": first_day.isoformat(), "end": last_day.isoformat(), "total": len(runs), "offset": offset,
                "limit": limit, "runs": runs[offset:offset + limit], "counts": counts}

    def _range_runs(self, first_day: Any, last_day: Any, wfs: list[dict[str, Any]], z: Any) -> dict[str, dict[str, Any]]:
        """The runs that started on the local days ``first_day`` .. ``last_day`` (both included), by id: the
        history lines, plus runs still going (or from before the history existed) from the per-workflow run
        lists. Each carries its origin (inferred for older lines), trigger node name and duration."""
        d0 = datetime.combine(first_day, datetime.min.time(), tzinfo=z)
        d1 = datetime.combine(last_day + timedelta(days=1), datetime.min.time(), tzinfo=z)
        by_id = {w["id"]: w for w in wfs}
        runs: dict[str, dict[str, Any]] = {}
        for i in range((last_day - first_day).days + 1):
            try:
                lines = self._history_file((first_day + timedelta(days=i)).isoformat()).read_text(encoding="utf-8").splitlines()
            except OSError:
                continue
            for ln in lines:
                try:
                    r = json.loads(ln)
                    if not isinstance(r, dict) or not isinstance(r.get("id"), str) or not isinstance(r.get("started_at"), str):
                        continue  # not a run line (a damaged or hand-edited file)
                    r["origin"] = origin_of(r)  # lines written before origins existed
                    r.setdefault("trigger_node", None)
                    runs[r["id"]] = r
                except (ValueError, KeyError, TypeError):
                    continue
        # Runs still going (or from before the history existed) come from the per-workflow run lists.
        for w in wfs:
            for r in self.runs(w["id"]):
                try:
                    started = self._local(r["started_at"])
                except (KeyError, ValueError, TypeError):
                    continue
                if d0 <= started < d1 and (r["id"] not in runs or r["status"] == "running"):
                    runs[r["id"]] = self._summary(w["name"], r)
        for r in runs.values():
            w = by_id.get(r.get("workflow_id"))
            r["workflow"] = w["name"] if w else r.get("workflow")
            node = next((n for n in (w or {}).get("nodes") or [] if n.get("id") == r.get("trigger_node")), None)
            r["trigger_node_name"] = (node_name(node) or None) if node else None
            r["duration_seconds"] = self._duration(r)
        return runs

    @staticmethod
    def _duration(run: dict[str, Any]) -> float | None:
        """Seconds from start to finish; None while the run is going (or when a time can't be read)."""
        try:
            a = datetime.fromisoformat(run["started_at"])
            b = datetime.fromisoformat(run["finished_at"]) if run.get("finished_at") else None
        except (KeyError, TypeError, ValueError):
            return None
        if b is None:
            return None
        return round(max(0.0, (b - a).total_seconds()), 3)

    def _monitor_waiting(self, wfs: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """``(listening, always)`` for the monitor: WHEN nodes that wait for a change, and Always on loops."""
        listening: list[dict[str, Any]] = []
        ongoing: list[dict[str, Any]] = []
        for w in wfs:
            if not w.get("enabled"):
                continue
            if any(n.get("type") == "trigger.always" for n in w["nodes"]):
                try:
                    for st in self.always_status(w["id"]):
                        node = next((n for n in w["nodes"] if n["id"] == st["node_id"]), {})
                        ongoing.append({"workflow_id": w["id"], "workflow": w["name"], "node": node_name(node) or None,
                                        **st})
                except WorkflowError:
                    pass
            watches: list[dict[str, Any]] = []
            if any(n.get("type") == "trigger.file" for n in w["nodes"]):
                try:
                    watches = self.watch_status(w["id"])
                except WorkflowError:
                    pass
            repo_watches: list[dict[str, Any]] = []
            if any(n.get("type") == "trigger.repo" for n in w["nodes"]):
                try:
                    repo_watches = self.repo_watch_status(w["id"])
                except WorkflowError:
                    pass
            for n in w["nodes"]:
                nd = n.get("data") or {}
                base = {"workflow_id": w["id"], "workflow": w["name"], "node_id": n["id"]}
                if n["type"] == "trigger.vault":
                    listening.append({**base, "label": "When a note changes"})
                    continue
                if n["type"] == "trigger.repo":
                    st = next((x for x in repo_watches if x["node_id"] == n["id"]), None)
                    item = {**base, "kind": "repo", "node": node_name(n) or None,
                            "label": repolib.describe(nd, st and st.get("repo")), "watch_seconds": repolib.watch_of(nd)}
                elif n["type"] == "trigger.file":
                    st = next((x for x in watches if x["node_id"] == n["id"]), None)
                    item = {**base, "kind": "file", "node": node_name(n) or None, "label": filelib.describe(nd, st and st["vault"]),
                            "watch_seconds": filelib.watch_of(nd)}
                else:
                    continue
                if st:
                    item["state"] = st["state"]
                    for k in ("warning", "last_checked_at", "next_check_at", "changed_at"):
                        if st.get(k):
                            item[k] = st[k]
                listening.append(item)
        return listening, ongoing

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
                  ctx: RunContext | None = None) -> str | tuple[str, str] | tuple[str, str, dict[str, str]]:
        """Runs one step: returns its output (leaves from the "out" exit), ``(output, exit)`` or
        ``(output, exit, extra)``: ``extra`` values are stored on the step and readable as ``{{node.<id>.<name>}}``.
        ``ctx`` is the run so far: earlier node outputs, variables and, for a join node, every input."""
        d = node.get("data") or {}
        vars = self._vars(wf, data, payload)
        if ctx is None:
            ctx = RunContext(payload, self._clock_value)
            ctx.global_vars = self.variables.values
        kind = node["type"]
        if kind == "filter":
            needle = (d.get("contains") or "").strip()
            hit = needle.lower() in data.lower() if needle else bool(data.strip())
            if hit == bool(d.get("negate")):
                raise Stop(f"Stopped: the input {'contains' if d.get('negate') else 'does not contain'} “{needle}”" if needle else "Stopped: empty input")
            return data
        if kind == "op.if":
            try:
                ok, _details = condlib.evaluate(d, lambda t: render(t, vars, ctx, missing=[]))
            except condlib.ConditionError as e:
                raise WorkflowError(f"{node_name(node) or 'IF'}: {e}") from None
            return data, ("true" if ok else "false")
        if kind == "op.case":
            try:
                matched, _details = caselib.evaluate(d, lambda t: render(t, vars, ctx, missing=[]))
            except condlib.ConditionError as e:
                raise WorkflowError(f"{node_name(node) or 'CASE'}: {e}") from None
            return data, ("true" if matched else "false"), {"case": caselib.label_of(matched)}
        if kind == "op.aggregate":
            return self._aggregate(wf, node, vars, ctx)
        if kind == "op.set_var":
            return self._set_var(wf, node, vars, ctx)
        if kind == "agent":
            return self._ask_step(wf, node, data, vars, ctx)
        if kind == "vault.write":
            return self._write_step(wf, node, vars, ctx)
        if kind == "doc.update":
            return self._update_step(wf, node, vars, ctx)
        if kind == "terminal.run" or (kind == "repo.command" and not termlib.is_legacy(kind, d)):
            return self._terminal_step(wf, node, vars, ctx)
        if kind == "repo.command":
            if not self.repos or not d.get("repo_id") or not (d.get("command") or "").strip():
                raise WorkflowError("Pick the repo and the command to run")
            env = self._step_env(ctx)
            more = {"env": env} if env else {}
            timeout = termlib.DEFAULT_TIMEOUT_MIN * termlib.SECONDS_PER_MINUTE
            # A command that never ends (a pager, a prompt) is interrupted at the timeout or when the run stops.
            res = self.repos.run_in_repo(d["repo_id"], render(d["command"], vars, ctx), timeout=timeout,
                                         stop=ctx.stop, **more)
            if res.get("interrupted") == "stopped":
                raise Stop("Stopped: the command was interrupted")
            if res.get("interrupted") == "timeout":
                raise WorkflowError(f"The command did not finish within {asklib.duration(timeout)} "
                                    "(the timeout) and was interrupted")
            if res.get("code"):
                raise WorkflowError(res.get("error") or f"The command stopped with exit code {res['code']}")
            return termlib.cap(termlib.clean_output(res.get("output") or "", res.get("job_id"))), DEFAULT_EXIT, {"code": "0"}
        if kind == "do.beep":
            # Publish and finish at once: the app plays the sound, the step never waits for it.
            message = render(d.get("message") or "", vars, ctx) if d.get("message") else ""
            try:
                ev = beeplib.event(d, message, workflow=wf, node_id=node["id"], run_id=ctx.run_id)
            except beeplib.BeepError as e:
                raise WorkflowError(str(e)) from None
            self.publish(ev)
            return beeplib.output(ev)
        if kind == "do.open_file":
            # Check the file (or link) now, publish, finish at once: the app (or the desktop main process) opens it.
            values = {k: render(d[k], vars, ctx) for k in ("path", "file_path", "url") if isinstance(d.get(k), str)}
            try:
                ev = openlib.event(openlib.resolve(d, values, self.vaults), workflow=wf, node_id=node["id"],
                                   run_id=ctx.run_id)
            except openlib.OpenFileError as e:
                raise WorkflowError(str(e)) from None
            self.publish(ev)
            return openlib.output(ev)
        raise WorkflowError(f"{kind} can't run as a step")

    def _terminal_folder(self, d: dict[str, Any], label: str, vars: dict[str, str], ctx: RunContext) -> str:
        """Where a Run in terminal step runs: its vault, repo or folder path; the home folder when none is set."""
        f = d["folder"]
        if not f:
            return str(Path.home())
        try:
            if f["kind"] == "vault":
                if not self.vaults:
                    raise WorkflowError(f"{label}: Vaults aren't available here")
                return str(self.vaults.root(f["id"]))
            if f["kind"] == "repo":
                if not self.repos:
                    raise WorkflowError(f"{label}: Repos aren't available here")
                p = Path(self.repos.path(f["id"]))
                if not p.is_dir():
                    raise WorkflowError(f"{label}: The repo's folder is missing: {p}")
                return str(p)
            return str(termlib.resolve_path(render(f["path"], vars, ctx)))
        except WorkflowError:
            raise
        except termlib.RunTerminalError as e:
            raise WorkflowError(f"{label}: {e}") from None
        except Exception as e:  # noqa: BLE001 - a vault / repo that was removed
            what = "vault" if f["kind"] == "vault" else "repo"
            if getattr(e, "status", None) == 404 or "not found" in str(e).lower():
                raise WorkflowError(f"{label}: The {what} picked as the folder doesn't exist anymore") from None
            raise WorkflowError(f"{label}: {e}") from None

    def _term_lock(self, key: str) -> threading.Lock:
        with self._lock:
            return self._term_locks.setdefault(key, threading.Lock())

    def _terminal_step(self, wf: dict, node: dict, vars: dict[str, str],
                       ctx: RunContext) -> tuple[str, str, dict[str, str]]:
        """Run in terminal (runterm.py): types the command into a visible terminal (the workflow's, a new one or
        the repo's) in the step's folder, with the run's variables exported first, and waits for its exit code
        (at most the node's timeout, its turn in a busy terminal included). The output is what the command
        printed; a non-zero exit code fails the step unless the node allows it."""
        label = node_name(node) or "Run in terminal"
        try:
            d = termlib.normalize(dict(node.get("data") or {}))
        except termlib.RunTerminalError as e:
            raise WorkflowError(f"{label}: {e}") from None
        command = render(d["command"], vars, ctx).strip()
        if not command:
            raise WorkflowError(f"{label}: Type the command to run")
        folder = self._terminal_folder(d, label, vars, ctx)
        mode = d["terminal"]
        try:
            if mode == "repo":
                if not self.repos:
                    raise WorkflowError(f"{label}: Repos aren't available here")
                repo_id = d["folder"]["id"]
                key = f"repo:{repo_id}"
                term = self.repos.terminal_for(repo_id, folder, self.repos.name(repo_id))
            else:
                if not self.terminals:
                    raise WorkflowError(f"{label}: Terminals aren't available here")
                key = termlib.terminal_key(wf["id"], mode, ctx.run_id or uuid.uuid4().hex[:8], node["id"])
                term = self.terminals.create(cwd=folder, title=termlib.terminal_title(wf["name"], mode, label), key=key)
        except WorkflowError:
            raise
        except Exception as e:  # noqa: BLE001 - a terminal that can't start
            raise WorkflowError(f"{label}: The terminal could not start: {e}") from None
        timeout = d["timeout_min"] * termlib.SECONDS_PER_MINUTE
        deadline = time.monotonic() + timeout
        stop = ctx.stop
        lock = self._term_lock(key)
        while not lock.acquire(timeout=min(0.25, max(0.0, deadline - time.monotonic()))):
            if stop is not None and stop.is_set():
                raise Stop("Stopped while waiting for the terminal")
            if time.monotonic() >= deadline:
                raise WorkflowError(f"{label}: The terminal was busy with another step for "
                                    f"{asklib.duration(timeout)} (the timeout): the command never ran")
        try:
            env = self._step_env(ctx)
            try:
                job = term.run(command, cwd=folder, env=env or None)
            except Exception as e:  # noqa: BLE001 - a closed terminal, a shell that can't run commands
                raise WorkflowError(f"{label}: {e}") from None
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    termlib.interrupt(term, job)
                    end = asklib.tail(termlib.partial(term, job))
                    raise WorkflowError(f"{label}: The command did not finish within {asklib.duration(timeout)} "
                                        "(the timeout) and was interrupted"
                                        + (f". Last lines of its output:\n{end}" if end else ""))
                try:
                    res = job.future.result(timeout=min(0.25, left))
                    break
                except FutureTimeout:
                    if stop is not None and stop.is_set():
                        termlib.interrupt(term, job)
                        raise Stop("Stopped: the command was interrupted") from None
        finally:
            lock.release()
        if mode == "repo" and self.repos:
            try:
                self.repos.publish({"type": "repo.changed", "repo_id": d["folder"]["id"]})
            except Exception:  # noqa: BLE001 - only a refresh hint
                pass
        code = res.get("code")
        code = code if isinstance(code, int) else 1
        output = termlib.cap(termlib.clean_output(res.get("output") or "", getattr(job, "id", None)))
        if code != 0 and d["fail_on_nonzero"]:
            end = asklib.tail(output)
            msg = f"{label}: The command stopped with exit code {code}"
            raise WorkflowError(f"{msg}. Last lines of its output:\n{end}" if end else f"{msg} (it printed nothing)")
        extra = {"code": str(code), "folder": folder, "terminal_id": str(getattr(term, "id", "") or ""),
                 "command": command[:2000]}
        return output, DEFAULT_EXIT, {k: v for k, v in extra.items() if v}

    def _echo_info(self, echo_id: str, label: str) -> dict[str, Any] | None:
        """The echo a step asks (name, kind), or None when the echo service can't tell (test doubles)."""
        get = getattr(self.echoes, "get", None)
        if get is None:
            return None
        try:
            return get(echo_id)
        except Exception as e:  # noqa: BLE001 - EchoNotFound (404) and unreadable echo folders
            if getattr(e, "status", None) == 404:
                raise WorkflowError(f"{label}: The echo picked for this step doesn't exist anymore") from None
            raise WorkflowError(f"{label}: {e}") from None

    def _ask_step(self, wf: dict, node: dict, data: str, vars: dict[str, str],
                  ctx: RunContext) -> tuple[str, str, dict[str, str]]:
        """Ask an echo (askecho.py): renders the prompt, gives the echo the run's variables and the workflow
        context, waits (at most the node's timeout, a busy terminal echo's queue included) and passes its answer
        on. A non-zero exit code fails the step with the end of the echo's output."""
        label = node_name(node) or "Ask an echo"
        try:
            d = asklib.normalize(dict(node.get("data") or {}))
        except asklib.AskEchoError as e:
            raise WorkflowError(f"{label}: {e}") from None
        if not self.echoes or not d["echo_id"]:
            raise WorkflowError(f"{label}: Pick the echo for this step")
        info = self._echo_info(d["echo_id"], label)
        name = (info or {}).get("name") or "The echo"
        template = d["prompt"]
        prompt = render(template, vars, ctx)
        if "{{input}}" not in template.replace(" ", "") and data.strip():
            prompt += f"\n\n---\nInput from the previous step:\n\n{data}"
        if not prompt.strip():
            raise WorkflowError(f"{label}: The prompt is empty (and so is the input)")
        folder = self._folder(d["folder"])
        extra = asklib.context_text(wf["name"], label, folder=folder)
        env = self._step_env(ctx)
        more: dict[str, Any] = {"env": env} if env else {}  # only when needed: echo services without them still work
        if d["output"] == "last":
            more["last"] = True
        timeout = d["timeout_min"] * asklib.SECONDS_PER_MINUTE
        try:
            res = self.echoes.run(d["echo_id"], prompt, cwd=folder, extra=extra, wait=True, timeout=timeout, **more)
        except Exception as e:  # noqa: BLE001 - echo errors (timeouts, API refusals, missing CLI) end the step
            raise WorkflowError(f"{label}: {e}") from None
        output = res.get("output") or ""
        if res.get("code") not in (None, 0):
            raise WorkflowError(asklib.exit_error(label, name, res["code"], output))
        kind = res.get("kind") or (info or {}).get("kind") or ""
        out: dict[str, str] = {"echo_id": d["echo_id"], "echo": name if info else "", "echo_kind": kind}
        if res.get("terminal_id"):
            out["terminal_id"] = str(res["terminal_id"])
        return output, DEFAULT_EXIT, {k: v for k, v in out.items() if v}

    def _write_step(self, wf: dict, node: dict, vars: dict[str, str],
                    ctx: RunContext) -> str | tuple[str, str, dict[str, str]]:
        """Write a doc (writedoc.py): renders folder, name and content and writes the note. Nodes from before
        wave 4 (path + mode) run exactly as they always did."""
        d = node.get("data") or {}
        label = node_name(node) or "Write a doc"
        if not self.vaults or not d.get("vault_id"):
            raise WorkflowError("Pick the vault to write to")
        vid = d["vault_id"]
        if doclib.is_legacy(d):
            path = render(d.get("path") or doclib.LEGACY_PATH, vars, ctx).strip().lstrip("/")
            if not path.endswith(".md") and "." not in Path(path).name:
                path += ".md"
            text = render(d.get("content") or "{{input}}", vars, ctx)
            mode = d.get("mode") or "append"
            if mode == "append":
                try:
                    old = self.vaults.read_file(vid, path).get("content") or ""
                except Exception:  # noqa: BLE001 - new file
                    old = ""
                text = (old.rstrip("\n") + "\n\n" + text) if old.strip() else text
            self._write_doc(wf, vid, path, text)
            return text if mode != "append" else render(d.get("content") or "{{input}}", vars, ctx)
        try:
            t = doclib.target(doclib.normalize(dict(d)), lambda s: render(s, vars, ctx))
        except doclib.WriteDocError as e:
            raise WorkflowError(f"{label}: {e}") from None
        root = self.vaults.root(vid)
        path, text, mode = t["path"], t["content"], t["if_exists"]
        exists = lambda rel: (root / rel).exists()  # noqa: E731
        action = "created"
        if exists(path):
            if (root / path).is_dir():
                raise WorkflowError(f"{label}: “{path}” is a folder")
            if mode == "fail":
                raise WorkflowError(f"{label}: “{path}” already exists (the step is set to stop when the note exists)")
            if mode == "new_copy":
                try:
                    path = doclib.free_copy(path, exists)
                except doclib.WriteDocError as e:
                    raise WorkflowError(f"{label}: {e}") from None
                action = "copy"
            elif mode == "overwrite":
                action = "replaced"
            else:  # append: the older behaviour
                try:
                    old = self.vaults.read_file(vid, path).get("content") or ""
                except Exception:  # noqa: BLE001 - unreadable as text: replaced like before
                    old = ""
                text = (old.rstrip("\n") + "\n\n" + text) if old.strip() else text
                action = "appended"
        try:
            self._write_doc(wf, vid, path, text, create_only=action in ("created", "copy"))
        except Exception as e:  # noqa: BLE001 - vault errors (bad name, created meanwhile) read as the step's error
            raise WorkflowError(f"{label}: {e}") from None
        output = t["content"] if mode == doclib.APPEND else path
        return output, DEFAULT_EXIT, {"path": path, "vault_id": vid, "written": action}

    def _update_step(self, wf: dict, node: dict, vars: dict[str, str],
                     ctx: RunContext) -> tuple[str, str, dict[str, str]]:
        """Update a doc (updatedoc.py): renders the path, heading and content and rewrites the note in place (or
        creates it when it is missing and the node allows it). The output is the path updated."""
        label = node_name(node) or "Update a doc"
        if not self.vaults or not (node.get("data") or {}).get("vault_id"):
            raise WorkflowError("Pick the vault of the note")
        try:
            d = updlib.normalize(dict(node.get("data") or {}))
            t = updlib.target(d, lambda s: render(s, vars, ctx))
        except updlib.UpdateDocError as e:
            raise WorkflowError(f"{label}: {e}") from None
        vid, path = d["vault_id"], t["path"]
        try:
            p = self.vaults.abs_path(vid, path)
        except Exception as e:  # noqa: BLE001 - missing vault, path escaping it
            raise WorkflowError(f"{label}: {e}") from None
        try:
            if p.is_dir():
                raise updlib.UpdateDocError(f"“{path}” is a folder")
            if p.is_file():
                old = updlib.decode(p.read_bytes())
                text = updlib.apply(old, t["action"], t["content"], t["heading"], t["spacing"], t["if_heading_missing"])
                written = "unchanged" if text == old else "updated"
            elif t["create_if_missing"]:
                old, text, written = None, updlib.created_text(t["action"], t["content"], t["heading"]), "created"
            else:
                raise updlib.UpdateDocError(f"“{path}” doesn't exist (the step is set not to create it)")
        except updlib.UpdateDocError as e:
            raise WorkflowError(f"{label}: {e}") from None
        if written != "unchanged":
            try:
                self._write_doc(wf, vid, path, text, create_only=old is None)
            except Exception as e:  # noqa: BLE001 - vault errors (bad name, created meanwhile) read as the step's error
                raise WorkflowError(f"{label}: {e}") from None
        return path, DEFAULT_EXIT, {"path": path, "vault_id": vid, "written": written, "action": t["action"]}

    def _step_env(self, ctx: RunContext) -> dict[str, str]:
        """The variables a terminal step gets: the global ones (any run), then this run's (which win)."""
        try:
            env = self.variables.values()
        except Exception:  # noqa: BLE001 - an unreadable store never stops a step
            env = {}
        return {**env, **ctx.vars}

    def _set_var(self, wf: dict, node: dict, vars: dict[str, str], ctx: RunContext) -> tuple[str, str, dict[str, str]]:
        """SET VARIABLE: renders the value, keeps it in the run (and the global store for scope global); the
        input goes on unchanged."""
        label = node_name(node) or "SET VARIABLE"
        try:
            d = varlib.normalize(dict(node.get("data") or {}))
            name = varlib.check_name(d["name"])
            value = varlib.check_value(render(d["value"], vars, ctx))
        except varlib.VarError as e:
            raise WorkflowError(f"{label}: {e}") from None
        ctx.vars[name] = value
        if d["scope"] == "global":
            self.variables.set(name, value, workflow_id=wf.get("id"), workflow=wf.get("name"), node_id=node["id"])
        return vars["input"], DEFAULT_EXIT, {"variable": name, "value": value[:2000], "scope": d["scope"]}

    def variables_list(self) -> dict[str, Any]:
        """The global variables (GET /api/workflows/vars)."""
        return {"vars": self.variables.list()}

    def variable_delete(self, name: str) -> None:
        if not self.variables.delete(name):
            raise WorkflowNotFound(f"No global variable named {name}")

    @staticmethod
    def _incoming(wf: dict, node_id: str) -> list[str]:
        """The nodes connected into ``node_id``, in connection (edge) order, each once."""
        return list(dict.fromkeys(e["source"] for e in wf["edges"] if e["target"] == node_id))

    def _aggregate(self, wf: dict, node: dict, vars: dict[str, str], ctx: RunContext,
                   data: dict[str, Any] | None = None) -> str:
        """AGGREGATE TEXT: ``ctx.inputs`` (from ``ctx.input_sources``) combined into one text (aggregate.py)."""
        d = agglib.normalize(dict(data if data is not None else (node.get("data") or {})))
        nodes = {n["id"]: n for n in wf["nodes"]}
        sources = list(ctx.input_sources) or [""] * len(ctx.inputs)
        parts = list(zip(sources, ctx.inputs))
        names = {s: agglib.label_of(nodes.get(s), s) for s in sources}
        text, count = agglib.combine(parts, d, self._incoming(wf, node["id"]), names)
        if not d["template"].strip():
            return text
        return render(d["template"], {**vars, "inputs": text, "count": str(count)}, ctx)

    def _preview_context(self, payload: str, trigger_data: dict[str, Any] | None) -> RunContext:
        """A RunContext for an inspector preview: like a real run's, ``{{var.NAME}}`` falls back to the global
        variable store (the run's own SET VARIABLE values are replayed into it with ``_replay_var``)."""
        ctx = RunContext(payload, self._clock_value, trigger_data)
        ctx.global_vars = self.variables.values
        return ctx

    @staticmethod
    def _replay_var(ctx: RunContext, step: dict[str, Any]) -> None:
        """A finished SET VARIABLE step of a stored run: its value is the run's, as when the run went through it."""
        name = step.get("variable")
        if step.get("status") == "done" and isinstance(name, str) and name and "value" in step:
            ctx.vars[name] = str(step.get("value") or "")

    def aggregate_preview(self, wid: str, node_id: str, data: dict[str, Any] | None = None) -> dict[str, Any]:
        """AGGREGATE TEXT inspector preview: the text the node would build from the latest run. Each connected node
        gives its latest output in that run (``sample: false``), or a placeholder when it didn't run (``sample:
        true``). "arrival" order uses the order those nodes finished. Nothing is stored."""
        wf = self.get(wid)
        nodes = {n["id"]: n for n in wf["nodes"]}
        node = nodes.get(node_id) or {"id": node_id, "type": "op.aggregate", "data": {}}
        d = data if data is not None else (node.get("data") or {})
        if not isinstance(d, dict):
            raise WorkflowError("The settings must be an object")
        try:
            d = agglib.normalize(dict(d))
        except agglib.AggregateError as e:
            return {"run_id": None, "text": "", "parts": [], "error": str(e)}
        runs = [r for r in self.runs(wid) if r.get("steps")]
        incoming = self._incoming(wf, node_id)
        run = next((r for r in runs if any(s.get("node_id") in incoming for s in r["steps"])), None)
        payload = str(run["steps"][0].get("output") or "") if run else ""
        ctx = self._preview_context(payload, dict(run.get("trigger_data") or {}) if run else None)
        got: dict[str, tuple[int, str]] = {}  # source -> (finish position, latest output)
        for i, st in enumerate(run["steps"] if run else []):
            if st.get("status") != "done":
                continue
            n = nodes.get(st.get("node_id")) or {"id": st.get("node_id"), "data": {}}
            ctx.record(n, str(st.get("output") or ""), st.get("exit") or DEFAULT_EXIT)
            self._replay_var(ctx, st)
            if st.get("node_id") in incoming:
                got[st["node_id"]] = (i, str(st.get("output") or ""))
        parts: list[dict[str, Any]] = []
        for pos, s in enumerate(incoming):
            name = agglib.label_of(nodes.get(s), s)
            if s in got:
                parts.append({"node_id": s, "name": name, "text": got[s][1], "sample": False, "at": got[s][0]})
            else:
                parts.append({"node_id": s, "name": name, "text": f"(the output of {name})", "sample": True,
                              "at": 10_000 + pos})
        arrival = sorted(parts, key=lambda p: p["at"])
        ctx.inputs = [p["text"] for p in arrival]
        ctx.input_sources = [p["node_id"] for p in arrival]
        vars = self._vars(wf, "\n\n".join(ctx.inputs), payload)
        text = self._aggregate(wf, node, vars, ctx, d)
        for p in parts:
            p.pop("at")
        return {"run_id": run["id"] if run else None, "run_started_at": run.get("started_at") if run else None,
                "text": text[:20_000], "parts": parts, "error": None if incoming else "Connect nodes into this AGGREGATE TEXT"}

    def condition_preview(self, wid: str, node_id: str | None = None, data: dict[str, Any] | None = None,
                          input: str | None = None) -> dict[str, Any]:
        """Evaluates IF conditions (``data``, default: the stored node's) against the latest run of the workflow,
        for the condition builder's live preview. ``{{input}}`` is what reached the node in that run (or, when it
        didn't run, the latest output of a node connected into it); ``input`` overrides it. Node references read
        that run's step outputs. Nothing is stored."""
        wf = self.get(wid)
        nodes = {n["id"]: n for n in wf["nodes"]}
        if data is None:
            node = nodes.get(node_id or "")
            if not node:
                raise WorkflowError("This node isn't saved yet")
            data = node.get("data") or {}
        if not isinstance(data, dict):
            raise WorkflowError("The conditions must be an object")
        runs = [r for r in self.runs(wid) if r.get("steps")]
        run = next((r for r in runs if any(s.get("node_id") == node_id for s in r["steps"])), runs[0] if runs else None)
        steps = run["steps"] if run else []
        payload = str(steps[0].get("output") or "") if steps else ""
        tdata = dict(run.get("trigger_data") or {}) if run else {}
        if tdata:
            tdata.setdefault("content", payload)
        ctx = self._preview_context(payload, tdata)
        incoming = {e["source"] for e in wf["edges"] if e["target"] == node_id}
        got_input: str | None = None
        fallback: str | None = None
        for st in steps:
            if st.get("status") != "done":
                if st.get("node_id") == node_id:
                    got_input = str(st.get("input") or "")
                continue
            n = nodes.get(st.get("node_id")) or {"id": st.get("node_id"), "data": {}}
            ctx.record(n, str(st.get("output") or ""), st.get("exit") or DEFAULT_EXIT,
                       {"case": str(st["case"])} if "case" in st else None)
            self._replay_var(ctx, st)
            if st.get("node_id") == node_id:
                got_input = str(st.get("input") or "")
            elif st.get("node_id") in incoming:
                fallback = str(st.get("output") or "")
        value = input if input is not None else (got_input if got_input is not None else (fallback or ""))
        vars = self._vars(wf, value, payload)
        out: dict[str, Any] = {"run_id": run["id"] if run else None, "run_started_at": run.get("started_at") if run else None,
                               "input": value[:2000], "result": None, "error": None, "conditions": []}
        is_case = "cases" in data or (nodes.get(node_id or "") or {}).get("type") == "op.case"
        if is_case:
            return self._case_preview(out, data, vars, ctx)
        try:
            conds = condlib.conditions_of(data)
            match = condlib.match_of(data)
        except condlib.ConditionError as e:
            out["error"] = str(e)
            return out
        out["match"] = match
        out.update(self._conditions_preview(conds, match, vars, ctx))
        if not conds:
            out["error"] = "Add a condition to this IF"
        return out

    @staticmethod
    def _conditions_preview(conds: list[dict[str, Any]], match: str, vars: dict[str, str],
                            ctx: RunContext) -> dict[str, Any]:
        """``{conditions, result, error}`` of one group of conditions (rendered values, per-condition results)."""
        items: list[dict[str, Any]] = []
        results: list[bool] = []
        for c in conds:
            missing: list[str] = []
            left = render(c["left"], vars, ctx, missing=missing)
            right = render(c["right"], vars, ctx, missing=missing) if condlib.takes_right(c["op"]) else ""
            item: dict[str, Any] = {"left": left[:2000], "op": c["op"], "right": right[:2000], "result": None}
            if missing:
                item["missing"] = sorted(set(missing))
            try:
                item["result"] = condlib.compare(left, c["op"], right, c["case_sensitive"])
                results.append(item["result"])
            except condlib.ConditionError as e:
                item["error"] = str(e)
            items.append(item)
        errors = [c["error"] for c in items if c.get("error")]
        out: dict[str, Any] = {"conditions": items, "result": None, "error": None}
        if not conds:
            out["error"] = "Add a condition"
        elif errors:
            out["error"] = errors[0]
        else:
            out["result"] = all(results) if match == "all" else any(results)
        return out

    def _case_preview(self, out: dict[str, Any], data: dict[str, Any], vars: dict[str, str],
                      ctx: RunContext) -> dict[str, Any]:
        """CASE preview: every case evaluated (``cases``: label, mode, result, error, conditions, ``skipped`` for the
        cases a ``first`` match never reaches), the matched labels and the overall TRUE / FALSE."""
        try:
            cases = caselib.cases_of(data)
            match = caselib.match_of(data)
        except condlib.ConditionError as e:
            out["error"] = str(e)
            return out
        out.update(match=match, cases=[], matched=[], case="")
        decided = True
        for c in cases:
            item = {"label": c["label"], "mode": c["mode"],
                    **self._conditions_preview(c["conditions"], c["mode"], vars, ctx)}
            if not c["conditions"]:
                item["error"] = f"{c['label']}: add a condition to this case"
            elif item["error"]:
                item["error"] = f"{c['label']}: {item['error']}"
            reached = decided and not (match == "first" and out["matched"])
            if not reached:
                item["skipped"] = True
            elif item["error"]:
                decided = False  # the run would fail here
                out["error"] = out["error"] or item["error"]
            elif item["result"]:
                out["matched"].append(c["label"])
            out["cases"].append(item)
        if not cases:
            out["error"] = "Add a case to this CASE"
        elif decided:
            out["result"] = bool(out["matched"])
            out["case"] = caselib.label_of(out["matched"])
        return out

    # ------------------------------------------------------------ pause (menu bar / tray)
    def is_paused(self) -> bool:
        """True while background workflows are paused: no automatic run starts (manual runs still do)."""
        with self._state_lock:
            return "paused" in self._load_state()

    def pause_state(self) -> dict[str, Any]:
        """``{paused, since, running: [{run_id, workflow_id}], last}``: the menu bar / tray status at startup."""
        with self._state_lock:
            p = self._load_state().get("paused")
        with self._runs_lock:
            running = [{"run_id": rid, "workflow_id": wid} for rid, wid in self._live.items()]
        last = None  # the most recent finished run of any workflow (tray status line at startup)
        for wf in self.list():
            r = wf.get("last_run")
            if isinstance(r, dict) and r.get("status") != "running" and (
                    last is None or str(r.get("finished_at") or r.get("started_at") or "")
                    > str(last.get("finished_at") or last.get("started_at") or "")):
                last = r
        return {"paused": p is not None, "since": p.get("since") if p else None, "running": running,
                "last": {k: last.get(k) for k in ("id", "workflow_id", "status", "started_at", "finished_at")} if last else None}

    def set_paused(self, paused: bool) -> dict[str, Any]:
        """Pause or resume background workflows (kept in state.json, so it survives a restart). While paused,
        every automatic start is skipped: schedules and calendar events due meanwhile are consumed, not run late;
        File / Repo changed watches move their baseline; runs already going finish. Publishes ``workflows.paused``."""
        changed = False
        with self._state_lock:
            state = self._load_state()
            if paused and "paused" not in state:
                state["paused"] = {"since": now_iso()}
                changed = True
            elif not paused and "paused" in state:
                del state["paused"]
                changed = True
            if changed:
                self._write_state()
        out = self.pause_state()
        if changed:
            self.publish({"type": "workflows.paused", "paused": out["paused"], "since": out["since"]})
            self._wake.set()  # resumed: due Always on loops start now
        return out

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
                if (t == "repo.changed" and ev.get("origin") == "head" and n["type"] == "trigger.repo"
                        and repolib.source_of(d) == repolib.LOCAL and d.get("repo_id") == ev.get("repo_id")):
                    # HEAD moved (commit, pull, checkout): check this repo's watches now instead of at the next watch
                    # time. The commit comparison decides whether the workflow starts (once per new commit).
                    with self._watch_lock:
                        self._watch_next.pop(f"{wf['id']}:{n['id']}", None)
                    self._wake.set()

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

    # ------------------------------------------------------------ schedules (CRON on clocks)
    def _os_zone(self, now: datetime | None = None) -> Any:
        """The computer's timezone, DST-aware when it can be found (the IANA zone the OS uses), else the
        fixed offset of ``now`` (e.g. a test clock in another offset)."""
        now = now or self.clock()
        tz = now.tzinfo
        if isinstance(tz, ZoneInfo):
            return tz
        try:
            z = ZoneInfo(os_timezone_name())
            if now.astimezone(z).utcoffset() == now.utcoffset():
                return z
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
        return tz or timezone.utc

    def _schedule_zone(self, clock_id: str | None, now: datetime | None = None) -> tuple[Any, str | None, str | None]:
        """``(timezone, warning, clock name)`` for a schedule's clock: the OS clock has no name; a clock that
        doesn't exist (any more) gives the OS timezone and a warning."""
        if (clock_id or "") in OS_ALIASES:
            return self._os_zone(now), None, None
        if self.clocks is not None:
            c, known = self.clocks.resolve(clock_id)
            if known and c:
                return ZoneInfo(c["tz"]), None, c["name"]
        return self._os_zone(now), f"Clock “{clock_id}” doesn't exist anymore; the OS clock was used instead.", None

    @staticmethod
    def _minute_iso(at: datetime) -> str:
        return at.astimezone(timezone.utc).replace(second=0, microsecond=0).strftime("%Y-%m-%dT%H:%MZ")

    def _state_path(self) -> Path:
        return self.root / STATE_FILE

    def _load_state(self) -> dict[str, Any]:
        if self._state is None:
            try:
                raw = json.loads(self._state_path().read_text(encoding="utf-8"))
            except (OSError, ValueError):
                raw = {}
            sched = raw.get("schedules") if isinstance(raw, dict) else None
            watches = raw.get("watches") if isinstance(raw, dict) else None
            cal = raw.get("calendar") if isinstance(raw, dict) else None
            paused = raw.get("paused") if isinstance(raw, dict) else None
            self._state = {"version": 1, "schedules": sched if isinstance(sched, dict) else {},
                           "watches": watches if isinstance(watches, dict) else {},
                           "calendar": cal if isinstance(cal, dict) else {}}
            if isinstance(paused, dict):
                self._state["paused"] = {"since": str(paused.get("since") or "") or None}
        return self._state

    def _write_state(self) -> None:
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            f = self._state_path()
            tmp = f.with_name(f".{f.name}.tmp")
            tmp.write_text(json.dumps(self._state, indent=2) + "\n", encoding="utf-8")
            os.replace(tmp, f)
        except OSError:
            pass  # the in-memory state still prevents double fires while this process runs

    def _last_fired(self, key: str) -> datetime | None:
        with self._state_lock:
            entry = self._load_state()["schedules"].get(key)
        if not isinstance(entry, dict):
            return None
        try:
            at = datetime.fromisoformat(str(entry.get("last")))
        except ValueError:
            return None
        return at if at.tzinfo else None

    def _set_fired(self, key: str, at: datetime, anchor: bool = False) -> None:
        """Remember the last fired (or, with ``anchor``, the last skipped / interval start) time of a node."""
        with self._state_lock:
            entry: dict[str, Any] = {"last": at.astimezone(timezone.utc).isoformat(timespec="seconds"),
                                     "updated_at": now_iso()}
            if not anchor:
                entry["key"] = f"{key}:{self._minute_iso(at)}"
            self._load_state()["schedules"][key] = entry
            self._write_state()

    def _forget_schedules(self, wid: str) -> None:
        with self._state_lock:
            state = self._load_state()
            gone = 0
            for section in ("schedules", "watches", "calendar"):
                for k in [k for k in state[section] if k.startswith(f"{wid}:")]:
                    del state[section][k]
                    gone += 1
            if gone:
                self._write_state()

    def planned(self, start: datetime, end: datetime, workflows: list[dict[str, Any]] | None = None,
                limit: int | None = PLANNED_LIMIT) -> list[dict[str, Any]]:
        """Every scheduled run of the enabled workflows in ``[start, end)``, sorted by time. ``at`` is on the
        computer's timezone; ``clock_id`` / ``clock`` / ``cron`` / ``interval`` say where it comes from.
        ``limit`` = most runs per node (None: all of them, for the monitor's ranges of at most 42 days)."""
        if start.tzinfo is None or end.tzinfo is None:
            raise WorkflowError("start and end need a timezone")
        osz = self._os_zone()
        out: list[dict[str, Any]] = []
        for w, n in self._scheduled_nodes(("schedule",), workflows):
            if n.get("type") != "trigger.schedule":
                continue
            spec = cronlib.schedule_spec(n.get("data") or {})
            if spec is None:
                continue
            z, warning, clock_name = self._schedule_zone(spec.clock_id)
            first = cronlib.start_instant(spec.start, z)
            a = max(start, first) if first is not None else start
            if a >= end:
                continue
            if spec.cron:
                times = cronlib.occurrences(spec.cron, a, end, tz=z, limit=limit)
            else:
                times = self._interval_times(f"{w['id']}:{n['id']}", spec.interval or 60, a, end, limit)
            label = spec.label + (f" ({clock_name})" if clock_name else "")
            for t in times:
                item = {"workflow_id": w["id"], "workflow": w.get("name"), "node_id": n["id"], "node": node_name(n),
                        "at": t.astimezone(osz).isoformat(), "label": label, "clock_id": spec.clock_id,
                        "clock": clock_name or "OS clock", "cron": spec.cron, "interval": spec.interval}
                if warning:
                    item["warning"] = warning
                out.append(item)
        for w, n in self._scheduled_nodes(("calendar",), workflows):
            if n.get("type") != "trigger.calendar" or not self.calendars:
                continue
            spec = calevlib.spec_of(n.get("data") or {})
            if spec is None:
                continue
            z, warning, clock_name = self._schedule_zone(spec.clock_id)
            for at, ev, _key in self._calendar_fires(spec, z, start, end, limit=limit):
                label = calevlib.run_label(spec, ev.get("title"))
                if spec.run_at == calevlib.CUSTOM and clock_name:
                    label += f" ({clock_name})"
                item = {"workflow_id": w["id"], "workflow": w.get("name"), "node_id": n["id"], "node": node_name(n),
                        "at": at.astimezone(osz).isoformat(), "label": label, "kind": "calendar",
                        "clock_id": spec.clock_id, "clock": clock_name or "OS clock", "cron": spec.cron, "interval": None,
                        "event_id": ev.get("id"), "event_title": ev.get("title") or "", "event_start": ev.get("start")}
                if warning and spec.run_at == calevlib.CUSTOM:
                    item["warning"] = warning
                out.append(item)
        out.sort(key=lambda p: datetime.fromisoformat(p["at"]))
        return out

    def planned_range(self, start: str, end: str) -> list[dict[str, Any]]:
        """``planned()`` for ISO datetimes (a date alone means local midnight); at most 62 days."""
        def read(v: str) -> datetime:
            try:
                dt = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
            except ValueError as e:
                raise WorkflowError(f"Not a date or time: {v!r}") from e
            return dt if dt.tzinfo else dt.replace(tzinfo=self._os_zone())
        a, b = read(start), read(end)
        if b <= a:
            raise WorkflowError("end must be after start")
        if b - a > timedelta(days=62):
            raise WorkflowError("Ask for at most 62 days at a time")
        return self.planned(a, b)

    def _interval_times(self, key: str, minutes: int, a: datetime, end: datetime,
                        limit: int | None) -> list[datetime]:
        """The runs in ``[a, end)`` of a legacy "every N minutes" schedule: every ``minutes`` from its last run
        (from now when it never ran), as the scheduler fires them."""
        step = timedelta(minutes=minutes)
        t = (self._last_fired(key) or self.clock()) + step
        if t < a:
            t += step * -(-(a - t) // step)
        times: list[datetime] = []
        while t < end and (limit is None or len(times) < limit):
            times.append(t)
            t += step
        return times

    def interval_preview(self, minutes: int, clock_id: str | None = None, count: int = 5, start: str | None = None,
                         workflow_id: str | None = None, node_id: str | None = None) -> dict[str, Any]:
        """The next runs of an older "every N minutes" schedule that CRON can't express (schedule editor), counted
        like the scheduler and the monitor: from the node's last run (``workflow_id`` / ``node_id``), else now."""
        try:
            minutes = int(minutes)
        except (TypeError, ValueError):
            minutes = 0
        if minutes < 1:
            return {"valid": False, "error": "The interval must be at least 1 minute", "next": []}
        first_day = cronlib.start_of({"start": start}) if start else None
        if start and first_day is None:
            return {"valid": False, "error": f"The start date must be a day like 2026-01-31 (got {start!r})", "next": []}
        z, warning, clock_name = self._schedule_zone(clock_id or cronlib.OS_CLOCK)
        now = self.clock()
        first = cronlib.start_instant(first_day, z)
        a = max(now, first) if first is not None else now
        n = max(1, min(int(count or 5), 50))
        key = f"{workflow_id}:{node_id}" if workflow_id and node_id else ""
        times = self._interval_times(key, minutes, a, a + timedelta(minutes=minutes * (n + 1)), n)
        spec = cronlib.ScheduleSpec(clock_id=clock_id or cronlib.OS_CLOCK, interval=minutes, legacy=True)
        out: dict[str, Any] = {"valid": True, "interval": minutes, "label": spec.label, "clock_id": clock_id or "os",
                               "clock": clock_name or "OS clock", "next": [t.astimezone(z).isoformat() for t in times]}
        if first_day:
            out["start"] = first_day.isoformat()
        if warning:
            out["warning"] = warning
        return out

    def cron_preview(self, expr: str, clock_id: str | None = None, count: int = 5,
                     start: str | None = None) -> dict[str, Any]:
        """Check a CRON expression and list its next runs on a clock (for the schedule editor). ``start``
        (``YYYY-MM-DD`` on the clock) = no run before that day."""
        try:
            normalized = cronlib.validate(expr)
        except cronlib.CronError as e:
            return {"valid": False, "error": str(e), "next": []}
        first_day = cronlib.start_of({"start": start}) if start else None
        if start and first_day is None:
            return {"valid": False, "error": f"The start date must be a day like 2026-01-31 (got {start!r})", "next": []}
        z, warning, clock_name = self._schedule_zone(clock_id or cronlib.OS_CLOCK)
        t, nxt = self.clock(), []
        first = cronlib.start_instant(first_day, z)
        if first is not None and first > t:
            t = first - timedelta(microseconds=1)  # a run at midnight of the start day counts
        for _ in range(max(1, min(int(count or 5), 50))):
            t = cronlib.next_after(normalized, t, tz=z)
            if t is None:
                break
            nxt.append(t.isoformat())
        out = {"valid": True, "cron": normalized, "label": cronlib.describe(normalized), "clock_id": clock_id or "os",
               "clock": clock_name or "OS clock", "next": nxt}
        if first_day:
            out["start"] = first_day.isoformat()
        if warning:
            out["warning"] = warning
        return out

    @staticmethod
    def _compress(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """For the day monitor: a node's runs at a fixed spacing (3 or more) become one entry with ``repeat``."""
        groups: dict[tuple[str, str, Any], list[dict[str, Any]]] = {}
        for p in items:
            groups.setdefault((p["workflow_id"], p["node_id"], p.get("event_id")), []).append(p)
        out: list[dict[str, Any]] = []
        for g in groups.values():
            ts = [datetime.fromisoformat(p["at"]) for p in g]
            gaps = {b - a for a, b in zip(ts, ts[1:])}
            if len(g) >= 3 and len(gaps) == 1:
                out.append({**g[0], "repeat": {"minutes": int(gaps.pop().total_seconds() // 60), "count": len(g)}})
            else:
                out.extend(g)
        return out

    @staticmethod
    def _collapse_dense(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """For the week / month monitor: a node's runs of one day become one entry when there are more than
        ``DENSE_PER_DAY`` of them. ``repeat`` = ``{every, minutes, count, until}``: ``every`` (and ``minutes``,
        its older name) is the usual spacing in minutes, ``count`` the runs that day, ``until`` the last one."""
        groups: dict[tuple[str, str, Any, str], list[dict[str, Any]]] = {}
        for p in items:
            groups.setdefault((p["workflow_id"], p["node_id"], p.get("event_id"), p["day"]), []).append(p)
        out: list[dict[str, Any]] = []
        for g in groups.values():
            if len(g) <= DENSE_PER_DAY:
                out.extend(g)
                continue
            g.sort(key=lambda p: datetime.fromisoformat(p["at"]))
            ts = [datetime.fromisoformat(p["at"]) for p in g]
            gaps: dict[int, int] = {}
            for x, y in zip(ts, ts[1:]):
                m = max(1, round((y - x).total_seconds() / 60))
                gaps[m] = gaps.get(m, 0) + 1
            every = max(gaps.items(), key=lambda kv: (kv[1], -kv[0]))[0]  # the most common spacing (smallest on a tie)
            out.append({**g[0], "repeat": {"every": every, "minutes": every, "count": len(g), "until": g[-1]["at"]}})
        return out

    def _scheduled_nodes(self, kinds: tuple[str, ...], workflows: list[dict[str, Any]] | None = None
                         ) -> list[tuple[dict, dict]]:
        """``(workflow, node)`` for every enabled entry of the monitor's registry of the given kinds, in
        registry order. The registry is refreshed first when workflow files changed on disk."""
        self.refresh_registry()
        if workflows is None:
            workflows = self._workflows()
        wfs = {w["id"]: w for w in workflows if w.get("enabled")}
        out = []
        for e in self.registry.list():
            if not e.get("enabled") or e.get("kind") not in kinds:
                continue
            wf = wfs.get(e["workflow_id"])
            node = next((n for n in (wf or {}).get("nodes") or [] if n.get("id") == e["node_id"]), None)
            if wf is not None and node is not None:
                out.append((wf, node))
        return out

    def tick(self) -> None:
        """Called every ~20 s (sooner when an Always on loop is due): the schedules, calendar events and
        Always on loops of the monitor's registry."""
        now = self.clock()
        alive: set[str] = set()
        watched: set[str] = set()
        for wf, n in self._scheduled_nodes(("schedule", "calendar", "always", "file", "repo")):
            d = n.get("data") or {}
            if n["type"] == "trigger.file":
                watched.add(f"{wf['id']}:{n['id']}")
                self._tick_file(wf, n, d, now)
            elif n["type"] == "trigger.repo":
                watched.add(f"{wf['id']}:{n['id']}")
                self._tick_repo(wf, n, d, now)
            elif n["type"] == "trigger.schedule":
                self._tick_schedule(wf, n, d, now)
            elif n["type"] == "trigger.calendar" and self.calendars:
                self._tick_calendar(wf, n, d, now)
            elif n["type"] == "trigger.always":
                alive.add(f"{wf['id']}:{n['id']}")
                self._tick_always(wf, n, d, now)
        with self._always_lock:
            for key in [k for k in self._always if k not in alive]:
                del self._always[key]  # workflow turned off, node removed: the loop stops
        self._watch_stopped(watched)

    # ------------------------------------------------------------ Always on
    def _always_zone(self, d: dict[str, Any], now: datetime) -> tuple[Any, str | None, str | None]:
        return self._schedule_zone(cronlib.clock_of(d), now)

    def _tick_always(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        """Start the node's next run when the last one finished, the pause is over and the window is open."""
        key = f"{wf['id']}:{n['id']}"
        with self._always_lock:
            st = self._always.setdefault(key, {"run_id": None, "next_at": None, "errors": 0, "runs": 0,
                                               "last_status": None, "last_finished_at": None, "waiting": None})
            if st["run_id"] is not None:
                return  # still running: never overlaps itself
            if st["next_at"] is not None and now < st["next_at"]:
                return
            window = alwayslib.window_of(d)
            z, warning, clock_name = self._always_zone(d, now)
            local = now.astimezone(z)
            if not alwayslib.in_window(window, local):
                st["waiting"] = "window"
                return
            if self.running(wf["id"]):
                st["waiting"] = "busy"  # a run of the workflow (e.g. started by hand) is still going
                return
            st["waiting"] = None
            st["run_id"] = "starting"
        label = "Always on" + (f" ({clock_name})" if clock_name and window is not None else "")
        try:
            run = self.start(wf["id"], n["id"], f"Always on run at {local:%Y-%m-%d %H:%M:%S}", label,
                             origin=AUTOMATIC, warnings=[warning] if warning and window is not None else None)
        except WorkflowError:
            run = None
        with self._always_lock:
            st = self._always.get(key)
            if st is None:
                return
            st["runs"] += 1
            run_id = run.get("id") if isinstance(run, dict) else None
            if st["run_id"] != "starting":
                return  # the run already finished and _always_done planned the next one
            if run_id is not None:
                st["run_id"] = run_id  # _always_done clears it when the run ends
            else:
                # couldn't start (e.g. the workflow lost its trigger): wait the pause, then try again
                st["run_id"] = None
                st["next_at"] = now + timedelta(seconds=alwayslib.pause_of(d))

    def _always_done(self, run: dict[str, Any]) -> None:
        """A run finished: if an Always on loop started it, plan its next run (pause, or back-off after errors)."""
        key = f"{run.get('workflow_id')}:{run.get('trigger_node')}"
        with self._always_lock:
            st = self._always.get(key)
            if st is None or st["run_id"] not in (run.get("id"), "starting"):
                return
            try:
                d = next((n.get("data") or {} for n in self.get(run["workflow_id"])["nodes"]
                          if n.get("id") == run.get("trigger_node")), {})
            except (WorkflowError, OSError, ValueError):
                d = {}
            status = run.get("status")
            if status == "error":
                st["errors"] += 1
            elif status == "done":
                st["errors"] = 0
            now = self.clock()
            st.update(run_id=None, last_status=status, last_finished_at=now,
                      next_at=now + timedelta(seconds=alwayslib.delay_after(alwayslib.pause_of(d), st["errors"])))
        self._wake.set()

    def always_status(self, wid: str) -> list[dict[str, Any]]:
        """The state of each Always on node of a workflow, for the Inspector and the monitor."""
        wf = self.get(wid)
        now = self.clock()
        out = []
        for n in wf.get("nodes") or []:
            if n.get("type") != "trigger.always":
                continue
            d = n.get("data") or {}
            key = f"{wid}:{n['id']}"
            with self._always_lock:
                st = dict(self._always.get(key) or {})
            pause = alwayslib.pause_of(d)
            errors = int(st.get("errors") or 0)
            window = alwayslib.window_of(d)
            z, warning, clock_name = self._always_zone(d, now)
            local = now.astimezone(z)
            item: dict[str, Any] = {"node_id": n["id"], "pause_seconds": pause, "errors": errors,
                                    "runs": int(st.get("runs") or 0), "last_status": st.get("last_status"),
                                    "clock_id": cronlib.clock_of(d), "clock": clock_name or "OS clock",
                                    "label": alwayslib.describe(d, clock_name)}
            if st.get("last_finished_at"):
                item["last_finished_at"] = st["last_finished_at"].isoformat()
            nxt = st.get("next_at")
            if not wf.get("enabled"):
                state = "off"
            elif st.get("run_id"):
                state = "running"
            elif window is not None and not alwayslib.in_window(window, local):
                state = "outside_window"
                opens = alwayslib.next_opening(window, local)
                if opens is not None:
                    nxt = max(opens, nxt) if nxt is not None else opens
            elif st.get("waiting") == "busy":
                state = "busy"
            elif errors >= alwayslib.ERRORS_BEFORE_BACKOFF:
                state = "backoff"
            elif nxt is not None and nxt > now:
                state = "waiting"
            else:
                state = "starting"
            item["state"] = state
            if errors >= alwayslib.ERRORS_BEFORE_BACKOFF:
                item["backoff_seconds"] = alwayslib.delay_after(pause, errors)
            if state not in ("off", "running") and nxt is not None:
                item["next_at"] = nxt.isoformat()
            if warning and window is not None:
                item["warning"] = warning
            out.append(item)
        return out

    def _next_wake(self, interval: float) -> float:
        """Seconds the scheduler may sleep: ``interval``, or less when an Always on loop is due sooner."""
        now = self.clock()
        wait = interval
        with self._always_lock:
            for st in self._always.values():
                if st.get("run_id") is None and st.get("next_at") is not None:
                    wait = min(wait, (st["next_at"] - now).total_seconds())
        with self._watch_lock:
            for key, at in self._watch_next.items():
                if key in self._watch_alive:
                    wait = min(wait, (at - now).total_seconds())
        return max(0.5, wait)

    # ------------------------------------------------------------ File changed
    def _vault_name(self, vault_id: str) -> str | None:
        if not self.vaults:
            return None
        try:
            return str(self.vaults.get_vault(vault_id).get("name") or "") or None
        except Exception:  # noqa: BLE001 - deleted vault
            return None

    def _watched_path(self, vault_id: str, path: str) -> Path:
        """The file on disk (raises when the vault is gone or the path leaves it)."""
        if not self.vaults:
            raise WorkflowError("Vaults aren't available")
        return Path(self.vaults.abs_path(vault_id, path))

    def _file_payload(self, d: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
        """``(payload, trigger data)`` of a File changed node's file as it is now, or None (not set up, missing)."""
        t = filelib.target_of(d)
        if t is None:
            return None
        try:
            p = self._watched_path(*t)
            if not p.is_file():
                return None
            content = filelib.read_text(p)
        except Exception:  # noqa: BLE001 - vault gone, unreadable file
            return None
        name = self._vault_name(t[0]) or t[0]
        return content, {"vault": name, "vault_id": t[0], "path": t[1], "content": content}

    def _watch_base(self, key: str) -> dict[str, Any] | None:
        with self._state_lock:
            e = self._load_state()["watches"].get(key)
        return dict(e) if isinstance(e, dict) else None

    def _set_watch_base(self, key: str, vault_id: str, path: str, md5: str, at: datetime,
                        changed: bool = False) -> None:
        with self._state_lock:
            w = self._load_state()["watches"]
            old = w.get(key) if isinstance(w.get(key), dict) else {}
            entry = {"vault_id": vault_id, "path": path, "md5": md5,
                     "since": at.astimezone(timezone.utc).isoformat(timespec="seconds")}
            if changed:
                entry["changed_at"] = entry["since"]
            elif old.get("changed_at") and old.get("vault_id") == vault_id and old.get("path") == path:
                entry["changed_at"] = old["changed_at"]
            w[key] = entry
            self._write_state()

    def _watch_stopped(self, alive: set[str]) -> None:
        """Watches whose workflow was turned off (or whose node was removed) stop: their baseline is dropped,
        so turning the workflow on again starts from the file as it is then."""
        with self._watch_lock:
            gone = self._watch_alive - alive
            self._watch_alive = set(alive)
            for k in [k for k in self._watch_next if k not in alive]:
                self._watch_next.pop(k, None)
                self._watch_info.pop(k, None)
        if gone:
            with self._state_lock:
                w = self._load_state()["watches"]
                dropped = [k for k in gone if k in w]
                for k in dropped:
                    del w[k]
                if dropped:
                    self._write_state()

    def _tick_file(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        """Check the watched file when its watch time is up: MD5 against the baseline; fire once on a change."""
        key = f"{wf['id']}:{n['id']}"
        fire: tuple[str, dict[str, Any]] | None = None
        with self._watch_lock:
            self._watch_alive.add(key)
            nxt = self._watch_next.get(key)
            if nxt is not None and now < nxt:
                return
            self._watch_next[key] = now + timedelta(seconds=filelib.watch_of(d))
            info: dict[str, Any] = {"checked_at": now}
            self._watch_info[key] = info
            target = filelib.target_of(d)
            if target is None:
                info["state"] = "unset"
                return
            vid, path = target
            try:
                p = self._watched_path(vid, path)
                exists = p.is_file()
            except Exception as e:  # noqa: BLE001 - vault deleted or moved
                info.update(state="missing", warning=f"Can't reach the file: {e}")
                return
            if not exists:
                info.update(state="missing", warning=f"“{path}” doesn't exist; the workflow starts when it is back and changed.")
                return
            try:
                h = filelib.md5_file(p)
            except OSError as e:
                info.update(state="error", warning=f"Can't read the file: {e}")
                return
            base = self._watch_base(key)
            if base is None or base.get("vault_id") != vid or base.get("path") != path or not base.get("md5"):
                self._set_watch_base(key, vid, path, h, now)  # first check: the baseline
                info["state"] = "baseline"
                return
            if base["md5"] == h:
                info["state"] = "watching"
                return
            if self.running(wf["id"]):
                info["state"] = "busy"  # the change stays pending: it fires at the first check after the run
                return
            try:
                content = filelib.read_text(p)
            except OSError as e:
                info.update(state="error", warning=f"Can't read the file: {e}")
                return
            self._set_watch_base(key, vid, path, h, now, changed=True)
            info["state"] = "changed"
            name = self._vault_name(vid) or vid
            fire = (content, {"vault": name, "vault_id": vid, "path": path, "content": content})
        try:
            self.start(wf["id"], n["id"], fire[0], f"File changed: {path}", origin=AUTOMATIC, trigger_data=fire[1])
        except WorkflowError:
            pass

    def _write_doc(self, wf: dict[str, Any], vault_id: str, path: str, text: str, create_only: bool = False) -> None:
        """A workflow step writes a vault file. File changed nodes of the same workflow that watch it move their
        baseline to the new content, so the workflow doesn't retrigger itself (other workflows still see the change)."""
        with self._watch_lock:
            self._own_writes[(vault_id, path)] = time.time()
            self.vaults.write_file(vault_id, path, text, create_only=create_only)
            rel = filelib.norm_path(path)
            for n in wf.get("nodes") or []:
                if n.get("type") != "trigger.file" or filelib.target_of(n.get("data") or {}) != (vault_id, rel):
                    continue
                key = f"{wf['id']}:{n['id']}"
                base = self._watch_base(key)
                if base is None or base.get("vault_id") != vault_id or base.get("path") != rel:
                    continue  # no baseline yet: the first check takes the file as it is
                try:
                    h = filelib.md5_file(self._watched_path(vault_id, rel))
                except Exception:  # noqa: BLE001
                    continue
                with self._state_lock:
                    self._load_state()["watches"][key] = {**base, "md5": h}
                    self._write_state()

    def watch_status(self, wid: str) -> list[dict[str, Any]]:
        """The state of each File changed node of a workflow, for the Inspector and the monitor:
        off · unset (no file picked) · pending (not checked yet) · baseline · watching · changed · busy · missing · error."""
        wf = self.get(wid)
        out = []
        for n in wf.get("nodes") or []:
            if n.get("type") != "trigger.file":
                continue
            d = n.get("data") or {}
            key = f"{wid}:{n['id']}"
            target = filelib.target_of(d)
            with self._watch_lock:
                info = dict(self._watch_info.get(key) or {})
                nxt = self._watch_next.get(key)
            base = self._watch_base(key)
            vault = self._vault_name(target[0]) if target else None
            item: dict[str, Any] = {"node_id": n["id"], "watch_seconds": filelib.watch_of(d),
                                    "vault_id": target[0] if target else None, "vault": vault,
                                    "path": target[1] if target else None, "label": filelib.describe(d, vault)}
            if not wf.get("enabled"):
                state = "off"
            elif target is None:
                state = "unset"
            else:
                state = info.get("state") or "pending"
            item["state"] = state
            if info.get("warning") and state in ("missing", "error"):
                item["warning"] = info["warning"]
            if info.get("checked_at"):
                item["last_checked_at"] = info["checked_at"].isoformat()
            if nxt is not None and state != "off":
                item["next_check_at"] = nxt.isoformat()
            if base and target and base.get("vault_id") == target[0] and base.get("path") == target[1]:
                item["md5"] = base.get("md5")
                if base.get("changed_at"):
                    item["changed_at"] = base["changed_at"]
            out.append(item)
        return out

    # ------------------------------------------------------------ Repo changed
    def _repo_local_path(self, repo_id: str) -> Path:
        """The folder of a registered repo (RepoWatchError when it isn't registered any more)."""
        if not self.repos:
            raise repolib.RepoWatchError("Repos aren't available")
        try:
            return Path(self.repos.path(repo_id))
        except Exception:  # noqa: BLE001 - RepoNotFound
            raise repolib.RepoWatchError("This repo isn't registered in BRAIN2 anymore: pick it again") from None

    def _repo_display(self, src: str, where: str) -> str:
        if src == repolib.LOCAL:
            return self._repo_registered_name(where) or where
        return repolib.repo_label(where)

    def _repo_registered_name(self, repo_id: str) -> str | None:
        """A registered repo's name, read from the registry only (no git status)."""
        if not self.repos:
            return None
        try:
            return str(self.repos.name(repo_id) or "") or None
        except Exception:  # noqa: BLE001
            return None

    def _repo_sha(self, src: str, where: str, branch: str) -> tuple[str | None, str]:
        """``(sha, branch)`` of the watched branch now (git, may be slow for a remote)."""
        if src == repolib.LOCAL:
            return repolib.local_sha(self._repo_local_path(where), branch)
        return repolib.remote_sha(where, branch)

    @staticmethod
    def _repo_same_target(base: dict[str, Any] | None, src: str, where: str, branch: str) -> bool:
        return bool(base and base.get("kind") == "repo" and base.get("source") == src and base.get("target") == where
                    and base.get("branch", "") == branch and base.get("sha"))

    def _set_repo_base(self, key: str, src: str, where: str, branch: str, sha: str, resolved: str, at: datetime,
                       changed: bool = False) -> None:
        with self._state_lock:
            w = self._load_state()["watches"]
            old = w.get(key) if isinstance(w.get(key), dict) else {}
            entry = {"kind": "repo", "source": src, "target": where, "branch": branch, "resolved_branch": resolved,
                     "sha": sha, "since": at.astimezone(timezone.utc).isoformat(timespec="seconds")}
            if changed:
                entry["changed_at"] = entry["since"]
            elif old.get("changed_at") and self._repo_same_target(old, src, where, branch):
                entry["changed_at"] = old["changed_at"]
            w[key] = entry
            self._write_state()

    def _tick_repo(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        """When the watch time is up, check the branch's commit in a background thread (git may be slow)."""
        key = f"{wf['id']}:{n['id']}"
        with self._watch_lock:
            self._watch_alive.add(key)
            if key in self._repo_checking:
                return  # the last check is still talking to git
            nxt = self._watch_next.get(key)
            if nxt is not None and now < nxt:
                return
            self._watch_next[key] = now + timedelta(seconds=repolib.watch_of(d))
            self._repo_checking.add(key)
        t = threading.Thread(target=self._check_repo, args=(wf, n, dict(d), key, now), daemon=True,
                             name=f"repo-watch-{key}")
        t.start()

    def _check_repo(self, wf: dict, n: dict, d: dict, key: str, now: datetime) -> None:
        """Compare the branch's commit with the baseline; fire once on a new commit."""
        fire: tuple[str, str, dict[str, Any]] | None = None
        info: dict[str, Any] = {"checked_at": now}
        try:
            target = repolib.target_of(d)
            if target is None:
                info["state"] = "unset"
                return
            src, where, branch = target
            info["target"] = list(target)
            try:
                sha, resolved = self._repo_sha(src, where, branch)
            except repolib.RepoWatchError as e:
                info.update(state="error", warning=str(e))
                return
            name = self._repo_display(src, where)
            if not sha:
                info.update(state="missing", warning=(f"The branch “{resolved}” doesn't exist in {name}; the workflow "
                                                      "starts when it has new commits." if branch else
                                                      f"{name} has no commits yet."))
                return
            info["sha"] = sha
            info["resolved_branch"] = resolved
            base = self._watch_base(key)
            if not self._repo_same_target(base, src, where, branch):
                self._set_repo_base(key, src, where, branch, sha, resolved, now)  # first check: the baseline
                info["state"] = "baseline"
                return
            if base["sha"] == sha:
                info["state"] = "watching"
                return
            if self.running(wf["id"]):
                info["state"] = "busy"  # the new commit stays pending: it fires at the first check after the run
                return
            old = str(base["sha"])
            self._set_repo_base(key, src, where, branch, sha, resolved, now, changed=True)
            info["state"] = "changed"
            data = {"repo": name, "source": src, "branch": resolved, "old_sha": old, "new_sha": sha}
            if src == repolib.LOCAL:
                data["repo_id"] = where
            else:
                data["url"] = where
            payload = f"{name}: {resolved} moved from {repolib.short(old)} to {repolib.short(sha)}"
            fire = (payload, f"Repo changed: {name} · {resolved}", data)
        finally:
            with self._watch_lock:
                if key in self._watch_alive:
                    self._watch_info[key] = info
                if fire is not None:
                    try:
                        self.start(wf["id"], n["id"], fire[0], fire[1], origin=AUTOMATIC, trigger_data=fire[2])
                    except WorkflowError:
                        pass
                self._repo_checking.discard(key)

    def _repo_manual_payload(self, wid: str, n: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
        """A Repo changed node started by hand: the branch's last known commit (the baseline), else a local read."""
        d = n.get("data") or {}
        target = repolib.target_of(d)
        if target is None:
            return None
        src, where, branch = target
        base = self._watch_base(f"{wid}:{n['id']}")
        if self._repo_same_target(base, src, where, branch):
            sha, resolved = str(base["sha"]), str(base.get("resolved_branch") or branch)
        elif src == repolib.LOCAL:
            try:
                got, resolved = self._repo_sha(src, where, branch)
            except repolib.RepoWatchError:
                return None
            if not got:
                return None
            sha = got
        else:
            return None
        name = self._repo_display(src, where)
        data = {"repo": name, "source": src, "branch": resolved, "old_sha": "", "new_sha": sha}
        data["repo_id" if src == repolib.LOCAL else "url"] = where
        return f"{name}: {resolved} at {repolib.short(sha)}", data

    def repo_watch_status(self, wid: str) -> list[dict[str, Any]]:
        """The state of each Repo changed node of a workflow, for the Inspector and the monitor:
        off · unset · pending · baseline · watching · changed · busy · missing (branch) · error (repo unreachable)."""
        wf = self.get(wid)
        out = []
        for n in wf.get("nodes") or []:
            if n.get("type") != "trigger.repo":
                continue
            d = n.get("data") or {}
            key = f"{wid}:{n['id']}"
            target = repolib.target_of(d)
            with self._watch_lock:
                info = dict(self._watch_info.get(key) or {})
                nxt = self._watch_next.get(key)
                checking = key in self._repo_checking
            base = self._watch_base(key)
            src = repolib.source_of(d)
            name = self._repo_display(*target[:2]) if target else None
            item: dict[str, Any] = {"node_id": n["id"], "watch_seconds": repolib.watch_of(d), "source": src,
                                    "repo": name, "branch": target[2] if target else "",
                                    "label": repolib.describe(d, name)}
            if not wf.get("enabled"):
                state = "off"
            elif target is None:
                state = "unset"
            else:
                if info.get("target") not in (None, list(target)):
                    info = {}  # the node now watches something else: its last check doesn't apply
                state = info.get("state") or "pending"
            item["state"] = state
            if checking and state != "off":
                item["checking"] = True
            if info.get("warning") and state in ("missing", "error"):
                item["warning"] = info["warning"]
            if info.get("checked_at"):
                item["last_checked_at"] = info["checked_at"].isoformat()
            if nxt is not None and state != "off":
                item["next_check_at"] = nxt.isoformat()
            if target and self._repo_same_target(base, *target):
                item["sha"] = base.get("sha")
                item["resolved_branch"] = base.get("resolved_branch") or target[2]
                if base.get("changed_at"):
                    item["changed_at"] = base["changed_at"]
            out.append(item)
        return out

    def validate_repo(self, body: dict[str, Any]) -> dict[str, Any]:
        """POST /api/workflows/validate/repo: can BRAIN2 read this repo, and which branches has it?

        ``{source: local, repo_id | path, branch?, register?}`` or ``{source: remote, url, branch?}`` ->
        ``{ok, branches[], default, error, repo?}``. A local ``path`` (folder picker) is checked as a git repository
        and, with ``register``, added to the repos (no terminal opens)."""
        src = str(body.get("source") or "").strip().lower()
        if src not in repolib.SOURCES:
            src = repolib.REMOTE if body.get("url") and not body.get("repo_id") and not body.get("path") else repolib.LOCAL
        branch = str(body.get("branch") or "").strip()
        out: dict[str, Any] = {"ok": False, "source": src, "branches": [], "default": "", "error": None}
        try:
            if not repolib.valid_branch(branch):
                raise repolib.RepoWatchError(f"“{branch}” isn't a valid branch name")
            if src == repolib.LOCAL:
                repo_id = str(body.get("repo_id") or "").strip()
                path = str(body.get("path") or "").strip()
                if path:
                    p = Path(path).expanduser()
                    if not p.is_absolute():
                        raise repolib.RepoWatchError("Pick the repo's folder")
                    repolib.check_local_path(p)
                    if body.get("register_repo") or body.get("register"):
                        if not self.repos:
                            raise repolib.RepoWatchError("Repos aren't available")
                        try:
                            repo = self.repos.register(str(p))
                        except Exception as e:  # noqa: BLE001 - RepoError
                            raise repolib.RepoWatchError(str(e)) from None
                        out["repo"] = {"id": repo["id"], "name": repo["name"], "path": repo["path"]}
                        p = Path(repo["path"])
                elif repo_id:
                    p = self._repo_local_path(repo_id)
                else:
                    raise repolib.RepoWatchError("Pick a repo")
                names, current = repolib.local_branches(p)
                out["branches"] = sorted(names, key=str.lower)
                out["default"] = current
            else:
                url = str(body.get("url") or "").strip()
                if not url:
                    raise repolib.RepoWatchError("Type the repo's URL")
                heads, default = repolib.remote_refs(url)
                out["branches"] = sorted(heads, key=str.lower)
                out["default"] = default
            if branch and branch not in out["branches"]:
                raise repolib.RepoWatchError(f"The branch “{branch}” doesn't exist in this repo")
            if not out["branches"] and not branch:
                out["warning"] = "This repo has no branches yet: the workflow starts after its first commit."
            out["ok"] = True
        except repolib.RepoWatchError as e:
            out["error"] = str(e)
        return out

    def _tick_schedule(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        """Fire the node's latest scheduled minute in ``(last fired, now]`` if it is at most ``SCHEDULE_GRACE`` old.
        ``now`` is the computer's time; the schedule's minutes are counted on its clock."""
        spec = cronlib.schedule_spec(d)
        if spec is None:
            return
        z, warning, clock_name = self._schedule_zone(spec.clock_id, now)
        key = f"{wf['id']}:{n['id']}"
        last = self._last_fired(key)
        if spec.cron:
            since = now - SCHEDULE_GRACE
            if last is not None and last > since:
                since = last
            due = [t for t in cronlib.occurrences(spec.cron, since, now + timedelta(microseconds=1), tz=z) if t > since]
            if not due:
                return
            at = due[-1]  # several missed minutes inside the grace window run once
        else:
            step = timedelta(minutes=spec.interval or 60)
            if last is None:
                self._set_fired(key, now, anchor=True)  # the first interval starts now
                return
            if now < last + step:
                return
            at = last + step * int((now - last) / step)
            if now - at > SCHEDULE_GRACE:
                self._set_fired(key, at, anchor=True)  # missed while BRAIN2 was closed: skip it
                return
        first = cronlib.start_instant(spec.start, z)
        if first is not None and at < first:
            return  # the schedule hasn't started yet
        dedupe = f"{key}:{self._minute_iso(at)}"
        if dedupe in self._fired:
            return
        self._fired[dedupe] = True
        self._set_fired(key, at)  # persisted before the run starts: a restart never fires this minute again
        local = at.astimezone(z)
        on = f" ({clock_name})" if clock_name else ""
        self._start_safe(wf, n, f"Scheduled run at {local:%Y-%m-%d %H:%M}", f"{spec.label}{on}", warning)

    # ------------------------------------------------------------ Calendar event
    def _calendar_name(self, cid: str | None) -> str | None:
        if not cid or not self.calendars:
            return None
        try:
            return str(self.calendars.get(cid).get("name") or "") or None
        except Exception:  # noqa: BLE001 - deleted calendar
            return None

    def _calendar_fires(self, spec: calevlib.CalSpec, z: Any, start: datetime, end: datetime,
                        limit: int | None = None) -> list[tuple[datetime, dict[str, Any], str]]:
        """Every fire of a Calendar event node in ``[start, end)``: ``(time, event, dedupe key suffix)``, sorted."""
        if not self.calendars or end <= start:
            return []
        qa, qb = calevlib.query_range(spec, start, end)
        try:
            events = self.calendars.events(qa.astimezone(timezone.utc).isoformat(), qb.astimezone(timezone.utc).isoformat(),
                                           [spec.calendar_id] if spec.calendar_id else None)
        except Exception:  # noqa: BLE001 - calendars may be syncing
            return []
        out: list[tuple[datetime, dict[str, Any], str]] = []
        for ev in events:
            if not calevlib.matches(spec, ev, z):
                continue
            for at, key in calevlib.fire_times(spec, ev, z, start, end, limit=limit):
                out.append((at, ev, key))
        out.sort(key=lambda x: x[0])
        return out[:limit] if limit is not None else out

    def _calendar_seen(self, key: str) -> bool:
        if key in self._fired:
            return True
        with self._state_lock:
            return key in self._load_state()["calendar"]

    def _calendar_mark(self, key: str, at: datetime, now: datetime) -> None:
        """Persist a fired calendar key (before the run starts: a restart never fires it again); old keys go."""
        self._fired[key] = True
        with self._state_lock:
            cal = self._load_state()["calendar"]
            cal[key] = at.astimezone(timezone.utc).isoformat(timespec="seconds")
            horizon = now - timedelta(days=calevlib.MAX_OFFSET_MINUTES // 1440 + 2)
            for k, v in list(cal.items()):
                try:
                    if datetime.fromisoformat(str(v)) < horizon:
                        del cal[k]
                except ValueError:
                    del cal[k]
            self._write_state()

    def _tick_calendar(self, wf: dict, n: dict, d: dict, now: datetime) -> None:
        """Fire every event fire of the node due in ``(now - SCHEDULE_GRACE, now]`` that hasn't fired yet."""
        spec = calevlib.spec_of(d)
        if spec is None:
            return
        z, warning, clock_name = self._schedule_zone(spec.clock_id, now)
        uses_clock = spec.run_at == calevlib.CUSTOM or spec.match == calevlib.SLOT
        cal_name = self._calendar_name(spec.calendar_id)
        for at, ev, suffix in self._calendar_fires(spec, z, now - SCHEDULE_GRACE, now + timedelta(microseconds=1)):
            key = f"{wf['id']}:{n['id']}:{suffix}"
            if self._calendar_seen(key):
                continue
            self._calendar_mark(key, at, now)
            text, data = calevlib.payload(ev, cal_name or self._calendar_name(ev.get("calendar_id")))
            label = calevlib.run_label(spec, ev.get("title"))
            if spec.run_at == calevlib.CUSTOM and clock_name:
                label += f" ({clock_name})"
            try:
                self.start(wf["id"], n["id"], text, label, origin=AUTOMATIC,
                           warnings=[warning] if warning and uses_clock else None, trigger_data=data)
            except WorkflowError:
                pass

    def _calendar_manual_payload(self, d: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
        """A Calendar event node started by hand: its picked event (match = event), if the calendar has it."""
        spec = calevlib.spec_of(d)
        if spec is None or spec.match != calevlib.EVENT or not self.calendars:
            return None
        now = self.clock()
        try:
            events = self.calendars.events((now - timedelta(days=90)).astimezone(timezone.utc).isoformat(),
                                           (now + timedelta(days=366)).astimezone(timezone.utc).isoformat(),
                                           [spec.calendar_id] if spec.calendar_id else None)
        except Exception:  # noqa: BLE001
            return None
        ev = next((e for e in events if str(e.get("id")) == spec.event_id), None)
        if ev is None:
            return None
        return calevlib.payload(ev, self._calendar_name(ev.get("calendar_id")))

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
            while not self._stop.is_set():
                try:
                    timeout = self._next_wake(interval)
                except Exception:  # noqa: BLE001
                    timeout = interval
                self._wake.wait(timeout)
                self._wake.clear()
                if self._stop.is_set():
                    break
                try:
                    self.tick()
                except Exception:  # noqa: BLE001 - keep the scheduler alive
                    pass

        self._thread = threading.Thread(target=loop, name="workflow-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=3)
            self._thread = None
