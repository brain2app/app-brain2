"""SET VARIABLE operator: run / global variables, exported into later terminal steps and new terminals."""

import json
import re
import shutil
import subprocess

import pytest
from fastapi.testclient import TestClient

from brain2.api.app import create_app
from brain2.config import load_config
from brain2.terminals import PS_ENV_SUFFIX, SUFFIX, TerminalManager, env_value, export_line, unset_line, with_env
from brain2.workflows import service as W
from brain2.workflows import setvar as V

FISH = shutil.which("fish")
TRICKY = "it's a\\b $X \"q\" `t`\nline two\t!"


# ---------------------------------------------------------------- model
def test_names():
    assert V.check_name(" FOO_1 ") == "FOO_1" and V.check_name("_X") == "_X"
    for bad, msg in [("foo", "valid"), ("1ABC", "valid"), ("A-B", "valid"), ("A B", "valid"), ("", "name"),
                     ("X" * 65, "at most"), ("PATH", "system"), ("BRAIN2_TOKEN", "system"), (3, "text")]:
        with pytest.raises(V.VarError, match=msg):
            V.check_name(bad)
    assert V.check_name("", allow_empty=True) == ""


def test_normalize_defaults_and_rejects():
    d = V.normalize({"title": "Dir"})
    assert d == {"title": "Dir", "name": "", "value": "", "scope": "global"}
    assert V.normalize(dict(d)) == d
    assert V.normalize({"name": "A", "value": "{{input}}", "scope": "run"})["scope"] == "run"
    for data, msg in [({"name": "a"}, "valid"), ({"scope": "forever"}, "Scope"), ({"value": 3}, "text"),
                      ({"value": "x" * (V.MAX_TEMPLATE + 1)}, "at most")]:
        with pytest.raises(V.VarError, match=msg):
            V.normalize(data)
    with pytest.raises(V.VarError, match="too long"):
        V.check_value("x" * (V.MAX_VALUE + 1))


def test_set_var_is_a_known_operator():
    assert W.category("op.set_var") == "operator" and "op.set_var" not in W.RESERVED_TYPES
    assert not W.is_join("op.set_var") and W.exits("op.set_var") == ["out"]


# ---------------------------------------------------------------- export lines per shell flavor
def test_export_lines_per_flavor():
    assert export_line("FOO", "bar", "posix") == "export FOO='bar'"
    assert export_line("FOO", "bar", "fish") == "set -x FOO 'bar'"
    assert export_line("FOO", "bar", "powershell") == "$env:FOO = 'bar'"
    assert export_line("FOO", "bar", "cmd") == 'set "FOO=bar"'
    assert export_line("FOO", "it's", "posix") == "export FOO='it'\"'\"'s'"
    assert export_line("FOO", "it's", "fish") == "set -x FOO 'it\\'s'"
    assert export_line("FOO", "it's", "powershell") == "$env:FOO = 'it''s'"
    # line breaks never end the typed command line
    assert env_value("a\nb", "posix") == "'a'$'\\n''b'"
    assert env_value("a\nb", "fish") == "'a'\\n'b'"
    assert env_value("a\nb", "powershell") == "('a' + [char]10 + 'b')"
    assert env_value("\nb", "powershell") == "('' + [char]10 + 'b')"
    assert env_value("", "posix") == "''"


def test_with_env_scopes_the_command():
    env = {"B": "2", "A": "1"}
    assert with_env("echo $A", env, "posix") == "(export A='1'; export B='2'; echo $A)"
    assert with_env("echo $A", env, "fish") == "begin; set -lx A '1'; set -lx B '2'; echo $A; end"
    assert with_env("echo hi", {}, "posix") == "echo hi"
    assert with_env("echo hi", {}, "powershell") == "echo hi"


