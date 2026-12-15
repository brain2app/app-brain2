"""Run in terminal (terminal.run DO node, and the older repo.command): node rules, fake terminals (code, output,
folder, variables, timeout, stop, turns), the legacy mapping and real shells end to end."""

import os
import subprocess
import threading
import time
from concurrent.futures import Future
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.workflows import runterm as R
from brain2.workflows import service as W


# ---------------------------------------------------------------------------- node rules
def test_registry():
    assert W.category("terminal.run") == "do" and "terminal.run" not in W.RESERVED_TYPES
    assert W.category("repo.command") == "do"


def test_normalize_fills_defaults_and_validates():
    d = R.normalize({})
    assert d == {"command": "", "folder": None, "terminal": "shared", "timeout_min": 10, "fail_on_nonzero": True}
    d = R.normalize({"command": "ls", "folder": {"kind": "repo", "id": "r1", "x": 1}, "terminal": "repo",
                     "timeout_min": "30", "fail_on_nonzero": False})
    assert d["folder"] == {"kind": "repo", "id": "r1"} and d["terminal"] == "repo"
    assert d["timeout_min"] == 30 and d["fail_on_nonzero"] is False
    assert R.normalize({"folder": {"kind": "path", "path": "  ~/x "}})["folder"] == {"kind": "path", "path": "~/x"}
    assert R.normalize({"folder": {"kind": "path", "path": ""}})["folder"] is None
    # the repo's terminal needs a repo folder
    assert R.normalize({"terminal": "repo", "folder": {"kind": "vault", "id": "v"}})["terminal"] == "shared"
    for bad in ({"command": 3}, {"folder": {"kind": "disk", "id": "x"}}, {"terminal": "tab"}, {"timeout_min": 0},
                {"timeout_min": 1441}, {"timeout_min": "soon"}, {"fail_on_nonzero": "yes"}, {"command": "x" * 20001}):
        with pytest.raises(R.RunTerminalError):
            R.normalize(dict(bad))


def test_check_keeps_older_repo_command_untouched():
    old = {"repo_id": "r1", "command": "git status"}
    assert R.is_legacy("repo.command", old) and not R.is_legacy("terminal.run", old)
    assert R.check("repo.command", dict(old)) == old
    edited = R.check("repo.command", {"repo_id": "old", "command": "ls", "folder": {"kind": "repo", "id": "r2"}})
    assert edited["repo_id"] == "r2" and edited["terminal"] == "shared"  # repo_id follows the folder
    assert R.legacy_view(old) == {"command": "git status", "folder": {"kind": "repo", "id": "r1"}, "terminal": "repo",
                                  "timeout_min": 10, "fail_on_nonzero": True}


def test_clean_output_and_cap():
    raw = "\x1b[32m$\x1b[0m pwd ; b2done ab12 $?\r\n/home/me\r\n\r\n"
    assert R.clean_output(raw, "ab12") == "/home/me"
    assert R.clean_output("just text\n\n", None) == "just text"
    assert R.clean_output("ls ; b2done zz $?", "zz") == ""
    # without a job id (older repo commands): the last echoed line goes, the keypad switch too
    legacy = "ggit status ; b2done 6753fbf3 $?git status ; b2done 6753fbf3 $?\x1b>\n M a.txt\n"
    assert R.clean_output(legacy, None) == " M a.txt"
    capped = R.cap("x" * 50 + "END", 10)
    assert capped.endswith("xxxxxxxEND") and capped.startswith("[… 43 earlier characters left out]")
    assert R.cap("short") == "short"


def test_clean_output_strips_echo_marker_and_control_sequences():
    """Regression: zsh redraws the typed line (backspaces), echoes it twice and switches the keypad mode."""
    raw = "e\x08echo hello ; b2done 87cadef3 $?echo hello ; b2done 87cadef3 $?\x1b>\nhello\n"
    assert R.clean_output(raw, "87cadef3") == "hello"
    assert R.clean_output(raw, None) == "hello"
    assert R.clean_output(raw, "ffffffff") == "hello"  # an id that isn't there: the last echoed line goes
    # colors, cursor moves, charset switches, bells and carriage returns inside the output are dropped too
    raw = ("\x1b[?2004l\r\x1b[1mls\x1b[0m ; b2done ab12cd34 $?\x1b[K\r\r\n\x1b(B\x1b[32ma.md\x1b[0m\r\n"
           "b.md\x07\r\nab\x08c\r\n\r\n")
    out = R.clean_output(raw, "ab12cd34")
    assert out == "a.md\nb.md\nac"
    assert not any(ord(c) < 32 and c not in "\n\t" for c in out) and "b2done" not in out
    # output that is only the echoed line is empty; text without an echo is kept as is
    assert R.clean_output("pwd ; b2done 1a2b $?\r\n", "1a2b") == ""
    assert R.clean_output("ran git status -s", None) == "ran git status -s"


