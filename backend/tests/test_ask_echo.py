"""Ask an echo (``agent`` DO node): node rules, API and terminal echoes, the per-terminal-echo queue and timeouts."""

import json
import re
import shlex
import threading
import time
from concurrent.futures import Future
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from brain2.accounts.secrets import MemorySecrets
from brain2.api.app import create_app
from brain2.config import load_config
from brain2.echoes import service as E
from brain2.workflows import askecho as A


# ---------------------------------------------------------------------------- node rules
def test_normalize_fills_defaults_and_validates():
    d = A.normalize({"echo_id": "e1"})
    assert d == {"echo_id": "e1", "prompt": "{{input}}", "folder": None, "timeout_min": 60, "output": "full"}
    d = A.normalize({"echo_id": "e1", "prompt": "Go", "folder": {"kind": "repo", "id": "r1", "junk": 1},
                     "timeout_min": "30", "output": "last"})
    assert d["folder"] == {"kind": "repo", "id": "r1"} and d["timeout_min"] == 30 and d["output"] == "last"
    assert A.normalize({"folder": {"kind": "vault", "id": ""}})["folder"] is None
    for bad in ({"timeout_min": 0}, {"timeout_min": 1441}, {"timeout_min": "soon"}, {"timeout_min": True},
                {"output": "some"}, {"folder": {"kind": "disk", "id": "x"}}, {"echo_id": 5}, {"prompt": 3}):
        with pytest.raises(A.AskEchoError):
            A.normalize(dict(bad))


def test_check_keeps_older_nodes_untouched():
    old = {"echo_id": "e1", "prompt": "Hi", "folder": {}}
    assert A.check(dict(old)) == old  # nothing added, nothing rewritten
    assert A.check({"echo_id": "e1", "timeout_min": "15"})["timeout_min"] == 15
    with pytest.raises(A.AskEchoError):
        A.check({"output": "nope"})


def test_tail_last_message_and_messages():
    text = "\x1b[31mstart\x1b[0m\n" + "\n".join(f"line {i}" for i in range(50)) + "\n\n"
    t = A.tail(text)
    assert t.splitlines()[0] == "line 30" and t.splitlines()[-1] == "line 49" and "\x1b" not in t
    assert A.tail("x" * 5000, chars=100).startswith("…") and len(A.tail("x" * 5000, chars=100)) == 100
    assert A.last_message("tool: read a.md\n\nthinking…\n\nThe answer\nis 42\n\n") == "The answer\nis 42"
    assert A.last_message("") == ""
    assert A.duration(30) == "30 seconds" and A.duration(60) == "1 minute" and A.duration(7200) == "2 hours"
    msg = A.exit_error("Ask Ada", "Ada", 2, "a\nb\nboom")
    assert msg.startswith("Ask Ada: Ada stopped with exit code 2") and msg.endswith("a\nb\nboom")
    assert "printed nothing" in A.exit_error("S", "Ada", 1, "")
    ctx = A.context_text("Daily", "Summarize", folder="/v")
    assert "“Summarize”" in ctx and "“Daily”" in ctx and "/v" in ctx and ctx.endswith("passed to the next step.")


# ---------------------------------------------------------------------------- fake terminals
class FakeTerm:
    """A terminal that "runs" an agent command: writes what the agent prints into the tee file after ``delay``."""

    def __init__(self, terms, key):
        self.terms = terms
        self.id = f"t-{key}"
        self.key = key
        self.flavor = "posix"
        self.written = []

    def run(self, cmd, cwd=None, env=None):
        job = type("Job", (), {})()
        job.id = f"j{len(self.terms.commands)}"
        job.future = Future()
        script = Path(shlex.split(cmd)[1]).read_text()  # sh <run.sh>
        self.terms.commands.append({"cmd": cmd, "script": script, "cwd": cwd, "env": env, "at": time.monotonic()})
        cmd = script
        tee = re.search(r"tee (\S+) < ", cmd).group(1)
        last = re.search(r"--output-last-message (\S+)", cmd)
        prompt = re.search(r'"\$\(cat (\S+)\)"', cmd).group(1)
        behave = self.terms.script

        def work():
            with self.terms.lock:
                self.terms.active += 1
                self.terms.max_active = max(self.terms.max_active, self.terms.active)
            out, code, delay = behave(Path(shlex.split(prompt)[0]).read_text())
            if delay is None:  # hangs until interrupted
                self.terms.hung.append(job)
                with self.terms.lock:
                    self.terms.active -= 1
                return
            time.sleep(delay)
            Path(shlex.split(tee)[0]).write_text(out)
            if last:
                Path(shlex.split(last.group(1))[0]).write_text("LAST FROM CODEX")
            with self.terms.lock:
                self.terms.active -= 1
            job.future.set_result({"code": code, "output": out})

        threading.Thread(target=work, daemon=True).start()
        return job

    def write(self, data):
        self.written.append(data)
        if data == "\x03":
            for job in self.terms.hung:
                if not job.future.done():
                    job.future.set_result({"code": 130, "output": "^C"})