def test_with_env_powershell_restores_the_session():
    """PowerShell has no subshell: the old values are saved, set, the command runs, then they are put back
    (removed when they weren't set) so a reused terminal never keeps run-scope variables."""
    out = with_env("echo $env:A", {"B": "2", "A": "1"}, "powershell")
    save = out.index("foreach ($__b2k in @('A', 'B')) { $__b2env[$__b2k] = [Environment]::GetEnvironmentVariable($__b2k) }")
    sets = out.index("$env:A = '1'; $env:B = '2'; echo $env:A; $__b2ok = $?; $__b2code = $LASTEXITCODE")
    restore = out.index("finally { foreach ($__b2k in $__b2env.Keys) { [Environment]::SetEnvironmentVariable($__b2k, $__b2env[$__b2k]) } }")
    assert save < sets < restore
    assert out.startswith("$__b2ok = $false; $__b2code = 1;") and out.endswith("$global:LASTEXITCODE = $__b2code")
    # the job reports the command's status kept before the restore, not the restore's own
    assert "$__b2ok $__b2code" in PS_ENV_SUFFIX and "$?" in SUFFIX["powershell"]


def test_unset_lines():
    assert unset_line([], "posix") == ""
    assert unset_line(["B", "A", "A"], "posix") == "unset A B"
    assert unset_line(["A"], "fish") == "set -e A 2>/dev/null"
    assert unset_line(["A", "B"], "powershell") == ("Remove-Item Env:A -ErrorAction SilentlyContinue; "
                                                    "Remove-Item Env:B -ErrorAction SilentlyContinue")


class FakePty:
    """Records what a Terminal types (no real shell)."""
    def __init__(self, *a, **k):
        self.env = a[2]
        self.written = []

    def write(self, data):
        self.written.append(data)

    def read(self, *a):
        import time
        time.sleep(3600)

    def kill(self):
        pass


@pytest.mark.parametrize("shell,expected", [
    ("pwsh", "Remove-Item Env:GONE -ErrorAction SilentlyContinue; "), ("fish", "set -e GONE 2>/dev/null; "),
    ("zsh", "unset GONE; ")])
def test_cleared_globals_are_removed_from_reused_terminals(monkeypatch, shell, expected):
    from brain2 import terminals as T

    monkeypatch.setattr(T, "_Pty", FakePty)
    store = {"GONE": "1", "KEPT": "2"}
    m = TerminalManager(shell=[f"/usr/bin/{shell}"])
    m.env_provider = lambda: dict(store)
    t = m.create(title="x")
    assert t._pty.env["GONE"] == "1"
    t._ready.set()
    t.run("echo hi")
    assert not any("GONE" in w for w in t._pty.written[1:])  # still global: nothing removed
    del store["GONE"]
    t.run("echo hi", env={"RUN": "1"})
    line = re.sub(r"^b2done [0-9a-f]{8} start; ", "", t._pty.written[-1].lstrip("\x05\x15"))  # start marker
    assert line.startswith(expected)
    t.run("echo hi")  # removed once
    assert "GONE" not in t._pty.written[-1]
    m.env_provider = lambda: 1 / 0  # unreadable store: nothing is removed
    t._spawned.add("KEPT")
    t.run("echo hi")
    assert "KEPT" not in t._pty.written[-1]
    t.close()


@pytest.mark.parametrize("sh,flavor", [("/bin/sh", "posix"), ("bash", "posix"), ("zsh", "posix"), ("fish", "fish")])
def test_values_round_trip_in_real_shells(sh, flavor):
    exe = shutil.which(sh)
    if not exe:
        pytest.skip(f"{sh} is not installed")
    value = TRICKY if sh != "/bin/sh" else "it's a \"q\" $X `t`"  # dash has no $'..' quoting
    out = subprocess.run([exe, "-c", with_env('printf %s "$FOO"', {"FOO": value}, flavor)],
                         capture_output=True, text=True, timeout=20)
    assert out.stdout == value, out.stderr