def test_resolve_path(tmp_path):
    assert R.resolve_path(str(tmp_path)) == tmp_path
    with pytest.raises(R.RunTerminalError, match="full folder path"):
        R.resolve_path("relative/dir")
    with pytest.raises(R.RunTerminalError, match="doesn't exist"):
        R.resolve_path(str(tmp_path / "nope"))


# ---------------------------------------------------------------------------- fake terminals
class FakeTerm:
    def __init__(self, terms, key, cwd, title):
        self.terms, self.key, self.cwd, self.title = terms, key, cwd, title
        self.id = f"t{len(terms.made)}"
        self.flavor = "posix"
        self.written = []
        self.running = 0

    def run(self, cmd, cwd=None, env=None):
        job = type("Job", (), {})()
        job.id = f"j{len(self.terms.commands)}"
        job.future = Future()
        self.terms.commands.append({"cmd": cmd, "cwd": cwd, "env": env, "term": self.id, "key": self.key})
        behave = self.terms.behave(cmd)
        if behave is None:  # never finishes by itself (interrupted by Ctrl+C)
            self.pending = job
            return job
        code, out, delay = behave
        self.running += 1
        self.terms.max_running = max(self.terms.max_running, self.running)

        def finish():
            time.sleep(delay)
            self.running -= 1
            job.future.set_result({"code": code, "output": f"{cmd} ; b2done {job.id} $?\n{out}\n"})
        threading.Thread(target=finish, daemon=True).start()
        return job

    def write(self, data):
        self.written.append(data)
        if data == "\x03" and getattr(self, "pending", None) and not self.pending.future.done():
            self.pending.future.set_result({"code": 130, "output": "^C"})

    def output_since(self, job):
        return f"x ; b2done {job.id} $?\nworking...\n"


class FakeTerms:
    def __init__(self):
        self.made = {}
        self.commands = []
        self.max_running = 0
        self.behave = lambda cmd: (0, f"out of {cmd}", 0)

    def create(self, cwd=None, title=None, key=None):
        if key in self.made:
            return self.made[key]
        t = FakeTerm(self, key, cwd, title)
        self.made[key] = t
        return t


class FakeRepos:
    def __init__(self, path):
        self.calls = []
        self._path = path
        self.events = []
        self.terms = None

    def run_in_repo(self, repo_id, command, wait=True, env=None, timeout=None, stop=None):
        self.calls.append({"repo_id": repo_id, "command": command, "env": env})
        return {"code": 0, "output": f"ran {command}"}

    def path(self, repo_id):
        if repo_id != "r1":
            e = Exception("Repo not found")
            e.status = 404
            raise e
        return self._path

    def name(self, repo_id):
        return "site"

    def terminal_for(self, repo_id, cwd, title):
        return self.terms.create(cwd=cwd, title=title, key=f"repo:{repo_id}")

    def publish(self, ev):
        self.events.append(ev)


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    repo = tmp_path / "repo"
    repo.mkdir()
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.terms = c.wf.terminals = FakeTerms()
        c.repos = c.wf.repos = FakeRepos(repo)
        c.repos.terms = c.terms
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root, c.repo_path, c.tmp = root, repo, tmp_path
        yield c


def flow(env, data, then=None, type_="terminal.run", name="Terminal"):
    nodes = [{"id": "t", "type": "trigger.manual"}, {"id": "rt", "type": type_, "data": data}]
    edges = [{"source": "t", "target": "rt"}]
    if then:
        nodes.append({"id": "w", "type": "vault.write", "data": {"vault_id": env.vault["id"], "path": "Out.md",
                                                                 "mode": "overwrite", "content": then}})
        edges.append({"source": "rt", "target": "w"})
    r = env.post("/api/workflows", json={"name": name, "nodes": nodes, "edges": edges})
    assert r.status_code == 201, r.text
    return r.json()


def get_run(env, wid, rid):
    return next((r for r in env.wf.runs(wid) if r["id"] == rid), {"status": "running"})


def step(run, nid="rt"):
    return next(s for s in run["steps"] if s["node_id"] == nid)


