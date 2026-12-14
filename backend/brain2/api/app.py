"""HTTP + WebSocket API. Every vault capability is exposed here (and via MCP)."""

from __future__ import annotations

import asyncio
import platform
import secrets
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .. import __version__
from ..config import Config, load_config
from ..configsync import config_router
from ..sync.backup import BackupService, backup_router
from ..sync.boards_module import BoardsModule
from ..sync.calendars_module import CalendarsModule
from ..sync.configs_module import ConfigsModule
from ..sync.echoes_module import EchoesModule
from ..sync.workflows_module import WorkflowsModule
from ..sync.monitor_module import MonitorModule
from ..db import Database
from ..accounts.providers import ProviderError
from ..accounts.secrets import default_secrets
from ..sshsign import SigningError, SigningKeys
from ..notion.mcp import NotionAuthError, NotionError
from ..notion.sync import NotionSyncError, NotionVaultSync
from ..accounts.service import AccountError, AccountService
from ..boards.service import BoardError, BoardService
from ..echoes.service import EchoError, EchoService
from ..workflows.clocks import ClockError, ClockService
from ..workflows.service import CATEGORIES as WORKFLOW_CATEGORIES, NODE_TYPES as WORKFLOW_NODE_TYPES, WorkflowError, WorkflowService
from ..workflows.service import exits as workflow_exits
from ..calendars.service import CalendarError, CalendarService
from ..gitcli import GitError
from ..repos.service import RepoError, RepoService
from ..vaults.repolinks import VaultRepos
from ..terminals import TerminalError, TerminalManager
from ..vaults.gitsync import VaultGitSync
from ..vaults.service import EventBus, VaultError, VaultService


# --------------------------------------------------------------------------- models
class NotionAttach(BaseModel):
    account_id: str | None = None
    root: str | None = None


class SigningPassphrase(BaseModel):
    passphrase: str


class VaultCreate(BaseModel):
    name: str
    path: str | None = None
    icon: str | None = None
    connections: dict[str, list[str]] | None = None


class VaultUpdate(BaseModel):
    name: str | None = None
    icon: str | None = None
    connections: dict[str, list[str]] | None = None
    sort_order: int | None = None


class FileWrite(BaseModel):
    path: str
    content: str
    create_only: bool = False


class FileCreate(BaseModel):
    folder: str = ""
    name: str | None = None
    ext: str = "md"
    content: str = ""


class FolderCreate(BaseModel):
    parent: str = ""
    name: str | None = None


class VaultReposSet(BaseModel):
    repo_ids: list[str]


class RepoTransfer(BaseModel):
    paths: list[str]
    src_repo: str | None = None  # None = the vault
    dst_repo: str | None = None
    folder: str = ""


class MoveRequest(BaseModel):
    src: str
    dst: str
    update_links: bool = True


class IconSet(BaseModel):
    path: str
    icon: str | None = None


class AttachmentUpload(BaseModel):
    folder: str = ""
    name: str
    data_base64: str


class TerminalCreate(BaseModel):
    cwd: str | None = None
    title: str | None = None
    key: str | None = None


class TerminalUpdate(BaseModel):
    title: str


class TerminalRun(BaseModel):
    command: str | list[str]
    cwd: str | None = None
    wait: bool = False


class RepoClone(BaseModel):
    url: str
    parent: str
    name: str | None = None
    icon: str | None = None
    terminal_id: str | None = None


class RepoCreateLocal(BaseModel):
    parent: str
    folder: str
    name: str | None = None
    icon: str | None = None
    terminal_id: str | None = None


class RepoLocate(BaseModel):
    path: str
    name: str | None = None
    icon: str | None = None
    terminal_id: str | None = None


class RepoUpdate(BaseModel):
    name: str | None = None
    icon: str | None = None
    sort_order: int | None = None


class RepoCommand(BaseModel):
    action: str
    args: dict[str, Any] = {}


class VaultGitAttach(BaseModel):
    url: str | None = None
    branch: str | None = None  # optional: sync to this branch (default brain2-vaults/<vault>/main)


class VaultResolve(BaseModel):
    choices: dict[str, str]


class OAuthStart(BaseModel):
    provider: str
    nickname: str | None = None
    login_hint: str | None = None


class DetectEmail(BaseModel):
    email: str


class AppleConnect(BaseModel):
    apple_id: str
    app_password: str
    nickname: str | None = None
    server: str | None = None


class SecretConnect(BaseModel):
    provider: str
    secret: str = ""
    nickname: str | None = None


class AccountUpdate(BaseModel):
    nickname: str


class CalendarCreate(BaseModel):
    name: str
    color: str | None = None
    icon: str | None = None


class CalendarUpdate(BaseModel):
    name: str | None = None
    color: str | None = None
    icon: str | None = None
    visible: bool | None = None
    sort_order: int | None = None


class EchoBody(BaseModel):
    name: str | None = None
    kind: str | None = None
    model: str | None = None
    effort: str | None = None
    base_url: str | None = None
    cli: str | None = None
    icon: str | None = None
    purpose: str | None = None
    personality: str | None = None
    guidelines: str | None = None
    api_key: str | None = None
    sort_order: int | None = None
    #: Boxes linked to a file: {"purpose" | "personality" | "guidelines": path}.
    files: dict[str, str] | None = None
    #: Folder terminal agents run in ("" = the user's home folder).
    cwd: str | None = None


