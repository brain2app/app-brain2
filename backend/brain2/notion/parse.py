"""Reading Notion MCP tool results.

Notion's docs describe the tools in prose only, so these readers accept the shapes the
server is known or likely to return: structured JSON, or the text form of ``notion-fetch``::

    Here is the result of "view" for the Page with URL https://www.notion.so/... as of 2026-…:
    <page url="https://www.notion.so/...">
    <properties>{"title": "Meeting notes", ...}</properties>
    <content>
    ...markdown... <page url="https://www.notion.so/child">Child page</page> ...
    </content>
    </page>
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

ID_RE = re.compile(r"([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)
CHILD_RE = re.compile(r"<(page|database)\b([^>]*)>(.*?)</\1>", re.S)
ATTR_RE = re.compile(r'(\w[\w-]*)="([^"]*)"')
DATA_SOURCE_RE = re.compile(r"(collection://[0-9a-zA-Z-]+)")
FILE_REF_RE = re.compile(r"notion-file-block://[^\s)\"'>]+")


def page_id(url_or_id: str) -> str | None:
    """The 32-hex page id inside a Notion URL or id (dashes removed)."""
    m = None
    for m in ID_RE.finditer(url_or_id or ""):
        pass  # the last id in a URL is the page (earlier ones can be workspace/parent slugs)
    return m.group(1).replace("-", "").lower() if m else None


@dataclass
class Child:
    kind: str  # "page" | "database"
    url: str
    title: str


@dataclass
class Page:
    id: str
    url: str
    title: str
    kind: str = "page"  # "page" | "database"
    markdown: str = ""
    properties: dict[str, Any] = field(default_factory=dict)
    edited: str | None = None
    children: list[Child] = field(default_factory=list)
    data_sources: list[str] = field(default_factory=list)


def _tag(text: str, name: str) -> str | None:
    m = re.search(rf"<{name}\b[^>]*>(.*?)</{name}>", text, re.S)
    return m.group(1).strip("\n") if m else None


def _attrs(s: str) -> dict[str, str]:
    return dict(ATTR_RE.findall(s or ""))


def children_of(markdown: str) -> list[Child]:
    out, seen = [], set()
    for kind, attrs, inner in CHILD_RE.findall(markdown or ""):
        url = _attrs(attrs).get("url", "")
        if not url or url in seen or not page_id(url):
            continue
        seen.add(url)
        out.append(Child(kind, url, re.sub(r"<[^>]+>", "", inner).strip() or "Untitled"))
    return out


def _title_from_props(props: dict[str, Any]) -> str | None:
    for key in ("title", "Title", "Name", "name"):
        v = props.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None


def fetched(result: dict[str, Any], url: str) -> Page:
    """A ``notion-fetch`` result as a Page (works for pages and databases)."""
    data, text = result.get("data"), result.get("text") or ""
    if isinstance(data, dict):
        body = data.get("text") or data.get("content") or data.get("markdown") or ""
        if isinstance(body, str) and ("<page" in body or "<database" in body):
            text = body  # the structured form wraps the same tagged text
        elif isinstance(body, str):
            props = data.get("properties") if isinstance(data.get("properties"), dict) else {}
            md = body
            return Page(
                id=page_id(data.get("id") or data.get("url") or url) or "", url=data.get("url") or url,
                title=data.get("title") or _title_from_props(props) or "Untitled",
                kind="database" if str(data.get("type", "")).startswith(("database", "data_source")) else "page",
                markdown=md, properties=props, edited=data.get("page_last_edited_at") or data.get("last_edited_time"),
                children=children_of(md), data_sources=sorted(set(DATA_SOURCE_RE.findall(md))))
    # Tagged text form
    kind = "database" if re.search(r"<database\b", text) and not re.search(r"^\s*<page\b", text, re.M) else "page"
    outer = re.search(rf"<{kind}\b([^>]*)>", text)
    real_url = _attrs(outer.group(1)).get("url", url) if outer else url
    props: dict[str, Any] = {}
    raw_props = _tag(text, "properties")
    if raw_props:
        try:
            props = json.loads(raw_props)
        except ValueError:
            props = {}
    content = _tag(text, "content")
    if content is None:  # no wrapper: everything after the header line
        content = re.sub(r"^Here is the result of .*?:\n", "", text, count=1, flags=re.S)
    title = _title_from_props(props) or (_attrs(outer.group(1)).get("title") if outer else None)
    if not title:
        h = re.search(r"^#\s+(.+)$", content, re.M)
        title = h.group(1).strip() if h else "Untitled"
    edited = None
    m = re.search(r" as of ([0-9T:.\-+Z]+)", text)
    if m:
        edited = m.group(1).rstrip(":")
    return Page(id=page_id(real_url) or page_id(url) or "", url=real_url, title=title, kind=kind,
                markdown=content.strip("\n"), properties={k: v for k, v in props.items() if k not in ("title",)},
                edited=edited, children=children_of(content), data_sources=sorted(set(DATA_SOURCE_RE.findall(text))))


def listed(result: dict[str, Any]) -> tuple[list[Child], str | None]:
    """Items and next cursor from notion-list-* / search results."""
    data, items, cursor = result.get("data"), [], None
    if isinstance(data, dict):
        cursor = data.get("nextCursor") or data.get("next_cursor")
        raw = data.get("results") or data.get("pages") or data.get("items") or []
    elif isinstance(data, list):
        raw = data
    else:
        raw = []
    for it in raw:
        if not isinstance(it, dict) or not it.get("url"):
            continue
        kind = "database" if str(it.get("type", "page")).startswith(("database", "data_source")) else "page"
        items.append(Child(kind, it["url"], (it.get("title") or "Untitled").strip() or "Untitled"))
    if not items:  # text form: fall back to tagged children / bare URLs
        items = children_of(result.get("text") or "")
        if not items:
            for url in re.findall(r"https://www\.notion\.so/[^\s)\"'<>]+", result.get("text") or ""):
                if page_id(url) and url not in {i.url for i in items}:
                    items.append(Child("page", url, "Untitled"))
    return items, cursor


def rows(result: dict[str, Any]) -> list[dict[str, Any]]:
    """Rows from notion-query-data-sources (each with a url and its properties)."""
    data = result.get("data")
    raw = data.get("results") if isinstance(data, dict) else data if isinstance(data, list) else None
    if raw is None:
        try:
            raw = json.loads(_tag(result.get("text") or "", "results") or "[]")
        except ValueError:
            raw = []
    out = []
    for r in raw or []:
        if not isinstance(r, dict):
            continue
        url = r.get("url") or r.get("id") or ""
        props = r.get("properties") if isinstance(r.get("properties"), dict) else {
            k: v for k, v in r.items() if k not in ("url", "id")}
        if page_id(str(url)):
            out.append({"url": str(url), "properties": props})
    return out


def file_refs(markdown: str) -> list[str]:
    return sorted(set(FILE_REF_RE.findall(markdown or "")))