def test_runs_in_the_vault_folder_and_output_flows_on(env):
    wf = flow(env, {"title": "List", "command": "ls {{input}}", "folder": {"kind": "vault", "id": env.vault["id"]}},
              then="{{input}} / code={{node.rt.code}} / {{node.\"List\".code}}")
    run = env.wf.start(wf["id"], payload="-la", wait=True)
    assert run["status"] == "done", run
    cmd = env.terms.commands[0]
    assert cmd["cmd"] == "ls -la" and cmd["cwd"] == str(env.root) and cmd["key"] == f"wf:{wf['id']}"
    assert env.terms.made[f"wf:{wf['id']}"].title == "Workflow · Terminal"
    s = step(run)
    assert s["output"] == "out of ls -la"  # the echoed command line is left out
    assert s["code"] == "0" and s["folder"] == str(env.root) and s["terminal_id"] == "t0" and s["command"] == "ls -la"
    assert (env.root / "Out.md").read_text() == "out of ls -la / code=0 / 0"
    # the shared terminal is reused by the next run
    env.wf.start(wf["id"], payload="-a", wait=True)
    assert len(env.terms.made) == 1 and env.terms.commands[1]["term"] == "t0"


def test_folders_home_repo_and_path(env):
    wf = flow(env, {"command": "pwd"})
    assert env.wf.start(wf["id"], wait=True)["status"] == "done"
    assert env.terms.commands[-1]["cwd"] == str(Path.home())
    wf = flow(env, {"command": "pwd", "folder": {"kind": "repo", "id": "r1"}})
    assert env.wf.start(wf["id"], wait=True)["status"] == "done"
    assert env.terms.commands[-1]["cwd"] == str(env.repo_path)
    env.wf.variables.set("SUB", "notes")
    wf = flow(env, {"command": "pwd", "folder": {"kind": "path", "path": str(env.tmp) + "/{{var.SUB}}"}})
    assert env.wf.start(wf["id"], wait=True)["status"] == "done"
    assert env.terms.commands[-1]["cwd"] == str(env.root)
    # a missing folder / repo / vault fails clearly, before anything is typed
    n = len(env.terms.commands)
    for folder, msg in (({"kind": "path", "path": str(env.tmp / "nope")}, "doesn't exist"),
                        ({"kind": "path", "path": "rel/dir"}, "full folder path"),
                        ({"kind": "repo", "id": "gone"}, "repo picked as the folder doesn't exist"),
                        ({"kind": "vault", "id": "gone"}, "vault picked as the folder doesn't exist")):
        wf = flow(env, {"title": "Go", "command": "pwd", "folder": folder})
        run = env.wf.start(wf["id"], wait=True)
        assert run["status"] == "error" and msg in step(run)["error"] and step(run)["error"].startswith("Go: "), run
    assert len(env.terms.commands) == n


def test_new_and_repo_terminals(env):
    wf = flow(env, {"title": "Build", "command": "make", "terminal": "new"})
    r1 = env.wf.start(wf["id"], wait=True)
    r2 = env.wf.start(wf["id"], wait=True)
    keys = [c["key"] for c in env.terms.commands]
    assert keys == [f"wf:{wf['id']}:{r1['id']}:rt", f"wf:{wf['id']}:{r2['id']}:rt"]
    assert env.terms.made[keys[0]].title == "Build · Terminal"
    wf = flow(env, {"command": "git status", "folder": {"kind": "repo", "id": "r1"}, "terminal": "repo"})
    assert env.wf.start(wf["id"], wait=True)["status"] == "done"
    assert env.terms.commands[-1]["key"] == "repo:r1" and env.terms.made["repo:r1"].title == "site"
    assert {"type": "repo.changed", "repo_id": "r1"} in env.repos.events


def test_nonzero_exit_fails_unless_disabled(env):
    env.terms.behave = lambda cmd: (3, "line 1\nboom", 0)
    wf = flow(env, {"title": "Check", "command": "false"}, then="{{input}} {{node.rt.code}}")
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error"
    assert step(run)["error"] == "Check: The command stopped with exit code 3. Last lines of its output:\nline 1\nboom"
    assert not (env.root / "Out.md").exists()
    env.terms.behave = lambda cmd: (1, "", 0)
    run = env.wf.start(wf["id"], wait=True)
    assert step(run)["error"] == "Check: The command stopped with exit code 1 (it printed nothing)"
    env.terms.behave = lambda cmd: (3, "boom", 0)
    wf = flow(env, {"command": "false", "fail_on_nonzero": False}, then="{{input}} {{node.rt.code}}")
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "done" and step(run)["code"] == "3"
    assert (env.root / "Out.md").read_text() == "boom 3"