class FakeTerms:
    def __init__(self, script=None):
        self.terms = {}
        self.commands = []
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0
        self.hung = []
        self.script = script or (lambda prompt: (f"done: {prompt.strip().splitlines()[-1]}", 0, 0.05))

    def create(self, cwd=None, title=None, key=None):
        return self.terms.setdefault(key, FakeTerm(self, key))

    def get(self, tid):
        return next(t for t in self.terms.values() if t.id == tid)


def make_echo(svc, cli="claude", name="Coder"):
    return svc.create({"name": name, "kind": "terminal", "cli": cli})


@pytest.fixture
def svc(tmp_path, monkeypatch):
    monkeypatch.setattr(E, "which", lambda program: f"/usr/bin/{program}")
    return E.EchoService(tmp_path, FakeTerms(), MemorySecrets())


def test_terminal_echo_returns_its_output(svc):
    e = make_echo(svc)
    res = svc.run(e["id"], "Write a haiku", wait=True, timeout=5, env={"WHO": "team"})
    assert res["code"] == 0 and res["output"] == "done: Write a haiku"
    # posix: the variables are exported inside the wrapper (after its Ctrl+C trap), not by ``Terminal.run``.
    assert svc.terms.commands[0]["env"] is None and "\nexport WHO=team\n" in svc.terms.commands[0]["script"]


def test_last_message_per_agent(svc):
    svc.terms.script = lambda prompt: ("reading files…\n\nThe answer", 0, 0.01)
    claude, opencode, codex = make_echo(svc), make_echo(svc, "opencode", "OC"), make_echo(svc, "codex", "CX")
    # Claude Code prints only its last message: the whole output is kept.
    assert svc.run(claude["id"], "x", wait=True, timeout=5, last=True)["output"] == "reading files…\n\nThe answer"
    assert svc.run(opencode["id"], "x", wait=True, timeout=5, last=True)["output"] == "The answer"
    assert svc.run(opencode["id"], "x", wait=True, timeout=5)["output"] == "reading files…\n\nThe answer"
    assert svc.run(codex["id"], "x", wait=True, timeout=5, last=True)["output"] == "LAST FROM CODEX"
    assert "--output-last-message" in svc.terms.commands[-1]["script"]


def test_runs_on_the_same_terminal_echo_are_serialised(svc):
    e, other = make_echo(svc), make_echo(svc, name="Other")
    svc.terms.script = lambda prompt: (prompt.strip().splitlines()[-1], 0, 0.3)
    results = {}

    def ask(name, echo_id):
        results[name] = svc.run(echo_id, name, wait=True, timeout=10)

    threads = [threading.Thread(target=ask, args=(n, e["id"])) for n in ("one", "two", "three")]
    for t in threads:
        t.start()
        time.sleep(0.02)
    deadline = time.monotonic() + 2
    while svc.queued(e["id"]) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert svc.busy(e["id"]) and svc.queued(e["id"]) == 2
    for t in threads:
        t.join(5)
    assert {k: v["output"] for k, v in results.items()} == {"one": "one", "two": "two", "three": "three"}
    assert svc.terms.max_active == 1  # never two commands typed into the busy terminal
    starts = [c["at"] for c in svc.terms.commands]
    assert all(b - a >= 0.25 for a, b in zip(starts, starts[1:]))
    assert not svc.busy(e["id"]) and svc.queued(e["id"]) == 0
    # Another echo has its own terminal and its own queue.
    svc.terms.max_active = 0
    t1 = threading.Thread(target=ask, args=("a", e["id"]))
    t2 = threading.Thread(target=ask, args=("b", other["id"]))
    t1.start(), t2.start(), t1.join(5), t2.join(5)
    assert svc.terms.max_active == 2


