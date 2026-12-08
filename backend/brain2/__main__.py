"""BRAIN2 command line.

    brain2 serve [--host 127.0.0.1] [--port 8765] [--token T | --no-auth] [--ui DIR]
    brain2 mcp                       # MCP server over stdio
    brain2 vaults                    # list vaults
    brain2 reindex <vault>           # rebuild a vault's index
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
from pathlib import Path


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="brain2", description="BRAIN2 — Personal Assistant Harness")
    parser.add_argument("--home", help="BRAIN2 home directory (default: $BRAIN2_HOME or ~/Brain2)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    serve = sub.add_parser("serve", help="Run the HTTP/WebSocket API (local or server mode)")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--token", default=os.environ.get("BRAIN2_TOKEN"))
    serve.add_argument("--no-auth", action="store_true", help="Disable the API token (trusted networks only)")
    serve.add_argument("--ui", help="Serve the built web UI from this folder (server mode)")
    serve.add_argument("--exit-with-parent", action="store_true", help="Exit when the launching process dies (desktop app)")

    sub.add_parser("mcp", help="Run the MCP server over stdio")
    sub.add_parser("vaults", help="List vaults")
    nprobe = sub.add_parser("notion-probe", help="Save raw samples of the Notion tools BRAIN2 uses (diagnostics)")
    nprobe.add_argument("out", help="JSON file to write")
    askpass = sub.add_parser("askpass", help="(internal) SSH_ASKPASS helper: prints the stored SSH key passphrase")
    askpass.add_argument("prompt", nargs="*", help="the prompt ssh-keygen shows (ignored)")
    reindex = sub.add_parser("reindex", help="Rebuild a vault index")
    reindex.add_argument("vault", help="Vault id or name")

    args = parser.parse_args(argv)
    if args.home:
        os.environ["BRAIN2_HOME"] = str(Path(args.home).expanduser())

    if args.cmd == "serve":
        import uvicorn

        from .api.app import create_app
        from .config import load_config

        token = None if args.no_auth else (args.token or secrets.token_urlsafe(24))
        ui = args.ui
        if ui is None:
            default_ui = Path(__file__).resolve().parents[2] / "app" / "dist"
            ui = str(default_ui) if default_ui.is_dir() else None
        config = load_config()
        if token and not args.token:
            print(f"BRAIN2 API token: {token}", file=sys.stderr)
            if ui:
                print(f"Open http://{args.host}:{args.port}/?token={token}", file=sys.stderr)
        print(f"BRAIN2 home: {config.home}", file=sys.stderr)
        if args.exit_with_parent:
            _exit_with_parent()
        uvicorn.run(create_app(config, token=token, static_dir=ui), host=args.host, port=args.port,
                    log_level="warning", timeout_graceful_shutdown=3)
    elif args.cmd == "askpass":
        from .accounts.secrets import default_secrets
        from .config import load_config
        from .sshsign import askpass_main

        sys.exit(askpass_main(default_secrets(load_config().config_dir)))
    elif args.cmd == "notion-probe":
        from .accounts.secrets import default_secrets
        from .accounts.service import AccountService
        from .config import load_config
        from .db import Database
        from .notion.sync import probe

        config = load_config()
        svc = AccountService(Database(config.db_path, config.settings_path), default_secrets(config.config_dir))
        acc = next((a for a in svc.list_accounts() if a["provider"] == "notion"), None)
        if not acc:
            sys.exit("No Notion account connected")
        with svc.notion(acc["id"]) as mcp:
            Path(args.out).write_text(json.dumps(probe(mcp), indent=1, ensure_ascii=False), "utf-8")
        print(f"Wrote {args.out}")
    elif args.cmd == "mcp":
        from .mcp_server import run_stdio

        run_stdio()
    else:
        from .config import load_config
        from .db import Database
        from .vaults.service import VaultService

        config = load_config()
        svc = VaultService(Database(config.db_path, config.settings_path), config)
        if args.cmd == "vaults":
            print(json.dumps(svc.list_vaults(), indent=2))
        elif args.cmd == "reindex":
            match = [v for v in svc.list_vaults() if args.vault in (v["id"], v["name"])]
            if not match:
                sys.exit(f"Unknown vault: {args.vault}")
            print(json.dumps(svc.index_vault(match[0]["id"], force=True), indent=2))


def _exit_with_parent() -> None:
    """Stop the backend if the desktop app that started it goes away (crash, kill -9)."""
    import threading

    parent = os.getppid()
    threading.Thread(target=_watch_parent, args=(parent,), daemon=True).start()


def _watch_parent(parent: int, interval: float = 2.0) -> None:
    """Block until the process ``parent`` is gone, then exit right away."""
    _wait_for_parent(parent, interval)
    os._exit(0)


def _wait_for_parent(parent: int, interval: float = 2.0) -> None:
    """Return once ``parent`` has exited.

    POSIX re-parents an orphan, so a changed ``getppid()`` means the parent died. Windows never re-parents
    (``getppid()`` keeps the dead pid, which may even be reused): wait on a handle to the parent process instead,
    opened once so the pid cannot be recycled under us.
    """
    import time

    if sys.platform == "win32":
        handle = _open_process(parent)
        if handle is not None:
            import ctypes

            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            INFINITE = 0xFFFFFFFF
            kernel32.WaitForSingleObject(handle, INFINITE)
            kernel32.CloseHandle(handle)
            return
        # Could not open the parent (already gone, or no access): poll whether it is still running.
        while _pid_running(parent):
            time.sleep(interval)
        return
    while os.getppid() == parent:
        time.sleep(interval)


def _open_process(pid: int):  # pragma: no cover - Windows only
    import ctypes

    SYNCHRONIZE = 0x00100000
    handle = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, pid)  # type: ignore[attr-defined]
    return handle or None


def _pid_running(pid: int) -> bool:
    """Whether a process with this pid exists (best effort, any OS)."""
    if pid <= 0:
        return False
    if sys.platform == "win32":  # pragma: no cover - Windows only
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        code = ctypes.c_ulong()
        ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        kernel32.CloseHandle(handle)
        return bool(ok) and code.value == STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


if __name__ == "__main__":
    main()