# ---------------------------------------------------------------- global store
def test_store_persists_lists_and_deletes(tmp_path):
    events = []
    s = V.VarStore(tmp_path, events.append)
    assert s.values() == {} and s.list() == []
    s.set("FOO", "bar", workflow="W", node_id="n1")
    assert V.VarStore(tmp_path).values() == {"FOO": "bar"}
    [entry] = s.list()
    assert entry["name"] == "FOO" and entry["workflow"] == "W" and entry["set_at"]
    assert s.delete("FOO") and not s.delete("FOO") and s.values() == {}
    assert events == [{"type": "workflow.vars"}] * 2
    (tmp_path / V.STORE_FILE).write_text("{broken")
    assert s.values() == {}
    (tmp_path / V.STORE_FILE).write_text(json.dumps({"vars": {"OK": "1", "bad name": "x", "N": None}}))
    assert s.values() == {"OK": "1", "N": ""}


def test_terminal_manager_spawn_env(tmp_path):
    m = TerminalManager(shell=["/bin/sh"])
    assert m.spawn_env() == {}
    m.env_provider = lambda: {"A": "1"}
    assert m.spawn_env() == {"A": "1"}
    m.env_provider = lambda: 1 / 0  # a broken store never stops a terminal
    assert m.spawn_env() == {}


# ---------------------------------------------------------------- in a workflow (fake terminal steps)
class FakeRepos:
    def __init__(self):
        self.calls = []

    def run_in_repo(self, repo_id, command, wait=True, env=None, timeout=None, stop=None):
        self.calls.append({"command": command, "env": env})
        return {"code": 0, "output": f"ran {command}"}


class FakeEchoes:
    def __init__(self):
        self.calls = []

    def run(self, echo_id, prompt, cwd=None, extra=None, wait=False, timeout=None, env=None):
        self.calls.append({"prompt": prompt, "env": env})
        return {"kind": "api", "output": "ok"}


@pytest.fixture
def env(tmp_path):
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    root = tmp_path / "notes"
    root.mkdir()
    with TestClient(app) as c:
        c.app_ = app
        c.wf = app.state.workflows
        c.wf.repos = c.repos = FakeRepos()
        c.wf.echoes = c.echoes = FakeEchoes()
        c.vault = c.post("/api/vaults", json={"name": "Notes", "path": str(root)}).json()
        c.root = root
        c.home = tmp_path / "home"
        yield c


def setvar_flow(vid, name="FOO", value="{{input}}-x", scope="run", command="echo $FOO"):
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "sv", "type": "op.set_var", "data": {"title": "Set it", "name": name, "value": value, "scope": scope}},
             {"id": "rc", "type": "repo.command", "data": {"repo_id": "r1", "command": command}},
             {"id": "ag", "type": "agent", "data": {"echo_id": "E", "prompt": "{{var.FOO}}"}},
             {"id": "w", "type": "vault.write", "data": {"vault_id": vid, "path": "Out.md", "mode": "overwrite",
                                                         "content": "{{var.FOO}} / {{input}}"}}]
    edges = [{"source": "t1", "target": "sv"}, {"source": "sv", "target": "rc"}, {"source": "rc", "target": "ag"},
             {"source": "sv", "target": "w"}]
    return {"nodes": nodes, "edges": edges}


def plain_flow(name="Later"):
    return {"name": name, "nodes": [{"id": "t1", "type": "trigger.manual"},
                                    {"id": "rc", "type": "repo.command", "data": {"repo_id": "r1", "command": "echo $FOO"}}],
            "edges": [{"source": "t1", "target": "rc"}]}


