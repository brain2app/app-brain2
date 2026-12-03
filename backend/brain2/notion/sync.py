"""Notion as a vault: a local folder mirror of a Notion workspace (or one page tree).

Layout (Obsidian-style "folder notes")::

    Work/                     a page with sub-pages becomes a folder…
      Work.md                 …holding its own text
      Meeting notes.md        a leaf page
      Projects/               a database becomes a folder
        Projects.md           index of its rows
        Website redesign.md   a row; its fields are the note's properties
    attachments/              images and files from pages, downloaded

Pull rules (local work is never lost):
  * new page → written;
  * page changed in Notion and the local file untouched since the last sync → updated;
  * local file edited → kept; if Notion changed too, Notion's text lands next to it as
    "<name> (Notion).md";
  * file deleted locally → not re-created until the page changes in Notion again.

State lives in ``<vault>/.brain2/notion.json`` (path, hashes and edit times per page).
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlparse

import httpx

from . import parse as NP
from .mcp import NotionError, NotionMCP

MAX_PAGES = 2000
MAX_DEPTH = 12
FILE_HOSTS = ("notion-static.com", "notion.so", "notionusercontent.com", "amazonaws.com", "notion.site")
IMG_RE = re.compile(r"(!?\[[^\]]*\]\()(https?://[^)\s]+)(\))")


class NotionSyncError(Exception):
    status = 400


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def safe_name(title: str) -> str:
    name = re.sub(r'[\\/:*?"<>|#^\[\]\x00-\x1f]', "-", title).strip(" .") or "Untitled"
    return name[:120]


def _yaml_value(v: Any) -> str:
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return str(v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if v is None:
        return '""'
    if isinstance(v, list):
        return "[" + ", ".join(_yaml_value(x) for x in v) + "]"
    if isinstance(v, dict):
        v = v.get("name") or v.get("title") or json.dumps(v, ensure_ascii=False)
    return json.dumps(str(v), ensure_ascii=False)


def frontmatter(props: dict[str, Any], url: str) -> str:
    lines = ["---"]
    for k, v in props.items():
        if k.lower() in ("title", "notion-url"):
            continue
        key = k if re.match(r"^[\w -]+$", k) else json.dumps(k, ensure_ascii=False)
        lines.append(f"{key}: {_yaml_value(v)}")
    lines.append(f"notion-url: {url}")
    lines.append("---")
    return "\n".join(lines) + "\n"


class _Node:
    def __init__(self, page: NP.Page, parent: "_Node | None"):
        self.page, self.parent = page, parent
        self.kids: list[_Node] = []
        self.rows: list[_Node] = []
        self.row_props: dict[str, Any] | None = None
        self.folder: str = ""  # vault-relative folder that holds this node's note
        self.path: str = ""  # vault-relative note path

    @property
    def is_folder(self) -> bool:
        return bool(self.kids or self.rows) or self.page.kind == "database"


class NotionVaultSync:
    def __init__(self, vaults, accounts, publish: Callable[[dict], None] | None = None,
                 client: Callable[[str], NotionMCP] | None = None,
                 downloader: Callable[[], httpx.Client] | None = None):
        self.vaults = vaults
        self.accounts = accounts
        self.publish = publish or (lambda ev: None)
        self.client = client or accounts.notion
        self.downloader = downloader or (lambda: httpx.Client(timeout=60, follow_redirects=True))
        self._locks: dict[str, threading.Lock] = {}
        self._status: dict[str, dict[str, Any]] = {}

    # ---------------------------------------------------------------- config
    def connection(self, vault_id: str) -> dict[str, Any] | None:
        conn = (self.vaults.get_vault(vault_id).get("connections") or {}).get("notion") or []
        if not conn:
            return None
        return {"account_id": conn[0], "root": conn[1] if len(conn) > 1 and conn[1] else None}

    def attach(self, vault_id: str, account_id: str | None, root: str | None = None) -> dict[str, Any]:
        v = self.vaults.get_vault(vault_id)
        connections = dict(v.get("connections") or {})
        if account_id:
            self.accounts.get(account_id)  # 404 when unknown
            if root and not NP.page_id(root):
                raise NotionSyncError("That doesn't look like a Notion page link")
            connections["notion"] = [account_id, root or ""]
        else:
            connections.pop("notion", None)
        self.vaults.update_vault(vault_id, connections=connections)
        self.publish({"type": "vaults.changed"})
        return self.status(vault_id)

    def status(self, vault_id: str) -> dict[str, Any]:
        state = self._load_state(self.vaults.root(vault_id))
        return {"connection": self.connection(vault_id), "last_sync": state.get("last_sync"),
                "pages": len(state.get("pages") or {}), **self._status.get(vault_id, {"state": "idle"})}

    def top_pages(self, account_id: str) -> list[dict[str, str]]:
        """Pages the user can pick as the vault's root (sidebar: private + shared)."""
        with self.client(account_id) as mcp:
            return [{"url": c.url, "title": c.title, "kind": c.kind} for c in self._top(mcp)]

    # ---------------------------------------------------------------- state
    @staticmethod
    def _state_path(root: Path) -> Path:
        return root / ".brain2" / "notion.json"

    def _load_state(self, root: Path) -> dict[str, Any]:
        try:
            return json.loads(self._state_path(root).read_text("utf-8"))
        except (OSError, ValueError):
            return {"pages": {}}

    def _save_state(self, root: Path, state: dict[str, Any]) -> None:
        p = self._state_path(root)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=1, ensure_ascii=False), "utf-8")
        tmp.replace(p)

    # ---------------------------------------------------------------- sync
    def start(self, vault_id: str) -> dict[str, Any]:
        """Run a pull in the background; progress arrives as ``notion.sync`` events."""
        if not self.connection(vault_id):
            raise NotionSyncError("This vault isn't connected to Notion")
        lock = self._locks.setdefault(vault_id, threading.Lock())
        if lock.locked():
            raise NotionSyncError("A Notion sync of this vault is already running")
        threading.Thread(target=self.pull, args=(vault_id,), daemon=True).start()
        return {"started": True}

    def _progress(self, vault_id: str, **info: Any) -> None:
        self._status[vault_id] = info
        self.publish({"type": "notion.sync", "vault_id": vault_id, **info})

    def pull(self, vault_id: str) -> dict[str, Any]:
        lock = self._locks.setdefault(vault_id, threading.Lock())
        if not lock.acquire(blocking=False):
            raise NotionSyncError("A Notion sync of this vault is already running")
        try:
            self._progress(vault_id, state="running", fetched=0)
            result = self._pull(vault_id)
            self._progress(vault_id, state="done", **result)
            return result
        except Exception as e:  # noqa: BLE001 - shown to the user
            self._progress(vault_id, state="error", error=str(e))
            if isinstance(e, (NotionError, NotionSyncError)):
                raise
            raise NotionSyncError(str(e)) from e
        finally:
            lock.release()

    def _top(self, mcp: NotionMCP) -> list[NP.Child]:
        items: list[NP.Child] = []
        for tool in ("notion-list-private-pages", "notion-list-shared-pages"):
            cursor = None
            for _ in range(50):
                args: dict[str, Any] = {"limit": 100}
                if cursor:
                    args["cursor"] = cursor
                try:
                    found, cursor = NP.listed(mcp.call(tool, args))
                except NotionError:
                    break
                items += found
                if not cursor or not found:
                    break
        seen, out = set(), []
        for c in items:
            pid = NP.page_id(c.url)
            if pid and pid not in seen:
                seen.add(pid)
                out.append(c)
        return out

    def _crawl(self, vault_id: str, mcp: NotionMCP, roots: list[NP.Child]) -> list[_Node]:
        seen: set[str] = set()
        count = 0

        def fetch(url: str, parent: _Node | None, depth: int, row_props: dict | None = None) -> _Node | None:
            nonlocal count
            pid = NP.page_id(url)
            if not pid or pid in seen or count >= MAX_PAGES or depth > MAX_DEPTH:
                return None
            seen.add(pid)
            page = NP.fetched(mcp.call("notion-fetch", {"id": url, "include_file_urls": True}), url)
            page.id = page.id or pid
            count += 1
            if count % 10 == 0:
                self._progress(vault_id, state="running", fetched=count)
            node = _Node(page, parent)
            node.row_props = row_props
            for child in page.children:
                kid = fetch(child.url, node, depth + 1)
                if kid:
                    node.kids.append(kid)
            for ds in page.data_sources:
                try:
                    res = mcp.call("notion-query-data-sources", {"mode": "rows", "data_source_url": ds, "limit": 100})
                except NotionError:
                    continue
                for row in NP.rows(res):
                    kid = fetch(row["url"], node, depth + 1, row["properties"])
                    if kid:
                        node.rows.append(kid)
            return node

        return [n for n in (fetch(r.url, None, 0) for r in roots) if n]

    def _layout(self, nodes: list[_Node], folder: str = "") -> list[_Node]:
        flat: list[_Node] = []
        used: set[str] = set()
        for n in nodes:
            base = safe_name(n.page.title)
            name, i = base, 2
            while name.lower() in used:
                name, i = f"{base} ({i})", i + 1
            used.add(name.lower())
            if n.is_folder:
                n.folder = f"{folder}{name}/"
                n.path = f"{n.folder}{name}.md"
                flat.append(n)
                flat += self._layout(n.kids + n.rows, n.folder)
            else:
                n.folder = folder
                n.path = f"{folder}{name}.md"
                flat.append(n)
        return flat

    def _render(self, n: _Node, by_id: dict[str, _Node], attachments: dict[str, str]) -> str:
        page = n.page

        def link(m: re.Match) -> str:
            target = by_id.get(NP.page_id(NP._attrs(m.group(2)).get("url", "")) or "")  # noqa: SLF001
            label = re.sub(r"<[^>]+>", "", m.group(3)).strip() or "Untitled"
            if not target:
                return f"[{label}]({NP._attrs(m.group(2)).get('url', '')})"  # noqa: SLF001
            return f"[[{target.path[:-3]}|{label}]]"

        body = NP.CHILD_RE.sub(link, page.markdown)
        def attach(m: re.Match) -> str:
            # Downloaded files are embedded by name (resolves from any folder, like Obsidian).
            name = attachments.get(m.group(2))
            if not name:
                return m.group(0)
            label = m.group(1)[m.group(1).index("[") + 1:-2]
            return f"![[{name}]]" if m.group(1).startswith("!") else f"[[{name}|{label or name}]]"

        body = IMG_RE.sub(attach, body)
        if page.kind == "database" or n.rows:
            rows = "\n".join(f"- [[{r.path[:-3]}|{r.page.title}]]" for r in n.rows)
            body = (body.strip() + "\n\n" if body.strip() else "") + (rows or "_No rows._")
        props = dict(n.row_props or {})
        props.update({k: v for k, v in page.properties.items() if k not in props})
        return frontmatter(props, page.url) + "\n" + body.strip() + "\n"

    def _download(self, root: Path, nodes: list[_Node]) -> dict[str, str]:
        """Images/files: Notion's signed URLs expire within minutes, so they're saved into attachments/."""
        out: dict[str, str] = {}
        urls = {u for n in nodes for _, u, _ in IMG_RE.findall(n.page.markdown)
                if any(h in urlparse(u).netloc for h in FILE_HOSTS)}
        if not urls:
            return out
        folder = root / "attachments"
        folder.mkdir(exist_ok=True)
        with self.downloader() as http:
            for u in sorted(urls):
                name = safe_name(unquote(Path(urlparse(u).path).name) or "file")
                stem, dot, ext = name.rpartition(".")
                key = hashlib.sha1(urlparse(u).path.encode()).hexdigest()[:8]
                fname = f"{stem or name}-{key}{dot}{ext}" if dot else f"{name}-{key}"
                dest = folder / fname
                if not dest.exists():
                    try:
                        r = http.get(u)
                        if r.status_code != 200:
                            continue
                        dest.write_bytes(r.content)
                    except httpx.HTTPError:
                        continue
                out[u] = fname
        return out

    def _pull(self, vault_id: str) -> dict[str, Any]:
        conn = self.connection(vault_id) or {}
        root = self.vaults.root(vault_id)
        state = self._load_state(root)
        pages: dict[str, dict[str, Any]] = state.setdefault("pages", {})
        with self.client(conn["account_id"]) as mcp:
            roots = [NP.Child("page", conn["root"], "")] if conn.get("root") else self._top(mcp)
            if not roots:
                raise NotionSyncError("Notion shared no pages with BRAIN2 — reconnect and pick pages to share")
            tree = self._crawl(vault_id, mcp, roots)
        flat = self._layout(tree)
        by_id = {n.page.id: n for n in flat}
        attachments = self._download(root, flat)
        stats = {"pages": len(flat), "created": 0, "updated": 0, "kept_local": 0, "conflicts": 0, "moved": 0}
        changed: list[str] = []
        for n in flat:
            text = self._render(n, by_id, attachments)
            st = pages.get(n.page.id)
            dest = root / n.path
            notion_hash = sha(text)
            if st and st.get("path") != n.path:  # renamed/moved in Notion
                old = root / st["path"]
                if old.exists() and sha(old.read_text("utf-8")) == st.get("hash") and not dest.exists():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    old.rename(dest)
                    stats["moved"] += 1
                    changed += [st["path"], n.path]
            if not dest.exists():
                if st and st.get("notion_hash") == notion_hash and st.get("path") == n.path:
                    continue  # deleted locally and unchanged in Notion: respect the deletion
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(text, "utf-8")
                pages[n.page.id] = {"path": n.path, "hash": notion_hash, "notion_hash": notion_hash,
                                    "url": n.page.url, "title": n.page.title, "edited": n.page.edited}
                stats["created"] += 1
                changed.append(n.path)
                continue
            local = dest.read_text("utf-8")
            local_hash = sha(local)
            if local_hash == notion_hash:
                pages[n.page.id] = {**(st or {}), "path": n.path, "hash": notion_hash, "notion_hash": notion_hash,
                                    "url": n.page.url, "title": n.page.title, "edited": n.page.edited}
                continue
            untouched = st is not None and local_hash == st.get("hash")
            if untouched:
                dest.write_text(text, "utf-8")
                pages[n.page.id] = {**st, "path": n.path, "hash": notion_hash, "notion_hash": notion_hash,
                                    "url": n.page.url, "title": n.page.title, "edited": n.page.edited}
                stats["updated"] += 1
                changed.append(n.path)
            elif st is not None and st.get("notion_hash") == notion_hash:
                stats["kept_local"] += 1  # only edited here (pushing comes next)
            else:
                copy = dest.with_name(f"{dest.stem} (Notion){dest.suffix}")
                copy.write_text(text, "utf-8")
                rel = copy.relative_to(root).as_posix()
                # "hash" keeps the last synced text, so the local file still counts as edited and the
                # next pull never overwrites it.
                pages[n.page.id] = {**(st or {"hash": ""}), "path": n.path, "notion_hash": notion_hash,
                                    "url": n.page.url, "title": n.page.title, "edited": n.page.edited,
                                    "conflict": rel}
                stats["conflicts"] += 1
                changed.append(rel)
        state["last_sync"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        state["account_id"] = conn["account_id"]
        self._save_state(root, state)
        if changed:
            try:
                self.vaults.index_vault(vault_id)
            except Exception:  # noqa: BLE001 - the watcher catches up anyway
                pass
            self.publish({"type": "vault.changed", "vault_id": vault_id, "paths": changed, "origin": "notion"})
        return stats


def probe(mcp: NotionMCP, limit: int = 3) -> dict[str, Any]:
    """Raw samples of every tool BRAIN2 relies on (for diagnosing format changes)."""
    out: dict[str, Any] = {"at": time.time(), "tools": [{"name": t.get("name"), "input": t.get("inputSchema")}
                                                        for t in mcp.tools()]}
    for tool in ("notion-list-private-pages", "notion-list-shared-pages"):
        try:
            r = mcp.call(tool, {"limit": limit})
            out[tool] = {"text": r["text"][:6000], "data": r["data"]}
        except NotionError as e:
            out[tool] = {"error": str(e)}
    first = next((c for t in ("notion-list-private-pages", "notion-list-shared-pages")
                  for c in NP.listed({"text": out.get(t, {}).get("text", ""), "data": out.get(t, {}).get("data")})[0]), None)
    if first:
        try:
            r = mcp.call("notion-fetch", {"id": first.url, "include_file_urls": True})
            out["notion-fetch"] = {"url": first.url, "text": r["text"][:12000], "data": r["data"]}
        except NotionError as e:
            out["notion-fetch"] = {"error": str(e)}
    return out