class WorkflowBody(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    nodes: list[dict[str, Any]] | None = None
    edges: list[dict[str, Any]] | None = None
    viewport: dict[str, Any] | None = None
    sort_order: int | None = None


class RepoValidateBody(BaseModel):
    source: str = "local"
    repo_id: str | None = None
    url: str | None = None
    path: str | None = None
    branch: str | None = None
    register_repo: bool = False


class PauseBody(BaseModel):
    paused: bool


class CronPreviewBody(BaseModel):
    cron: str = ""
    clock_id: str = "os"
    count: int = 5
    start: str | None = None
    # an older "every N minutes" schedule (no CRON): its runs are counted from the node's last run
    interval: int | None = None
    workflow_id: str | None = None
    node_id: str | None = None


class ConditionPreviewBody(BaseModel):
    node_id: str | None = None
    data: dict[str, Any] | None = None
    input: str | None = None


class ClockCreate(BaseModel):
    name: str
    tz: str


class ClockUpdate(BaseModel):
    name: str | None = None
    tz: str | None = None


class WorkflowRun(BaseModel):
    trigger_id: str | None = None
    input: str = ""


class EchoValidate(BaseModel):
    base_url: str
    api_key: str | None = None


class EchoRun(BaseModel):
    prompt: str
    cwd: str | None = None


class BoardCreate(BaseModel):
    name: str
    kind: str = "local"
    config: dict | None = None
    template: str = "basic"
    icon: str | None = None


class BoardUpdate(BaseModel):
    name: str | None = None
    icon: str | None = None
    config: dict | None = None
    sort_order: int | None = None


class BoardContent(BaseModel):
    content: str


class GhMove(BaseModel):
    project_id: str
    field_id: str
    item_id: str
    option_id: str | None = None


class GhAdd(BaseModel):
    project_id: str
    field_id: str
    title: str
    body: str | None = None
    option_id: str | None = None


class GhDraft(BaseModel):
    draft_id: str
    title: str
    body: str | None = None


class GhEdit(BaseModel):
    kind: str
    content_id: str
    title: str
    body: str | None = None


class GhColumn(BaseModel):
    field_id: str
    action: str  # add | rename | delete
    name: str | None = None
    option_id: str | None = None


class GhArchive(BaseModel):
    project_id: str
    item_id: str


class SourceAdd(BaseModel):
    account_id: str
    remote_id: str
    remote_name: str
    color: str | None = None


class SourceUpdate(BaseModel):
    enabled: bool | None = None
    color: str | None = None


class EventBody(BaseModel):
    title: str | None = None
    start: str | None = None
    end: str | None = None
    all_day: bool | None = None
    location: str | None = None
    description: str | None = None
    calendar_id: str | None = None


# --------------------------------------------------------------------------- app factory
def create_app(
    config: Config | None = None,
    token: str | None = None,
    static_dir: str | Path | None = None,
    watch: bool = True,
    secret_store=None,
    http=None,
    gh=None,
) -> FastAPI:
    config = config or load_config()
    db = Database(config.db_path, config.settings_path)
    bus = EventBus()
    vaults = VaultService(db, config, bus)
    terminals = TerminalManager(bus.publish)
    repos = RepoService(db, terminals, bus.publish)
    keychain = secret_store or default_secrets(config.config_dir)
    signing = SigningKeys(keychain, config.config_dir)
    gitsync = VaultGitSync(vaults, terminals, bus.publish, signing)
    gitsync.migrate()  # vaults attached before wave 4 get their brain2-vaults/<vault>/main branch
    accounts = AccountService(db, keychain, bus.publish, http)
    notion = NotionVaultSync(vaults, accounts, bus.publish)
    vault_repos = VaultRepos(vaults, repos, bus.publish)
    calendars = CalendarService(db, accounts, bus.publish)
    boards = BoardService(db, config.home, bus.publish, gh)
    echoes = EchoService(config.home, terminals, keychain, bus.publish, http)
    workflows = WorkflowService(config.home, bus.publish, vaults=vaults, repos=repos, echoes=echoes, calendars=calendars,
                                terminals=terminals)
    terminals.env_provider = workflows.variables.values  # terminals opened from now on get the global variables
    bus.subscribe(workflows.on_event)
    clocks = ClockService(db, bus.publish, usage=workflows.clock_usage)
    workflows.clocks = clocks
    # Sync & Backup: modules on brain2-<module>/main branches of one repository
    backup = BackupService(config.home, db, terminals, bus.publish, signing, vaults)
    backup.register(ConfigsModule(db, bus.publish))
    backup.register(CalendarsModule(calendars, Path(config.home) / "internal-sync" / "calendars.items.json"))
    backup.register(BoardsModule(boards, Path(config.home) / "internal-sync" / "boards.items.json"))
    backup.register(EchoesModule(echoes, Path(config.home) / "internal-sync" / "echoes.items.json"))
    backup.register(WorkflowsModule(workflows, Path(config.home) / "internal-sync" / "workflows.items.json"))
    backup.register(MonitorModule(workflows, clocks, Path(config.home) / "internal-sync" / "monitor.items.json"))

    def _migrate_secrets() -> None:
        try:
            keychain.migrate(accounts.secret_keys() + echoes.secret_keys() + signing.secret_keys())
        except Exception:  # noqa: BLE001 - never take the app down for this
            pass
        # Sign-ins are renewed after the move, so their tokens are already in the new store.
        accounts.start_refresh()  # renew Google/Microsoft sign-ins every time the app opens

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if watch:
            await asyncio.to_thread(vaults.start_watching)
            # Once per install: index the secrets older builds stored (afterwards nothing at startup opens
            # the keychain just to check whether a secret exists).
            threading.Thread(target=_migrate_secrets, name="secrets-index", daemon=True).start()
            calendars.start_background_sync()
            repos.start_watching()
            workflows.start_scheduler()
        yield
        workflows.stop()
        repos.stop_watching()
        calendars.stop()
        vaults.stop_watching()
        terminals.close_all()
        db.close()

    app = FastAPI(title="BRAIN2", version=__version__, lifespan=lifespan)
    app.state.vaults = vaults
    app.state.db = db
    app.state.bus = bus
    app.state.config = config
    app.state.token = token
    app.state.terminals = terminals
    app.state.repos = repos
    app.state.accounts = accounts
    app.state.calendars = calendars
    app.state.boards = boards
    app.state.echoes = echoes
    app.state.workflows = workflows
    app.state.clocks = clocks
    app.state.backup = backup

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],  # every request still needs the bearer token
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.exception_handler(VaultError)
    async def vault_error(_: Request, exc: VaultError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(RepoError)
    async def repo_error(_: Request, exc: RepoError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(TerminalError)
    async def terminal_error(_: Request, exc: TerminalError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(AccountError)
    async def account_error(_: Request, exc: AccountError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(WorkflowError)
    async def workflow_error(_: Request, exc: WorkflowError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(ClockError)
    async def clock_error(_: Request, exc: ClockError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(EchoError)
    async def echo_error(_: Request, exc: EchoError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(BoardError)
    async def board_error(_: Request, exc: BoardError):
        body = {"detail": str(exc)}
        if exc.command:
            body["command"] = exc.command
        return JSONResponse(body, status_code=exc.status)

    @app.exception_handler(CalendarError)
    async def calendar_error(_: Request, exc: CalendarError):
        return JSONResponse({"detail": str(exc)}, status_code=exc.status)

    @app.exception_handler(ProviderError)
    async def provider_error(_: Request, exc: ProviderError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(NotionSyncError)
    @app.exception_handler(NotionError)
    async def notion_error(_: Request, exc: Exception):
        status = 401 if isinstance(exc, NotionAuthError) else getattr(exc, "status", 400)
        return JSONResponse({"detail": str(exc)}, status_code=status)

    @app.exception_handler(GitError)
    async def git_error(_: Request, exc: GitError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    def auth(request: Request) -> None:
        if not token:
            return
        header = request.headers.get("authorization", "")
        supplied = header[7:] if header.lower().startswith("bearer ") else request.query_params.get("token", "")
        if not secrets.compare_digest(supplied, token):
            raise HTTPException(status_code=401, detail="Invalid or missing token")

    api = Depends(auth)

    # ---------------------------------------------------------------- system
    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "app": "BRAIN2", "version": __version__}

    @app.get("/api/system", dependencies=[api])
    def system() -> dict[str, Any]:
        return {
            "version": __version__,
            "home": str(config.home),
            "db": str(config.db_path),
            "config_dir": str(config.config_dir),
            "settings_file": str(config.settings_path),
            "internal_vaults": str(config.vaults_dir),
            "platform": platform.system(),
            "python": platform.python_version(),
        }

    @app.get("/api/settings", dependencies=[api])
    def get_settings() -> dict[str, Any]:
        return db.get_settings()

    @app.put("/api/settings", dependencies=[api])
    def put_settings(values: dict[str, Any]) -> dict[str, Any]:
        result = db.update_settings(values)
        bus.publish({"type": "settings.changed"})
        return result

    # one JSON with every user setting, never a secret (Settings > Sync & Backup)
    app.include_router(config_router(db, bus.publish, [api]))
    app.include_router(backup_router(backup, [api]))

    # ---------------------------------------------------------------- vault registry
    @app.get("/api/vaults", dependencies=[api])
    def list_vaults():
        return vaults.list_vaults()

    @app.post("/api/vaults", dependencies=[api], status_code=201)
    def create_vault(body: VaultCreate):
        return vaults.create_vault(body.name, body.path, body.icon, body.connections)

    @app.get("/api/vaults/{vault_id}", dependencies=[api])
    def get_vault(vault_id: str):
        return vaults.get_vault(vault_id)

    @app.patch("/api/vaults/{vault_id}", dependencies=[api])
    def update_vault(vault_id: str, body: VaultUpdate):
        return vaults.update_vault(vault_id, **body.model_dump())

    @app.delete("/api/vaults/{vault_id}", dependencies=[api])
    def delete_vault(vault_id: str, delete_files: bool = False):
        vaults.delete_vault(vault_id, delete_files)
        return {"ok": True}

    @app.post("/api/vaults/{vault_id}/reindex", dependencies=[api])
    def reindex(vault_id: str, force: bool = True):
        result = vaults.index_vault(vault_id, force=force)
        bus.publish({"type": "vault.changed", "vault_id": vault_id, "paths": [], "origin": "api"})
        return result

    # ---------------------------------------------------------------- files
    @app.get("/api/vaults/{vault_id}/tree", dependencies=[api])
    def tree(vault_id: str):
        return vaults.tree(vault_id)

    @app.get("/api/vaults/{vault_id}/files", dependencies=[api])
    def list_files(vault_id: str, kind: str | None = None):
        return vaults.list_files(vault_id, kind)

    @app.get("/api/vaults/{vault_id}/file", dependencies=[api])
    def read_file(vault_id: str, path: str):
        return vaults.read_file(vault_id, path)

    @app.put("/api/vaults/{vault_id}/file", dependencies=[api])
    def write_file(vault_id: str, body: FileWrite):
        return vaults.write_file(vault_id, body.path, body.content, body.create_only)

    @app.post("/api/vaults/{vault_id}/file", dependencies=[api], status_code=201)
    def create_file(vault_id: str, body: FileCreate):
        return vaults.create_file(vault_id, body.folder, body.name, body.ext, body.content)

    @app.post("/api/vaults/{vault_id}/folder", dependencies=[api], status_code=201)
    def create_folder(vault_id: str, body: FolderCreate):
        return vaults.create_folder(vault_id, body.parent, body.name)

    @app.post("/api/vaults/{vault_id}/move", dependencies=[api])
    def move(vault_id: str, body: MoveRequest):
        return vaults.move(vault_id, body.src, body.dst, body.update_links)

    @app.delete("/api/vaults/{vault_id}/entry", dependencies=[api])
    def delete_entry(vault_id: str, path: str, permanent: bool = False):
        return vaults.delete(vault_id, path, permanent)

    @app.post("/api/vaults/{vault_id}/attachment", dependencies=[api], status_code=201)
    def attachment(vault_id: str, body: AttachmentUpload):
        return vaults.save_attachment(vault_id, body.folder, body.name, body.data_base64)

    @app.get("/api/vaults/{vault_id}/raw", dependencies=[api])
    def raw(vault_id: str, path: str):
        p = vaults.abs_path(vault_id, path)
        if not p.is_file():
            raise HTTPException(404, "Not found")
        return FileResponse(p, headers={"Cache-Control": "no-cache"})

    @app.get("/api/vaults/{vault_id}/meta", dependencies=[api])
    def meta(vault_id: str, path: str = ""):
        return vaults.sidecar(vault_id, path)

    # ---------------------------------------------------------------- knowledge queries
    @app.get("/api/vaults/{vault_id}/search", dependencies=[api])
    def search(vault_id: str, q: str = Query(""), limit: int = 50):
        return vaults.search(vault_id, q, limit)

    @app.get("/api/vaults/{vault_id}/resolve", dependencies=[api])
    def resolve(vault_id: str, link: str, src: str | None = None):
        return {"path": vaults.resolve_link(vault_id, link, src)}

    @app.get("/api/vaults/{vault_id}/backlinks", dependencies=[api])
    def backlinks(vault_id: str, path: str):
        return vaults.backlinks(vault_id, path)

    @app.get("/api/vaults/{vault_id}/links", dependencies=[api])
    def links(vault_id: str, path: str):
        return vaults.outgoing_links(vault_id, path)

    @app.get("/api/vaults/{vault_id}/outline", dependencies=[api])
    def outline(vault_id: str, path: str):
        return vaults.outline(vault_id, path)

    @app.get("/api/vaults/{vault_id}/tags", dependencies=[api])
    def tags(vault_id: str):
        return vaults.tags(vault_id)

    @app.get("/api/vaults/{vault_id}/graph", dependencies=[api])
    def graph(vault_id: str, attachments: bool = False, unresolved: bool = True, tags: bool = False):
        return vaults.graph(vault_id, attachments, unresolved, tags)

    @app.get("/api/vaults/{vault_id}/icons", dependencies=[api])
    def get_icons(vault_id: str):
        return vaults.get_icons(vault_id)

    @app.put("/api/vaults/{vault_id}/icons", dependencies=[api])
    def set_icon(vault_id: str, body: IconSet):
        return vaults.set_icon(vault_id, body.path, body.icon)

    # ---------------------------------------------------------------- vault git sync
    @app.get("/api/vaults/{vault_id}/git", dependencies=[api])
    def vault_git_status(vault_id: str):
        return gitsync.status(vault_id)

    @app.put("/api/vaults/{vault_id}/git", dependencies=[api])
    def vault_git_attach(vault_id: str, body: VaultGitAttach):
        return gitsync.attach(vault_id, body.url, body.branch)

    # Passphrase of the SSH key git signs commits with, kept in the system keychain.
    @app.get("/api/git/signing", dependencies=[api])
    def git_signing():
        return signing.info()

    @app.put("/api/git/signing/passphrase", dependencies=[api])
    def git_signing_remember(body: SigningPassphrase):
        try:
            return signing.remember(body.passphrase)
        except SigningError as e:
            raise HTTPException(400, str(e)) from None

    @app.delete("/api/git/signing/passphrase", dependencies=[api])
    def git_signing_forget():
        return signing.forget()

    # ---------------------------------------------------------------- Notion as a vault
    @app.get("/api/notion/accounts", dependencies=[api])
    def notion_accounts():
        return [a for a in accounts.list_accounts() if a["provider"] == "notion"]

    @app.get("/api/notion/{account_id}/pages", dependencies=[api])
    def notion_pages(account_id: str):
        return notion.top_pages(account_id)

    @app.get("/api/vaults/{vault_id}/repos", dependencies=[api])
    def vault_repos_list(vault_id: str):
        return vault_repos.ids(vault_id)

    @app.put("/api/vaults/{vault_id}/repos", dependencies=[api])
    def vault_repos_set(vault_id: str, body: VaultReposSet):
        return vault_repos.set_ids(vault_id, body.repo_ids)

    @app.get("/api/vaults/{vault_id}/repos/{repo_id}/tree", dependencies=[api])
    def vault_repo_tree(vault_id: str, repo_id: str):
        return vault_repos.tree(vault_id, repo_id)

    @app.post("/api/vaults/{vault_id}/repos/transfer", dependencies=[api])
    def vault_repo_transfer(vault_id: str, body: RepoTransfer):
        return vault_repos.transfer(vault_id, body.paths, body.src_repo, body.dst_repo, body.folder)

    @app.get("/api/vaults/{vault_id}/notion", dependencies=[api])
    def vault_notion_status(vault_id: str):
        return notion.status(vault_id)

    @app.put("/api/vaults/{vault_id}/notion", dependencies=[api])
    def vault_notion_attach(vault_id: str, body: NotionAttach):
        return notion.attach(vault_id, body.account_id, body.root)

    @app.post("/api/vaults/{vault_id}/notion/sync", dependencies=[api])
    def vault_notion_sync(vault_id: str):
        return notion.start(vault_id)

    @app.post("/api/vaults/{vault_id}/git/sync", dependencies=[api])
    def vault_git_sync(vault_id: str):
        return gitsync.sync(vault_id)

    @app.post("/api/vaults/{vault_id}/git/warm", dependencies=[api])
    def vault_git_warm(vault_id: str):
        return gitsync.warm(vault_id)

    @app.post("/api/vaults/{vault_id}/git/resolve", dependencies=[api])
    def vault_git_resolve(vault_id: str, body: VaultResolve):
        return gitsync.resolve(vault_id, body.choices)

    @app.post("/api/vaults/{vault_id}/git/abort", dependencies=[api])
    def vault_git_abort(vault_id: str):
        return gitsync.abort(vault_id)

    # ---------------------------------------------------------------- terminals
    @app.get("/api/terminals", dependencies=[api])
    def list_terminals():
        return terminals.list()

    @app.post("/api/terminals", dependencies=[api], status_code=201)
    def create_terminal(body: TerminalCreate):
        return terminals.create(body.cwd, body.title, body.key).info()

    @app.patch("/api/terminals/{tid}", dependencies=[api])
    def rename_terminal(tid: str, body: TerminalUpdate):
        return terminals.rename(tid, body.title)

    @app.delete("/api/terminals/{tid}", dependencies=[api])
    def close_terminal(tid: str):
        terminals.close(tid)
        return {"ok": True}

    @app.post("/api/terminals/{tid}/cd", dependencies=[api])
    def terminal_cd(tid: str, path: str):
        job = terminals.cd(tid, path)
        return {"job_id": job.id}

    @app.post("/api/terminals/{tid}/run", dependencies=[api])
    def terminal_run(tid: str, body: TerminalRun):
        t = terminals.get(tid)
        job = t.run(body.command, body.cwd)
        if body.wait:
            return {"job_id": job.id, **job.future.result()}
        return {"job_id": job.id}

    @app.websocket("/api/terminals/{tid}/ws")
    async def terminal_ws(ws: WebSocket, tid: str):
        if token and not secrets.compare_digest(ws.query_params.get("token", ""), token):
            await ws.close(code=4401)
            return
        try:
            term = terminals.get(tid)
        except TerminalError:
            await ws.close(code=4404)
            return
        await ws.accept()
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[bytes] = asyncio.Queue()
        snapshot = term.snapshot()
        unsubscribe = term.subscribe(lambda data: loop.call_soon_threadsafe(queue.put_nowait, data))
        if snapshot:
            await ws.send_bytes(snapshot)

        async def pump() -> None:
            while True:
                chunk = await queue.get()
                while not queue.empty() and len(chunk) < 65536:
                    chunk += queue.get_nowait()
                await ws.send_bytes(chunk)

        sender = asyncio.create_task(pump())
        try:
            while True:
                msg = await ws.receive_json()
                if msg.get("type") == "input":
                    term.write(str(msg.get("data", "")))
                elif msg.get("type") == "resize":
                    term.resize(int(msg.get("cols", 0)), int(msg.get("rows", 0)))
        except (WebSocketDisconnect, RuntimeError, ValueError):
            pass
        finally:
            sender.cancel()
            unsubscribe()

    # ---------------------------------------------------------------- repos
    @app.get("/api/repos", dependencies=[api])
    def list_repos():
        return repos.list_repos()

    @app.get("/api/repos/inspect", dependencies=[api])
    def inspect_repo(path: str):
        return repos.inspect(path)

    @app.post("/api/repos/clone", dependencies=[api], status_code=201)
    def clone_repo(body: RepoClone):
        return repos.clone(body.url, body.parent, body.name, body.icon, body.terminal_id)

    @app.post("/api/repos/create", dependencies=[api], status_code=201)
    def create_repo(body: RepoCreateLocal):
        return repos.create_local(body.parent, body.folder, body.name, body.icon, body.terminal_id)

    @app.post("/api/repos/locate", dependencies=[api], status_code=201)
    def locate_repo(body: RepoLocate):
        return repos.locate(body.path, body.name, body.icon, body.terminal_id)

    @app.get("/api/repos/{repo_id}", dependencies=[api])
    def get_repo(repo_id: str):
        return repos.get_repo(repo_id)

    @app.patch("/api/repos/{repo_id}", dependencies=[api])
    def update_repo(repo_id: str, body: RepoUpdate):
        return repos.update(repo_id, body.name, body.icon, body.sort_order)

    @app.delete("/api/repos/{repo_id}", dependencies=[api])
    def delete_repo(repo_id: str, delete_files: bool = False):
        repos.remove(repo_id, delete_files)
        return {"ok": True}

    @app.post("/api/repos/{repo_id}/terminal", dependencies=[api])
    def repo_terminal(repo_id: str):
        return repos.repo_terminal(repo_id)

    @app.post("/api/repos/{repo_id}/sync", dependencies=[api])
    def sync_repo(repo_id: str):
        return repos.sync(repo_id)

    @app.post("/api/repos/{repo_id}/command", dependencies=[api])
    def repo_command(repo_id: str, body: RepoCommand):
        argv = repo_command_argv(body.action, body.args)
        return repos.run_in_repo(repo_id, argv, wait=body.action not in ("pr-create",))

    @app.get("/api/repos/{repo_id}/refs", dependencies=[api])
    def repo_refs(repo_id: str):
        return repos.refs(repo_id)

    @app.get("/api/repos/{repo_id}/tree", dependencies=[api])
    def repo_tree(repo_id: str, ref: str | None = None, path: str = ""):
        return repos.tree(repo_id, ref, path)

    @app.get("/api/repos/{repo_id}/blob", dependencies=[api])
    def repo_blob(repo_id: str, path: str, ref: str | None = None):
        return repos.blob(repo_id, ref, path)

    @app.get("/api/repos/{repo_id}/commits", dependencies=[api])
    def repo_commits(repo_id: str, ref: str | None = None, path: str | None = None, author: str | None = None,
                     q: str | None = None, skip: int = 0, limit: int = 50, all: bool = False):
        return repos.commits(repo_id, ref, path, author, q, skip, limit, all)

    @app.get("/api/repos/{repo_id}/commits/{sha}", dependencies=[api])
    def repo_commit(repo_id: str, sha: str):
        return repos.commit(repo_id, sha)

    @app.get("/api/repos/{repo_id}/branches", dependencies=[api])
    def repo_branches(repo_id: str):
        return repos.branches(repo_id)

    @app.get("/api/repos/{repo_id}/tags", dependencies=[api])
    def repo_tags(repo_id: str):
        return repos.tags(repo_id)

    @app.get("/api/repos/{repo_id}/pushes", dependencies=[api])
    def repo_pushes(repo_id: str):
        return repos.pushes(repo_id)

    @app.get("/api/repos/{repo_id}/pulls", dependencies=[api])
    def repo_pulls(repo_id: str, state: str = "open"):
        return repos.pull_requests(repo_id, state)

    # ---------------------------------------------------------------- account connectors
    @app.get("/api/connectors", dependencies=[api])
    def connectors():
        return accounts.connectors()

    @app.put("/api/connectors/{provider}/config", dependencies=[api])
    def configure_provider(provider: str, values: dict[str, str]):
        return accounts.configure(provider, values)

    @app.post("/api/accounts/oauth/start", dependencies=[api])
    def oauth_start(body: OAuthStart):
        return accounts.start_oauth(body.provider, body.nickname, body.login_hint)

    @app.post("/api/accounts/detect", dependencies=[api])
    def detect_account(body: DetectEmail):
        return accounts.detect(body.email)

    @app.get("/api/accounts/oauth/{flow_id}", dependencies=[api])
    def oauth_status(flow_id: str):
        return accounts.flow_status(flow_id)

    @app.post("/api/accounts/apple", dependencies=[api], status_code=201)
    def connect_apple(body: AppleConnect):
        return accounts.connect_apple(body.apple_id, body.app_password, body.nickname, body.server)

    @app.post("/api/accounts/secret", dependencies=[api], status_code=201)
    def connect_secret(body: SecretConnect):
        return accounts.connect_secret(body.provider, body.secret, body.nickname)

    @app.patch("/api/accounts/{account_id}", dependencies=[api])
    def rename_account(account_id: str, body: AccountUpdate):
        return accounts.rename(account_id, body.nickname)

    @app.delete("/api/accounts/{account_id}", dependencies=[api])
    def remove_account(account_id: str):
        accounts.remove(account_id)
        bus.publish({"type": "calendars.changed"})
        bus.publish({"type": "events.changed"})
        return {"ok": True}

    @app.post("/api/accounts/refresh", dependencies=[api])
    def refresh_accounts(force: bool = True):
        return accounts.refresh_all(force=force)

    @app.get("/api/accounts/{account_id}/calendars", dependencies=[api])
    def account_calendars(account_id: str):
        return accounts.remote_calendars(account_id)

    # ---------------------------------------------------------------- calendars
    @app.get("/api/calendars", dependencies=[api])
    def list_calendars():
        return calendars.list()

    @app.post("/api/calendars", dependencies=[api], status_code=201)
    def create_calendar(body: CalendarCreate):
        return calendars.create(body.name, body.color, body.icon)

    @app.post("/api/calendars/sync", dependencies=[api])
    def sync_all_calendars():
        return calendars.sync()

    @app.patch("/api/calendars/{cid}", dependencies=[api])
    def update_calendar(cid: str, body: CalendarUpdate):
        return calendars.update(cid, **body.model_dump())

    @app.delete("/api/calendars/{cid}", dependencies=[api])
    def delete_calendar(cid: str):
        calendars.delete(cid)
        return {"ok": True}

    @app.post("/api/calendars/{cid}/sync", dependencies=[api])
    def sync_calendar(cid: str):
        return calendars.sync(cid)

    @app.post("/api/calendars/{cid}/sources", dependencies=[api], status_code=201)
    def add_source(cid: str, body: SourceAdd):
        return calendars.add_source(cid, body.account_id, body.remote_id, body.remote_name, body.color)

    @app.patch("/api/calendars/{cid}/sources/{sid}", dependencies=[api])
    def update_source(cid: str, sid: str, body: SourceUpdate):
        return calendars.update_source(cid, sid, body.enabled, body.color)

    @app.delete("/api/calendars/{cid}/sources/{sid}", dependencies=[api])
    def remove_source(cid: str, sid: str):
        calendars.remove_source(cid, sid)
        return {"ok": True}

    @app.post("/api/calendars/{cid}/events", dependencies=[api], status_code=201)
    def create_event(cid: str, body: EventBody):
        return calendars.create_event(cid, body.model_dump())

    # ---------------------------------------------------------------- workflows
    @app.get("/api/workflows", dependencies=[api])
    def list_workflows():
        return workflows.list()

    @app.get("/api/workflows/node-types", dependencies=[api])
    def workflow_node_types():
        return {"categories": list(WORKFLOW_CATEGORIES), "types": WORKFLOW_NODE_TYPES,
                "exits": {t: workflow_exits(t) for t in WORKFLOW_NODE_TYPES}}

    @app.get("/api/workflows/vars", dependencies=[api])
    def workflow_vars():
        """Global variables set by SET VARIABLE nodes (every later terminal gets them)."""
        return workflows.variables_list()

    @app.delete("/api/workflows/vars/{name}", dependencies=[api])
    def delete_workflow_var(name: str):
        workflows.variable_delete(name)
        return {"ok": True}

    @app.get("/api/workflows/monitor", dependencies=[api])
    def workflows_monitor(day: str | None = None, start: str | None = None, end: str | None = None):
        """One day (``?day=``, the day view) or a range of at most 42 days (``?start=&end=``, both included).
        Declared before ``/api/workflows/{wid}`` so "monitor" isn't read as a workflow id."""
        return workflows.monitor(day=day, start=start, end=end)

    @app.get("/api/workflows/history", dependencies=[api])
    def workflows_history(start: str, end: str | None = None, workflow_id: str | None = None, origin: str | None = None,
                          status: str | None = None, offset: int = 0, limit: int = 50):
        """The execution log: runs of the local days start .. end, newest first, filtered and paginated.
        Declared before ``/api/workflows/{wid}`` so "history" isn't read as a workflow id."""
        return workflows.history(start, end, workflow_id=workflow_id, origin=origin, status=status, offset=offset, limit=limit)

    @app.get("/api/workflows/planned", dependencies=[api])
    def workflows_planned(start: str, end: str):
        return workflows.planned_range(start, end)

    @app.get("/api/workflows/pause", dependencies=[api])
    def workflows_pause_state():
        """Background workflows paused? (menu bar / tray, Settings → Workflow) and the runs going now."""
        return workflows.pause_state()

    @app.put("/api/workflows/pause", dependencies=[api])
    def workflows_set_paused(body: PauseBody):
        return workflows.set_paused(body.paused)

    @app.get("/api/workflows/cron", dependencies=[api])
    def workflows_cron(expr: str, clock: str = "os", count: int = 5, start: str | None = None):
        return workflows.cron_preview(expr, clock, count, start)

    @app.post("/api/workflows/cron/preview", dependencies=[api])
    def workflows_cron_preview(body: CronPreviewBody):
        """Validate a CRON expression (schedule editor) and list its next runs on a clock, or the error. Without
        a CRON, ``interval`` lists the runs of an older "every N minutes" schedule."""
        if not body.cron.strip() and body.interval is not None:
            return workflows.interval_preview(body.interval, body.clock_id or "os", body.count, body.start,
                                              body.workflow_id, body.node_id)
        return workflows.cron_preview(body.cron, body.clock_id or "os", body.count, body.start)

    @app.post("/api/workflows", dependencies=[api], status_code=201)
    def create_workflow(body: WorkflowBody):
        return workflows.create(body.model_dump(exclude_none=True))

    @app.get("/api/workflows/{wid}", dependencies=[api])
    def get_workflow(wid: str):
        return workflows.get(wid)

    @app.patch("/api/workflows/{wid}", dependencies=[api])
    def update_workflow(wid: str, body: WorkflowBody):
        return workflows.update(wid, body.model_dump(exclude_none=True))

    @app.delete("/api/workflows/{wid}", dependencies=[api])
    def delete_workflow(wid: str):
        workflows.delete(wid)
        return {"ok": True}

    @app.post("/api/workflows/{wid}/duplicate", dependencies=[api], status_code=201)
    def duplicate_workflow(wid: str):
        return workflows.duplicate(wid)

    @app.post("/api/workflows/{wid}/run", dependencies=[api])
    def run_workflow(wid: str, body: WorkflowRun):
        return workflows.start(wid, body.trigger_id, body.input, origin="manual")

    @app.post("/api/workflows/{wid}/conditions/preview", dependencies=[api])
    def workflow_condition_preview(wid: str, body: ConditionPreviewBody):
        """IF condition builder: evaluates the conditions against the workflow's latest run (nothing is stored)."""
        return workflows.condition_preview(wid, body.node_id, body.data, body.input)

    @app.post("/api/workflows/{wid}/aggregate/preview", dependencies=[api])
    def workflow_aggregate_preview(wid: str, body: ConditionPreviewBody):
        """AGGREGATE TEXT inspector: the combined text from the latest run's outputs (nothing is stored)."""
        return workflows.aggregate_preview(wid, body.node_id or "", body.data)

    @app.get("/api/workflows/{wid}/runs", dependencies=[api])
    def workflow_runs(wid: str):
        return workflows.runs(wid)

    @app.get("/api/workflows/{wid}/always", dependencies=[api])
    def workflow_always(wid: str):
        return workflows.always_status(wid)

    @app.get("/api/workflows/{wid}/watch", dependencies=[api])
    def workflow_watch(wid: str):
        return workflows.watch_status(wid)

    @app.get("/api/workflows/{wid}/repo-watch", dependencies=[api])
    def workflow_repo_watch(wid: str):
        return workflows.repo_watch_status(wid)

    @app.post("/api/workflows/validate/repo", dependencies=[api])
    def workflows_validate_repo(body: RepoValidateBody):
        """Repo changed: can this local repo / remote URL be read, and its branches (the Inspector, on blur)."""
        return workflows.validate_repo(body.model_dump())

    @app.post("/api/workflows/{wid}/runs/{run_id}/stop", dependencies=[api])
    def stop_workflow_run(wid: str, run_id: str):
        return workflows.request_stop(wid, run_id)

    # ---------------------------------------------------------------- monitor
    @app.get("/api/monitor/schedules", dependencies=[api])
    def monitor_schedules(workflow_id: str | None = None):
        return workflows.monitor_schedules(workflow_id)

    # ---------------------------------------------------------------- clocks
    @app.get("/api/clocks", dependencies=[api])
    def list_clocks():
        return clocks.list()

    @app.get("/api/clocks/timezones", dependencies=[api])
    def clock_timezones():
        return clocks.timezones()

    @app.post("/api/clocks", dependencies=[api], status_code=201)
    def create_clock(body: ClockCreate):
        return clocks.create(body.name, body.tz)

    @app.get("/api/clocks/{cid}", dependencies=[api])
    def get_clock(cid: str):
        return clocks.get(cid)

    @app.patch("/api/clocks/{cid}", dependencies=[api])
    def update_clock(cid: str, body: ClockUpdate):
        return clocks.update(cid, body.name, body.tz)

    @app.delete("/api/clocks/{cid}", dependencies=[api])
    def delete_clock(cid: str):
        clocks.delete(cid)
        return {"ok": True}

    # ---------------------------------------------------------------- echoes
    @app.get("/api/echoes", dependencies=[api])
    def list_echoes():
        return echoes.list()

    @app.get("/api/echoes/clis", dependencies=[api])
    def echo_clis():
        return echoes.clis()

    @app.post("/api/echoes/validate", dependencies=[api])
    def validate_echo_api(body: EchoValidate):
        return {"models": echoes.models(body.base_url, body.api_key)}

    @app.post("/api/echoes", dependencies=[api], status_code=201)
    def create_echo(body: EchoBody):
        return echoes.create(body.model_dump(exclude_none=True))

    @app.get("/api/echoes/{echo_id}", dependencies=[api])
    def get_echo(echo_id: str):
        return echoes.get(echo_id)

    @app.patch("/api/echoes/{echo_id}", dependencies=[api])
    def update_echo(echo_id: str, body: EchoBody):
        return echoes.update(echo_id, body.model_dump(exclude_none=True))

    @app.post("/api/echoes/{echo_id}/copy", dependencies=[api], status_code=201)
    def copy_echo(echo_id: str):
        return echoes.copy(echo_id)

    @app.delete("/api/echoes/{echo_id}", dependencies=[api])
    def delete_echo(echo_id: str):
        echoes.delete(echo_id)
        return {"ok": True}

    @app.get("/api/echoes/{echo_id}/models", dependencies=[api])
    def echo_models(echo_id: str):
        return echoes.echo_models(echo_id)

    @app.post("/api/echoes/{echo_id}/run", dependencies=[api])
    def run_echo(echo_id: str, body: EchoRun):
        return echoes.run(echo_id, body.prompt, body.cwd)

    # ---------------------------------------------------------------- boards
    @app.get("/api/boards", dependencies=[api])
    def list_boards():
        return boards.list()

    @app.post("/api/boards", dependencies=[api], status_code=201)
    def create_board(body: BoardCreate):
        return boards.create(body.name, body.kind, body.config, body.template, body.icon)

    @app.get("/api/boards/sources/vault", dependencies=[api])
    def board_vault_candidates():
        return boards.vault_candidates()

    @app.get("/api/boards/sources/github", dependencies=[api])
    def board_github_projects():
        return boards.github_projects()

    @app.patch("/api/boards/{bid}", dependencies=[api])
    def update_board(bid: str, body: BoardUpdate):
        return boards.update(bid, body.name, body.icon, body.config, body.sort_order)

    @app.delete("/api/boards/{bid}", dependencies=[api])
    def delete_board(bid: str):
        boards.delete(bid)
        return {"ok": True}

    @app.get("/api/boards/{bid}/content", dependencies=[api])
    def board_content(bid: str):
        return boards.content(bid)

    @app.put("/api/boards/{bid}/content", dependencies=[api])
    def save_board_content(bid: str, body: BoardContent):
        return boards.save_content(bid, body.content)

    @app.get("/api/boards/{bid}/github", dependencies=[api])
    def github_board(bid: str):
        return boards.github_board(bid)

    @app.post("/api/boards/{bid}/github/move", dependencies=[api])
    def github_move(bid: str, body: GhMove):
        boards.github_move(bid, body.project_id, body.field_id, body.item_id, body.option_id)
        return {"ok": True}

    @app.post("/api/boards/{bid}/github/items", dependencies=[api], status_code=201)
    def github_add(bid: str, body: GhAdd):
        return {"id": boards.github_add(bid, body.project_id, body.field_id, body.title, body.body, body.option_id)}

    @app.post("/api/boards/{bid}/github/draft", dependencies=[api])
    def github_edit_draft(bid: str, body: GhDraft):
        boards.github_edit_draft(bid, body.draft_id, body.title, body.body)
        return {"ok": True}

    @app.post("/api/boards/{bid}/github/edit", dependencies=[api])
    def github_edit(bid: str, body: GhEdit):
        boards.github_edit(bid, body.kind, body.content_id, body.title, body.body)
        return {"ok": True}

    @app.post("/api/boards/{bid}/github/delete", dependencies=[api])
    def github_delete(bid: str, body: GhArchive):
        boards.github_delete(bid, body.project_id, body.item_id)
        return {"ok": True}

    @app.post("/api/boards/{bid}/github/columns", dependencies=[api])
    def github_column(bid: str, body: GhColumn):
        boards.github_column(bid, body.field_id, body.action, body.name, body.option_id)
        return {"ok": True}

    @app.post("/api/boards/{bid}/github/archive", dependencies=[api])
    def github_archive(bid: str, body: GhArchive):
        boards.github_archive(bid, body.project_id, body.item_id)
        return {"ok": True}

    @app.get("/api/events", dependencies=[api])
    def list_events(start: str, end: str, calendars_: str | None = Query(None, alias="calendars")):
        ids = [c for c in (calendars_ or "").split(",") if c] or None
        return calendars.events(start, end, ids)

    @app.patch("/api/events/{eid}", dependencies=[api])
    def update_event(eid: str, body: EventBody):
        return calendars.update_event(eid, body.model_dump(exclude_none=True))

    @app.delete("/api/events/{eid}", dependencies=[api])
    def delete_event(eid: str):
        calendars.delete_event(eid)
        return {"ok": True}

    # ---------------------------------------------------------------- live events
    @app.websocket("/api/events")
    async def events(ws: WebSocket):
        if token and not secrets.compare_digest(ws.query_params.get("token", ""), token):
            await ws.close(code=4401)
            return
        await ws.accept()
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict] = asyncio.Queue()
        unsubscribe = bus.subscribe(lambda ev: loop.call_soon_threadsafe(queue.put_nowait, ev))
        async def pump() -> None:
            while True:
                await ws.send_json(await queue.get())

        sender = asyncio.create_task(pump())
        try:
            # Reading notices disconnects (and server shutdown) even when no events flow.
            while True:
                await ws.receive_text()
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            sender.cancel()
            unsubscribe()

    # ---------------------------------------------------------------- web UI (server mode)
    if static_dir and Path(static_dir, "index.html").is_file():
        app.mount("/", StaticFiles(directory=str(static_dir), html=True), name="ui")

    return app


REF_RE = __import__("re").compile(r"^[A-Za-z0-9._/@+-]+$")


def _ref(value: Any) -> str:
    v = str(value or "").strip()
    if not v or v.startswith("-") or ".." in v or not REF_RE.match(v):
        raise RepoError(f"Invalid name: {v!r}")
    return v


def repo_command_argv(action: str, a: dict[str, Any]) -> list[str]:
    """Whitelisted git/gh actions the UI may run in a repo terminal."""
    if action == "checkout":
        return ["git", "switch", _ref(a.get("branch"))]
    if action == "checkout-remote":
        return ["git", "switch", "--track", _ref(a.get("branch"))]
    if action == "checkout-tag":
        return ["git", "switch", "--detach", _ref(a.get("tag"))]
    if action == "branch-create":
        return ["git", "switch", "-c", _ref(a.get("name")), _ref(a.get("from") or "HEAD")]
    if action == "branch-delete":
        return ["git", "branch", "-D" if a.get("force") else "-d", _ref(a.get("name"))]
    if action == "branch-delete-remote":
        remote, _, name = _ref(a.get("name")).partition("/")
        return ["git", "push", remote, "--delete", _ref(name)]
    if action == "push-branch":
        return ["git", "push", "-u", "origin", _ref(a.get("name"))]
    if action == "fetch":
        return ["git", "fetch", "--all", "--prune"]
    if action == "pull":
        return ["git", "pull", "--ff-only"]
    if action == "push":
        return ["git", "push"]
    if action == "tag-create":
        name, target = _ref(a.get("name")), _ref(a.get("target") or "HEAD")
        msg = str(a.get("message") or "").strip()
        return ["git", "tag", "-a", name, target, "-m", msg] if msg else ["git", "tag", name, target]
    if action == "tag-delete":
        return ["git", "tag", "-d", _ref(a.get("name"))]
    if action == "tag-push":
        return ["git", "push", "origin", f"refs/tags/{_ref(a.get('name'))}"]
    if action == "pr-checkout":
        return ["gh", "pr", "checkout", str(int(a.get("number")))]
    if action == "pr-create":
        argv = ["gh", "pr", "create", "--web"]
        if a.get("base"):
            argv += ["--base", _ref(a.get("base"))]
        if a.get("head"):
            argv += ["--head", _ref(a.get("head"))]
        return argv
    if action == "status":
        return ["git", "status"]
    raise RepoError(f"Unknown action: {action}")