def test_variables_are_exported_and_empty_command_fails(env):
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "sv", "type": "op.set_var", "data": {"name": "FOO", "value": "bar", "scope": "run"}},
             {"id": "rt", "type": "terminal.run", "data": {"command": "echo $FOO"}}]
    wf = env.post("/api/workflows", json={"name": "Vars", "nodes": nodes,
                                          "edges": [{"source": "t", "target": "sv"}, {"source": "sv", "target": "rt"}]}).json()
    assert env.wf.start(wf["id"], wait=True)["status"] == "done"
    assert env.terms.commands[-1]["env"] == {"FOO": "bar"}
    wf = flow(env, {"command": "  {{nothing_here_is_empty}}".replace("{{nothing_here_is_empty}}", "")})
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error" and step(run)["error"] == "Run in terminal: Type the command to run"


def test_timeout_interrupts_the_command(env, monkeypatch):
    monkeypatch.setattr(R, "SECONDS_PER_MINUTE", 0.2)
    env.terms.behave = lambda cmd: None  # runs until interrupted
    wf = flow(env, {"title": "Slow", "command": "sleep 99", "timeout_min": 1})
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error"
    err = step(run)["error"]
    assert err.startswith("Slow: The command did not finish within 1 second (the timeout) and was interrupted")
    assert err.endswith("working...")
    assert "\x03" in env.terms.made[f"wf:{wf['id']}"].written