def test_run_scope_reaches_later_steps_only_in_its_run(env):
    wf = env.post("/api/workflows", json={"name": "Vars", **setvar_flow(env.vault["id"])}).json()
    run = env.wf.start(wf["id"], payload="go", wait=True)
    assert run["status"] == "done", run
    step = next(s for s in run["steps"] if s["node_id"] == "sv")
    assert step["output"] == "go" and step["variable"] == "FOO" and step["value"] == "go-x" and step["scope"] == "run"
    assert env.repos.calls == [{"command": "echo $FOO", "env": {"FOO": "go-x"}}]
    assert env.echoes.calls[0]["env"] == {"FOO": "go-x"} and env.echoes.calls[0]["prompt"].startswith("go-x")
    assert (env.root / "Out.md").read_text() == "go-x / go"  # {{var.FOO}} renders; the input passed on unchanged
    assert not (env.home / "internal-workflows" / V.STORE_FILE).exists()
    assert env.get("/api/workflows/vars").json() == {"vars": []}
    # run scope: the next run doesn't see it (no env at all: older step signatures keep working)
    later = env.post("/api/workflows", json=plain_flow()).json()
    env.wf.start(later["id"], wait=True)
    assert env.repos.calls[-1] == {"command": "echo $FOO", "env": None}


def test_global_scope_reaches_later_runs_and_can_be_cleared(env):
    wf = env.post("/api/workflows", json={"name": "G", **setvar_flow(env.vault["id"], scope="global", value="bar")}).json()
    assert next(n for n in wf["nodes"] if n["id"] == "sv")["data"]["scope"] == "global"
    env.wf.start(wf["id"], wait=True)
    stored = json.loads((env.home / "internal-workflows" / V.STORE_FILE).read_text())
    assert stored["vars"]["FOO"]["value"] == "bar" and stored["vars"]["FOO"]["workflow"] == "G"
    later = env.post("/api/workflows", json=plain_flow()).json()
    env.wf.start(later["id"], wait=True)
    assert env.repos.calls[-1]["env"] == {"FOO": "bar"}
    # the store isn't mistaken for a workflow
    assert [w["name"] for w in env.get("/api/workflows").json()] == ["G", "Later"]
    listed = env.get("/api/workflows/vars").json()["vars"]
    assert [(v["name"], v["value"], v["node_id"]) for v in listed] == [("FOO", "bar", "sv")]
    # {{var.FOO}} reads a global variable in a later run too
    tpl = {"name": "Tpl", "nodes": [{"id": "t1", "type": "trigger.manual"},
                                    {"id": "w", "type": "vault.write", "data": {"vault_id": env.vault["id"], "path": "G.md",
                                                                                "mode": "overwrite", "content": "[{{var.FOO}}]"}}],
           "edges": [{"source": "t1", "target": "w"}]}
    env.wf.start(env.post("/api/workflows", json=tpl).json()["id"], wait=True)
    assert (env.root / "G.md").read_text() == "[bar]"
    assert env.delete("/api/workflows/vars/FOO").json() == {"ok": True}
    assert env.delete("/api/workflows/vars/FOO").status_code == 404
    env.wf.start(later["id"], wait=True)
    assert env.repos.calls[-1]["env"] is None


def test_run_value_wins_over_global(env):
    env.wf.variables.set("FOO", "global")
    wf = env.post("/api/workflows", json={"name": "Both", **setvar_flow(env.vault["id"], value="mine")}).json()
    env.wf.start(wf["id"], wait=True)
    assert env.repos.calls[0]["env"] == {"FOO": "mine"}
    assert env.wf.variables.values() == {"FOO": "global"}


def test_invalid_names_rejected_on_save_and_empty_fails_at_run(env):
    for bad in ("foo", "1X", "PATH"):
        res = env.post("/api/workflows", json={"name": "Bad", **setvar_flow(env.vault["id"], name=bad)})
        assert res.status_code == 400 and res.json()["detail"].startswith("Set it: "), res.json()
    bad_scope = setvar_flow(env.vault["id"])
    bad_scope["nodes"][1]["data"]["scope"] = "x"
    assert env.post("/api/workflows", json={"name": "Bad", **bad_scope}).status_code == 400
    wf = env.post("/api/workflows", json={"name": "Empty", **setvar_flow(env.vault["id"], name="")}).json()
    run = env.wf.start(wf["id"], wait=True)
    assert run["status"] == "error"
    assert next(s for s in run["steps"] if s["node_id"] == "sv")["error"] == "Set it: Give the variable a name"
    assert env.repos.calls == []