def test_interrupt_ends_a_job_whose_end_is_never_reported(svc):
    """The shell dropped the line (or the agent ignores Ctrl+C): Ctrl+C twice, then the job is ended here."""
    term = svc.terms.create(key="echo:x")
    job = type("Job", (), {"future": Future()})()
    started = time.monotonic()
    svc._interrupt(term.id, job, grace=0.3)
    assert job.future.result(timeout=0)["code"] == 130 and time.monotonic() - started < 2
    assert term.written == ["\x03", "\x03"]
    done = type("Job", (), {"future": Future()})()
    done.future.set_result({"code": 130, "output": ""})
    svc._interrupt(term.id, done, grace=0.3)  # it stopped at the first Ctrl+C: asked once
    assert term.written == ["\x03"] * 3


def test_terminal_echo_timeout_interrupts_and_frees_the_queue(svc):
    e = make_echo(svc)
    svc.terms.script = lambda prompt: ("", 0, None) if "hang" in prompt else ("fine", 0, 0.01)
    with pytest.raises(E.EchoTimeout) as err:
        svc.run(e["id"], "hang", wait=True, timeout=0.3)
    assert "did not finish within 1 second (the timeout)" in str(err.value) and "interrupted" in str(err.value)
    assert svc.terms.terms[f"echo:{e['id']}"].written == ["\x03"]  # Ctrl+C
    assert svc.run(e["id"], "next", wait=True, timeout=5)["output"] == "fine"  # the queue is free again


def test_queued_run_times_out_waiting_for_its_turn(svc):
    e = make_echo(svc)
    svc.terms.script = lambda prompt: ("slow", 0, 1.0)
    t = threading.Thread(target=lambda: svc.run(e["id"], "first", wait=True, timeout=5))
    t.start()
    time.sleep(0.1)
    with pytest.raises(E.EchoTimeout) as err:
        svc.run(e["id"], "second", wait=True, timeout=0.2)
    assert "busy with another run" in str(err.value)
    t.join(5)
    assert len(svc.terms.commands) == 1  # the second run never typed anything


def test_run_without_wait_is_queued_when_busy(svc):
    e = make_echo(svc)
    svc.terms.script = lambda prompt: ("ok", 0, 0.3)
    first = svc.run(e["id"], "first")
    assert first["job_id"] and not first.get("queued")
    second = svc.run(e["id"], "second")
    assert second["queued"] and second["terminal_id"] == first["terminal_id"] and second["job_id"] is None
    assert len(svc.terms.commands) == 1
    deadline = time.monotonic() + 3
    while len(svc.terms.commands) < 2 and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(svc.terms.commands) == 2 and svc.terms.max_active == 1


def test_api_echo_timeout(tmp_path):
    seen = {}

    def slow(request):
        seen["timeout"] = request.extensions.get("timeout")
        raise httpx.ReadTimeout("slow", request=request)

    svc = E.EchoService(tmp_path, None, MemorySecrets(), http=lambda: httpx.Client(transport=httpx.MockTransport(slow)))
    e = svc.create({"name": "Api", "kind": "api", "base_url": "https://x.test/v1", "model": "m"})
    with pytest.raises(E.EchoTimeout) as err:
        svc.run(e["id"], "hi", wait=True, timeout=120)
    assert "Api did not answer within 2 minutes (the timeout)" in str(err.value)
    assert seen["timeout"]["read"] == 120


# ---------------------------------------------------------------------------- the workflow step
def stub_api(request: httpx.Request) -> httpx.Response:
    """A local OpenAI-compatible stub: answers with the prompt it got, upper-cased, plus the system prompt's size."""
    body = json.loads(request.content)
    system, user = body["messages"][0]["content"], body["messages"][1]["content"]
    stub_api.last_system = system
    return httpx.Response(200, json={"choices": [{"message": {"content": f"ANSWER: {user.upper()}"}}]})


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(E, "which", lambda program: f"/usr/bin/{program}")
    http = lambda: httpx.Client(transport=httpx.MockTransport(stub_api))  # noqa: E731
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False, secret_store=MemorySecrets(), http=http)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.wf = app.state.workflows
        c.echoes = app.state.echoes
        c.echoes.terms = FakeTerms()
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        yield c


def ask_flow(env, echo_id, name="Ask", **data):
    vid = env.vault["id"]
    return env.post("/api/workflows", json={"name": name, "nodes": [
        {"id": "t1", "type": "trigger.manual"},
        {"id": "a1", "type": "agent", "data": {"echo_id": echo_id, "prompt": "Summarize {{input}}", "title": "Ask Ada", **data}},
        {"id": "w1", "type": "vault.write", "data": {"vault_id": vid, "folder": "", "name": f"{name} out",
                                                     "content": "{{input}}", "if_exists": "overwrite"}},
    ], "edges": [{"source": "t1", "target": "a1"}, {"source": "a1", "target": "w1"}]}).json()