def test_stop_interrupts_the_command(env):
    env.terms.behave = lambda cmd: None
    wf = flow(env, {"command": "sleep 99"})
    run = env.wf.start(wf["id"])
    deadline = time.monotonic() + 5
    while not env.terms.commands and time.monotonic() < deadline:
        time.sleep(0.02)
    env.wf.request_stop(wf["id"], run["id"])
    deadline = time.monotonic() + 10
    while get_run(env, wf["id"], run["id"])["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.05)
    done = get_run(env, wf["id"], run["id"])
    assert done["status"] == "stopped" and step(done)["status"] == "skipped"
    assert "\x03" in env.terms.made[f"wf:{wf['id']}"].written


def test_steps_on_one_terminal_take_turns(env):
    env.terms.behave = lambda cmd: (0, "ok", 0.15)
    nodes = [{"id": "t", "type": "trigger.manual"},
             {"id": "a", "type": "terminal.run", "data": {"command": "one"}},
             {"id": "b", "type": "terminal.run", "data": {"command": "two"}}]
    wf = env.post("/api/workflows", json={"name": "Turns", "nodes": nodes,
                                          "edges": [{"source": "t", "target": "a"}, {"source": "t", "target": "b"}]}).json()
    runs = [env.wf.start(wf["id"]) for _ in range(2)]
    deadline = time.monotonic() + 10
    while any(get_run(env, wf["id"], r["id"])["status"] == "running" for r in runs) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert len(env.terms.commands) == 4 and env.terms.max_running == 1


def test_legacy_repo_command_runs_as_before(env):
    wf = flow(env, {"repo_id": "r1", "command": "git status {{input}}"}, type_="repo.command", then="{{input}}")
    stored = env.get(f"/api/workflows/{wf['id']}").json()
    assert stored["nodes"][1]["data"] == {"repo_id": "r1", "command": "git status {{input}}"}  # saved untouched
    run = env.wf.start(wf["id"], payload="-s", wait=True)
    assert run["status"] == "done"
    assert env.repos.calls == [{"repo_id": "r1", "command": "git status -s", "env": None}]
    assert step(run)["output"] == "ran git status -s" and step(run)["code"] == "0"
    assert (env.root / "Out.md").read_text() == "ran git status -s"
    assert env.terms.commands == []
    # once edited in the new inspector it runs like terminal.run (in the repo's terminal when asked)
    nodes = stored["nodes"]
    nodes[1]["data"] = {**nodes[1]["data"], "folder": {"kind": "repo", "id": "r1"}, "terminal": "repo"}
    env.patch(f"/api/workflows/{wf['id']}", json={"nodes": nodes, "edges": stored["edges"]})
    run = env.wf.start(wf["id"], payload="-b", wait=True)
    assert run["status"] == "done" and env.terms.commands[-1]["key"] == "repo:r1"
    assert env.terms.commands[-1]["cmd"] == "git status -b" and len(env.repos.calls) == 1


def test_invalid_data_is_rejected_on_save(env):
    r = env.post("/api/workflows", json={"name": "Bad", "nodes": [
        {"id": "x", "type": "terminal.run", "data": {"title": "Go", "terminal": "tab"}}]})
    assert r.status_code == 400 and r.json()["detail"].startswith("Go: ")


# ---------------------------------------------------------------------------- real shells
@pytest.fixture
def real(tmp_path, monkeypatch):
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    (root / "Sub").mkdir(parents=True)
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    with TestClient(app) as c:
        c.app_ = app
        c.wf = app.state.workflows
        c.terms = app.state.terminals
        c.terms.shell = [os.environ.get("B2_TEST_SH", "/bin/sh")]
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.repo = app.state.repos.register(str(repo))
        c.root = root
        yield c
        c.terms.close_all()


def test_e2e_pwd_in_a_vault_folder(real):
    wf = flow(real, {"command": "pwd", "folder": {"kind": "vault", "id": real.vault["id"]}}, then="at {{input}}")
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    out = step(run)["output"]
    assert os.path.realpath(out) == os.path.realpath(real.root), out  # only the command's own output
    assert (real.root / "Out.md").read_text() == f"at {out}"
    term = real.terms.by_key(f"wf:{wf['id']}")
    assert term and step(run)["terminal_id"] == term.id


def test_e2e_exit_code_and_variables(real):
    real.wf.variables.set("GREETING", "hi there")
    wf = flow(real, {"command": 'echo "$GREETING"; exit_code() { return 4; }; exit_code', "fail_on_nonzero": False},
              then="{{input}}|{{node.rt.code}}")
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert (real.root / "Out.md").read_text() == "hi there|4"


def test_e2e_legacy_repo_command_and_string_command(real):
    """repo.command from before wave 4 still runs in the repo's terminal; run_in_repo takes a command string."""
    wf = flow(real, {"repo_id": real.repo["id"], "command": "git rev-parse --is-inside-work-tree"}, type_="repo.command")
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert step(run)["output"] == "true"  # only the command's own output
    res = real.app_.state.repos.run_in_repo(real.repo["id"], "echo one two")
    assert res["code"] == 0 and "one two" in res["output"]


@pytest.mark.skipif(not Path("/bin/zsh").exists(), reason="needs zsh")
def test_e2e_zsh_output_is_clean(real, tmp_path):
    """In zsh (the default macOS shell, whose line editor redraws and echoes the typed line) the step output of
    terminal.run and of the older repo.command is only what the command printed."""
    real.terms.shell = ["/bin/zsh", "-f"]
    wf = flow(real, {"command": "echo hello", "folder": {"kind": "vault", "id": real.vault["id"]}},
              then="got {{input}}")
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert step(run)["output"] == "hello"
    assert (real.root / "Out.md").read_text() == "got hello"
    wf = flow(real, {"repo_id": real.repo["id"], "command": "echo hello; echo world"}, type_="repo.command")
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert step(run)["output"] == "hello\nworld"


def test_clean_output_keeps_marker_like_text_and_unicode_printed_by_the_command():
    """QA: a command that itself prints "b2done <hex> 0" keeps that line (only the echoed job line goes), and
    non-ASCII output and the prompt redraw after the marker don't leak in."""
    raw = ("echo x; echo 'b2done deadbeef 0' ; b2done 5a5a5a5a $?\r\n"
           "x\r\nb2done deadbeef 0\r\nhéllo — ✓ 日本\r\n")
    assert R.clean_output(raw, "5a5a5a5a") == "x\nb2done deadbeef 0\nhéllo — ✓ 日本"
    # a long command wrapped by the line editor (carriage returns / erase-line in the echo) still goes away
    cmd = "echo " + "y" * 120
    raw = cmd[:60] + "\r\x1b[K" + cmd[60:] + " ; b2done 0f0f0f0f $?\r\n" + "y" * 120 + "\r\n"
    assert R.clean_output(raw, "0f0f0f0f") == "y" * 120


def test_e2e_legacy_repo_command_never_hangs(real, monkeypatch):
    """An older repo.command whose command never ends (a pager, a prompt) is interrupted when the run is stopped,
    and at the timeout; the workflow is free again afterwards."""
    wf = flow(real, {"repo_id": real.repo["id"], "command": "sleep 300"}, type_="repo.command")
    run = real.wf.start(wf["id"])
    time.sleep(1.5)
    real.wf.request_stop(wf["id"], run["id"])
    deadline = time.monotonic() + 20
    while get_run(real, wf["id"], run["id"])["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.1)
    assert get_run(real, wf["id"], run["id"])["status"] == "stopped"
    monkeypatch.setattr(R, "SECONDS_PER_MINUTE", 0.15)  # the 10 min timeout becomes 1.5 s
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "error"
    assert "did not finish within" in step(run)["error"]