# ---------------------------------------------------------------- real terminals (e2e on posix and fish)
@pytest.fixture
def real(tmp_path, monkeypatch):
    """The app with its real repos + terminals (a plain shell) and a registered git repo."""
    monkeypatch.setenv("BRAIN2_NO_LOGIN_ENV", "1")
    app = create_app(load_config(tmp_path / "home"), token=None, watch=False)
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    with TestClient(app) as c:
        c.app_ = app
        c.wf = app.state.workflows
        c.terms = app.state.terminals
        c.repo = app.state.repos.register(str(repo))
        c.tmp = tmp_path
        yield c
        c.terms.close_all()


def real_flow(repo_id, scope, command='echo "v=$FOO"'):
    return {"nodes": [{"id": "t1", "type": "trigger.manual"},
                      {"id": "sv", "type": "op.set_var", "data": {"name": "FOO", "value": "bar", "scope": scope}},
                      {"id": "rc", "type": "repo.command", "data": {"repo_id": repo_id, "command": command}}],
            "edges": [{"source": "t1", "target": "sv"}, {"source": "sv", "target": "rc"}]}


def check_in_terminal(c, shell):
    c.terms.shell = shell
    wf = c.post("/api/workflows", json={"name": "E2E", **real_flow(c.repo["id"], "run")}).json()
    run = c.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert "v=bar" in run["steps"][-1]["output"]
    # run scope: the repo terminal's own shell was left as it was, the next run doesn't see FOO
    later = {"name": "Later", "nodes": [{"id": "t1", "type": "trigger.manual"},
                                         {"id": "rc", "type": "repo.command", "data": {"repo_id": c.repo["id"], "command": 'echo "v=$FOO."'}}],
             "edges": [{"source": "t1", "target": "rc"}]}
    run = c.wf.start(c.post("/api/workflows", json=later).json()["id"], wait=True)
    assert "v=." in run["steps"][-1]["output"] and "v=bar." not in run["steps"][-1]["output"]


def test_e2e_posix_terminal_sees_the_variable(real):
    check_in_terminal(real, ["/bin/sh"])


@pytest.mark.skipif(not FISH, reason="fish is not installed")
def test_e2e_fish_terminal_sees_the_variable(real):
    check_in_terminal(real, [FISH, "--no-config"])


def test_e2e_global_variable_in_terminals_opened_afterwards(real):
    real.terms.shell = ["/bin/sh"]
    before = real.terms.create(cwd=str(real.tmp), title="before")
    wf = real.post("/api/workflows", json={"name": "G", **real_flow(real.repo["id"], "global")}).json()
    assert real.wf.start(wf["id"], wait=True)["status"] == "done"
    after = real.terms.create(cwd=str(real.tmp), title="after")
    assert "g=bar." in after.run_wait('echo "g=$FOO."', timeout=20)["output"]
    assert "g=bar." not in before.run_wait('echo "g=$FOO."', timeout=20)["output"]  # already open: unchanged


