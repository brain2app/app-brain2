"""--exit-with-parent: the backend never outlives the desktop app (no orphan python after Quit or a crash)."""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
import time

import pytest

from brain2 import __main__ as cli


def test_pid_running_for_live_and_missing_processes():
    assert cli._pid_running(os.getpid()) is True
    assert cli._pid_running(0) is False
    assert cli._pid_running(-5) is False
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    assert cli._pid_running(child.pid) is False


def test_wait_for_parent_returns_once_the_parent_changed(monkeypatch):
    ppids = iter([100, 100, 1])
    monkeypatch.setattr(cli.os, "getppid", lambda: next(ppids))
    monkeypatch.setattr(cli.sys, "platform", "linux")
    cli._wait_for_parent(100, interval=0)  # returns instead of looping forever


def test_wait_for_parent_on_windows_polls_the_pid_when_no_handle(monkeypatch):
    monkeypatch.setattr(cli.sys, "platform", "win32")
    monkeypatch.setattr(cli, "_open_process", lambda pid: None)
    alive = iter([True, True, False])
    monkeypatch.setattr(cli, "_pid_running", lambda pid: next(alive))
    cli._wait_for_parent(4242, interval=0)


@pytest.mark.skipif(sys.platform == "win32", reason="uses POSIX re-parenting")
def test_backend_child_exits_when_its_parent_is_killed(tmp_path):
    """A grandchild running the watcher exits once its parent (standing in for Electron) dies."""
    pid_file = tmp_path / "child.pid"
    child_code = textwrap.dedent(
        f"""
        import os, time
        from brain2 import __main__ as cli
        open({str(pid_file)!r}, "w").write(str(os.getpid()))
        parent = os.getppid()
        import threading
        threading.Thread(target=cli._watch_parent, args=(parent, 0.1), daemon=True).start()
        time.sleep(30)
        """
    )
    parent_code = textwrap.dedent(
        f"""
        import subprocess, sys, time
        subprocess.Popen([sys.executable, "-c", {child_code!r}])
        time.sleep(30)
        """
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)}
    parent = subprocess.Popen([sys.executable, "-c", parent_code], env=env)
    try:
        deadline = time.time() + 15
        while not pid_file.exists() or not pid_file.read_text():
            assert time.time() < deadline, "child did not start"
            time.sleep(0.05)
        child_pid = int(pid_file.read_text())
        assert cli._pid_running(child_pid)
        parent.kill()
        parent.wait()
        deadline = time.time() + 10
        while cli._pid_running(child_pid):
            assert time.time() < deadline, "backend outlived its parent"
            time.sleep(0.1)
    finally:
        if parent.poll() is None:
            parent.kill()