def test_api_echo_output_goes_into_the_next_node(env):
    e = env.post("/api/echoes", json={"name": "Ada", "kind": "api", "base_url": "http://127.0.0.1:1/v1", "model": "m"}).json()
    wf = ask_flow(env, e["id"], output="last", timeout_min=5)
    assert wf["nodes"][1]["data"]["timeout_min"] == 5
    run = env.wf.start(wf["id"], payload="the news", wait=True)
    assert run["status"] == "done", run
    step = run["steps"][1]
    assert step["output"] == "ANSWER: SUMMARIZE THE NEWS"
    assert step["echo"] == "Ada" and step["echo_kind"] == "api" and step["echo_id"] == e["id"]
    assert (env.root / "Ask out.md").read_text() == "ANSWER: SUMMARIZE THE NEWS"
    assert "step “Ask Ada” of the BRAIN2 workflow “Ask”" in stub_api.last_system


def test_terminal_echo_output_goes_into_the_next_node(env):
    e = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude"}).json()
    wf = ask_flow(env, e["id"], folder={"kind": "vault", "id": env.vault["id"]})
    run = env.wf.start(wf["id"], payload="the repo", wait=True)
    assert run["status"] == "done", run
    assert run["steps"][1]["output"] == "done: Summarize the repo"
    assert run["steps"][1]["echo_kind"] == "terminal" and run["steps"][1]["terminal_id"]
    assert (env.root / "Ask out.md").read_text() == "done: Summarize the repo"
    assert env.echoes.terms.commands[0]["cwd"] == str(env.root)


def test_two_workflows_asking_the_same_terminal_echo_run_one_after_the_other(env):
    e = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude"}).json()
    env.echoes.terms.script = lambda prompt: (prompt.strip().splitlines()[-1], 0, 0.4)
    one, two = ask_flow(env, e["id"], name="One"), ask_flow(env, e["id"], name="Two")
    env.wf.start(one["id"], payload="first")
    env.wf.start(two["id"], payload="second")
    assert env.wf.wait_idle(10)
    runs = [env.wf.runs(one["id"])[0], env.wf.runs(two["id"])[0]]
    assert [r["status"] for r in runs] == ["done", "done"]
    assert env.echoes.terms.max_active == 1
    starts = [c["at"] for c in env.echoes.terms.commands]
    assert len(starts) == 2 and abs(starts[1] - starts[0]) >= 0.35
    assert (env.root / "One out.md").read_text() == "Summarize first"
    assert (env.root / "Two out.md").read_text() == "Summarize second"


def test_timeout_is_a_clear_error(env, monkeypatch):
    monkeypatch.setattr(A, "SECONDS_PER_MINUTE", 0.3)
    e = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude"}).json()
    env.echoes.terms.script = lambda prompt: ("", 0, None)
    run = env.wf.start(ask_flow(env, e["id"], timeout_min=1)["id"], payload="x", wait=True)
    assert run["status"] == "error"
    err = run["steps"][-1]["error"]
    assert err.startswith("Ask Ada: Coder did not finish within") and "(the timeout)" in err


def test_non_zero_exit_is_an_error_with_the_tail_of_the_output(env):
    e = env.post("/api/echoes", json={"name": "Coder", "kind": "terminal", "cli": "claude"}).json()
    env.echoes.terms.script = lambda prompt: ("\n".join(f"log {i}" for i in range(40)) + "\nError: quota", 3, 0.01)
    run = env.wf.start(ask_flow(env, e["id"])["id"], payload="x", wait=True)
    assert run["status"] == "error"
    err = run["steps"][-1]["error"]
    assert err.startswith("Ask Ada: Coder stopped with exit code 3. Last lines of its output:")
    assert err.endswith("Error: quota") and "log 0\n" not in err and "log 39" in err
    assert not (env.root / "Ask out.md").exists()


def test_missing_echo_and_bad_settings(env):
    run = env.wf.start(ask_flow(env, "gone")["id"], payload="x", wait=True)
    assert run["status"] == "error" and "doesn't exist any more" in run["steps"][-1]["error"]
    bad = env.post("/api/workflows", json={"name": "Bad", "nodes": [
        {"id": "t1", "type": "trigger.manual"}, {"id": "a1", "type": "agent", "data": {"timeout_min": 0}}]})
    assert bad.status_code == 400 and "timeout" in bad.json()["detail"]