@pytest.mark.parametrize("sh", ["zsh", "fish"])
def test_e2e_cleared_global_never_reaches_a_repo_terminal_opened_while_set(real, sh):
    """A repo terminal opened while a global variable was set starts with it; once cleared it must not reach
    later Run in terminal steps (nor be shown again after a new value: the current value wins)."""
    exe = shutil.which(sh)
    if not exe:
        pytest.skip(f"{sh} is not installed")
    real.terms.shell = [exe, "--no-config"] if sh == "fish" else [exe]
    probe = 'echo "t=[$TRICKY]"' if sh == "fish" else 'echo "t=[${TRICKY:-unset}]"'
    real.wf.variables.set("TRICKY", "a'b\"c $HOME `x`")
    term = real.app_.state.repos.terminal_for(real.repo["id"], real.repo["path"], real.repo["name"])
    assert "t=[a'b" in term.run_wait(probe, timeout=20)["output"]
    assert real.delete("/api/workflows/vars/TRICKY").status_code == 200
    flow = {"name": "After clear", "nodes": [{"id": "t1", "type": "trigger.manual"},
                                             {"id": "rc", "type": "repo.command",
                                              "data": {"repo_id": real.repo["id"], "command": probe}}],
            "edges": [{"source": "t1", "target": "rc"}]}
    wf = real.post("/api/workflows", json=flow).json()
    run = real.wf.start(wf["id"], wait=True)
    assert run["status"] == "done", run
    assert ("t=[]" if sh == "fish" else "t=[unset]") in run["steps"][-1]["output"]
    # replaced: the new value wins
    real.wf.variables.set("TRICKY", "new")
    assert "t=[new]" in real.wf.start(wf["id"], wait=True)["steps"][-1]["output"]


def test_api_echo_gets_variables_in_its_extra_context(tmp_path):
    from brain2.echoes.service import EchoService

    es = EchoService(tmp_path, TerminalManager(shell=["/bin/sh"]), secrets=None)
    es.get = lambda echo_id: {"id": echo_id, "kind": "api"}
    es._chat = lambda echo, prompt, extra: extra
    out = es.run("e", "hi", extra="Step of X.", env={"B": "2", "A": "1"})["output"]
    assert out == "Step of X.\n\n" + V.context_text({"A": "1", "B": "2"})
    assert out.endswith("A=1\nB=2")
    assert es.run("e", "hi", extra="Step of X.")["output"] == "Step of X."


# ---------------------------------------------------------------- inspector previews read variables
def var_if_flow(scope):
    nodes = [{"id": "t1", "type": "trigger.manual"},
             {"id": "sv", "type": "op.set_var", "data": {"name": "GREETING", "value": "hello", "scope": scope}},
             {"id": "if1", "type": "op.if", "data": {"conditions": [
                 {"left": "{{var.GREETING}}", "op": "contains", "right": "hell"}]}}]
    return {"nodes": nodes, "edges": [{"source": "t1", "target": "sv"}, {"source": "sv", "target": "if1"}]}


@pytest.mark.parametrize("scope", ["global", "run"])
def test_condition_preview_reads_the_runs_variables(env, scope):
    wf = env.post("/api/workflows", json={"name": "Greet", **var_if_flow(scope)}).json()
    run = env.wf.start(wf["id"], wait=True)
    assert next(s for s in run["steps"] if s["node_id"] == "if1")["exit"] == "true"
    url = f"/api/workflows/{wf['id']}/conditions/preview"
    for body in ({"node_id": "if1"},
                 {"node_id": "if1", "data": {"conditions": [{"left": "{{var.GREETING}}", "op": "contains", "right": "hell"}]}}):
        res = env.post(url, json=body).json()
        assert res["result"] is True, res
        assert res["conditions"][0]["left"] == "hello" and "missing" not in res["conditions"][0]


def test_condition_preview_reads_global_variables_of_other_workflows(env):
    env.wf.variables.set("GREETING", "hello there")
    g = var_if_flow("run")
    g["nodes"].pop(1)
    g["edges"] = [{"source": "t1", "target": "if1"}]
    wf = env.post("/api/workflows", json={"name": "Reader", **g}).json()
    res = env.post(f"/api/workflows/{wf['id']}/conditions/preview", json={"node_id": "if1"}).json()
    assert res["result"] is True and res["conditions"][0]["left"] == "hello there"
    # a CASE reads them too
    data = {"cases": [{"label": "Hi", "conditions": [{"left": "{{var.GREETING}}", "op": "starts_with", "right": "hello"}]}]}
    res = env.post(f"/api/workflows/{wf['id']}/conditions/preview", json={"node_id": "if1", "data": data}).json()
    assert res["result"] is True and res["case"] == "Hi", res
