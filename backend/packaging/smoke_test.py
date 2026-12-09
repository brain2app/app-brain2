"""Start the frozen backend on scratch data and check that it answers, before it is packaged.

    python packaging/smoke_test.py            # after build_backend.py

Catches a frozen build that imports fine at build time but fails when it starts (a module PyInstaller
missed, a data file not bundled). Uses a temporary home: never the user's ~/Brain2.
"""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
EXE = BACKEND / "dist" / "brain2-server" / ("brain2-server.exe" if sys.platform == "win32" else "brain2-server")
TOKEN = "smoke-test-token"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def get(port: int, path: str) -> object:
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Authorization": f"Bearer {TOKEN}"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def main() -> None:
    if not EXE.exists():
        sys.exit(f"{EXE} is missing: run packaging/build_backend.py first")
    port = free_port()
    with tempfile.TemporaryDirectory(prefix="brain2-smoke-") as home:
        proc = subprocess.Popen(
            [str(EXE), "--home", home, "serve", "--port", str(port), "--token", TOKEN],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        try:
            deadline = time.monotonic() + 90
            health = None
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                try:
                    health = get(port, "/api/health")
                    break
                except OSError:
                    time.sleep(0.5)
            if health is None:
                proc.kill()
                out = proc.communicate(timeout=10)[0]
                sys.exit(f"The frozen backend did not answer (exit code {proc.returncode}):\n{out}")
            print("health:", health)
            # A few endpoints that load optional parts (workflows + scheduler, vaults, settings).
            for path in ("/api/workflows", "/api/vaults", "/api/echoes"):
                body = get(port, path)
                print(f"{path}: ok ({type(body).__name__})")
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
    print("Smoke test passed")


if __name__ == "__main__":
    main()