def test_older_agent_node_runs_with_the_old_defaults(env):
    calls = []

    class Fake:
        def run(self, echo_id, prompt, cwd=None, extra=None, wait=False, timeout=None, env=None):
            calls.append({"timeout": timeout, "wait": wait})
            return {"kind": "api", "output": "ok"}

    env.wf.echoes = Fake()
    wf = env.post("/api/workflows", json={"name": "Old", "nodes": [
        {"id": "t1", "type": "trigger.manual"}, {"id": "a1", "type": "agent", "data": {"echo_id": "e", "prompt": "x"}}],
        "edges": [{"source": "t1", "target": "a1"}]}).json()
    assert wf["nodes"][1]["data"] == {"echo_id": "e", "prompt": "x"}  # saved untouched
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "done" and calls == [{"timeout": 3600, "wait": True}]


# ---------------------------------------------------------------------------- real shells
FAKE_CLAUDE = """#!/bin/sh
case "$2" in
  *FAIL*) echo "tool: boom"; echo "fatal: something broke" >&2; exit 3;;
  *HANG*) trap 'echo got-sigint; exit 130' INT; sleep 30 & wait $!; echo "slept";;
esac
echo "answer: $2 $WHO"
"""


def _shell(name, *args):
    import shutil as sh

    path = sh.which(name)
    if not path:
        pytest.skip(f"{name} is not installed")
    return [path, *args]


@pytest.mark.parametrize("shell", ["sh", "bash", "zsh", "dash"])
def test_wrapper_script_keeps_the_agents_exit_code_and_stderr(tmp_path, shell):
    import subprocess

    argv = _shell(shell)
    out = tmp_path / "output.txt"
    script = tmp_path / "run.sh"
    cmd = "sh -c 'echo tool: boom; echo \"fatal: $WHO\" >&2; exit 3'"
    script.write_text(E.wrapper_script(cmd, str(out), {"WHO": "the\nte'am"}))
    res = subprocess.run([*argv, str(script)], capture_output=True, text=True, timeout=30)
    assert res.returncode == 3, res
    assert out.read_text().splitlines() == ["tool: boom", "fatal: the", "te'am"]
    assert "fatal: the" in res.stdout  # shown in the terminal too
    assert not (tmp_path / "output.txt.fifo").exists()
    script.write_text(E.wrapper_script("echo fine", str(out)))
    ok = subprocess.run([*argv, str(script)], capture_output=True, text=True, timeout=30)
    assert ok.returncode == 0 and out.read_text() == "fine\n"


def test_powershell_echo_reports_its_exit_code():
    line = E.captured_ps("claude -p x", "C:\\w\\output.txt")
    assert line.startswith("claude -p x 2>&1 | ForEach-Object") and "Tee-Object -FilePath 'C:\\w\\output.txt'" in line
    assert line.endswith("if ($LASTEXITCODE) { Write-Error \"exit code $LASTEXITCODE\" -ErrorAction SilentlyContinue }")


@pytest.mark.parametrize("shell", [("zsh", "-f", "-i"), ("bash", "--norc", "--noprofile", "-i")])
def test_real_terminal_echo_reports_failures_and_stops_on_timeout(tmp_path, monkeypatch, shell):
    from brain2.terminals import TerminalManager

    argv = _shell(*shell)
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (bindir / "claude").write_text(FAKE_CLAUDE)
    (bindir / "claude").chmod(0o755)
    monkeypatch.setattr(E, "which", lambda program: str(bindir / program))
    tm = TerminalManager(shell=argv)
    try:
        svc = E.EchoService(tmp_path / "home", tm, MemorySecrets())
        e = make_echo(svc)
        env = {"PATH": f"{bindir}:/usr/bin:/bin", "WHO": "the team"}
        ok = svc.run(e["id"], "hello", wait=True, timeout=30, env=env)
        assert ok["code"] == 0 and ok["output"] == "answer: hello the team"
        # A failing agent: its own exit code (not tee's), and its stderr is part of the output.
        bad = svc.run(e["id"], "FAIL now", wait=True, timeout=30, env=env)
        assert bad["code"] == 3 and bad["output"] == "tool: boom\nfatal: something broke"
        # Out of time: Ctrl+C stops it, the shell still reports the end (no wait for the 10 s grace),
        # even though a leftover child keeps the output open.
        started = time.monotonic()
        with pytest.raises(E.EchoTimeout) as err:
            svc.run(e["id"], "HANG", wait=True, timeout=1.5, env=env)
        assert time.monotonic() - started < 6, "the interrupted job was never reported"
        assert "got-sigint" in str(err.value)
        again = svc.run(e["id"], "after", wait=True, timeout=30, env=env)
        assert again["code"] == 0 and again["output"] == "answer: after the team"
    finally:
        tm.close_all()
