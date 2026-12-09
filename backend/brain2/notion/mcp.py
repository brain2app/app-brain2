"""Client for Notion's hosted MCP server (https://mcp.notion.com/mcp) — the same official
connection ChatGPT, Claude and Gemini use.

Sign-in is OAuth 2.0 authorization code + PKCE with dynamic client registration: BRAIN2
registers itself on the fly (a public client, no secret), so nobody has to create a Notion
app. Access tokens last ~8 hours; refresh tokens rotate on every use (reusing an old one can
revoke the whole grant), so every new token set is handed to ``save`` immediately.

Transport: MCP Streamable HTTP — JSON-RPC over POST, answered with JSON or an SSE stream.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets as pysecrets
import threading
import time
from typing import Any, Callable
from urllib.parse import urlencode

import httpx

SERVER = "https://mcp.notion.com/mcp"
ISSUER = "https://mcp.notion.com"
AUTHORIZE = f"{ISSUER}/authorize"
TOKEN = f"{ISSUER}/token"
REGISTER = f"{ISSUER}/register"
PROTOCOL = "2025-06-18"
TIMEOUT = httpx.Timeout(60.0, connect=15.0)


class NotionError(Exception):
    status = 400


class NotionAuthError(NotionError):
    """The sign-in is gone (revoked/expired refresh token): the user must reconnect."""


class RateLimited(NotionError):
    status = 429


# ---------------------------------------------------------------------------- OAuth
def pkce_pair() -> tuple[str, str]:
    verifier = pysecrets.token_urlsafe(64)[:96]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    return verifier, challenge


def register_client(redirect_uri: str, http: httpx.Client) -> dict[str, Any]:
    """Dynamic client registration (RFC 7591): a public client, one per sign-in."""
    r = http.post(REGISTER, json={
        "client_name": "BRAIN2",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    })
    if r.status_code >= 400:
        raise NotionError(f"Notion refused the app registration ({r.status_code}): {r.text[:200]}")
    data = r.json()
    if not data.get("client_id"):
        raise NotionError("Notion did not return a client ID")
    return {k: data[k] for k in ("client_id", "client_secret") if data.get(k)}


def authorize_url(client_id: str, redirect_uri: str, state: str, challenge: str) -> str:
    return AUTHORIZE + "?" + urlencode({
        "response_type": "code", "client_id": client_id, "redirect_uri": redirect_uri, "state": state,
        "code_challenge": challenge, "code_challenge_method": "S256", "resource": SERVER,
    })


def _token(http: httpx.Client, client: dict[str, Any], data: dict[str, str]) -> dict[str, Any]:
    data = {**data, "client_id": client["client_id"], "resource": SERVER}
    if client.get("client_secret"):
        data["client_secret"] = client["client_secret"]
    r = http.post(TOKEN, data=data, headers={"Accept": "application/json"})
    try:
        body = r.json()
    except ValueError:
        body = {}
    if r.status_code >= 400 or not body.get("access_token"):
        msg = body.get("error_description") or body.get("error") or r.text[:200]
        if body.get("error") in ("invalid_grant", "invalid_client", "unauthorized_client"):
            raise NotionAuthError(f"The Notion sign-in expired — reconnect ({msg})")
        raise NotionError(f"Notion sign-in failed: {msg}")
    out = {**client, "access_token": body["access_token"],
           "refresh_token": body.get("refresh_token") or data.get("refresh_token"),
           "expires_at": time.time() + float(body.get("expires_in") or 3600) - 60}
    return out


def exchange_code(http: httpx.Client, client: dict[str, Any], code: str, verifier: str, redirect_uri: str) -> dict:
    return _token(http, client, {"grant_type": "authorization_code", "code": code, "code_verifier": verifier,
                                 "redirect_uri": redirect_uri})


def refresh(http: httpx.Client, tokens: dict[str, Any]) -> dict[str, Any]:
    if not tokens.get("refresh_token"):
        raise NotionAuthError("The Notion sign-in expired — reconnect")
    return _token(http, tokens, {"grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]})


# ---------------------------------------------------------------------------- MCP session
def _messages(r: httpx.Response) -> list[dict[str, Any]]:
    """JSON-RPC messages from a JSON body or an SSE stream."""
    ctype = r.headers.get("content-type", "")
    if "text/event-stream" in ctype:
        out, data = [], []
        for line in r.text.splitlines():
            if line.startswith("data:"):
                data.append(line[5:].lstrip())
            elif not line.strip() and data:
                try:
                    out.append(json.loads("\n".join(data)))
                except ValueError:
                    pass
                data = []
        if data:
            try:
                out.append(json.loads("\n".join(data)))
            except ValueError:
                pass
        return out
    if not r.content:
        return []
    body = r.json()
    return body if isinstance(body, list) else [body]


class NotionMCP:
    """One authenticated MCP session. ``tokens`` is the stored token set; ``save`` persists rotations."""

    def __init__(self, tokens: dict[str, Any], save: Callable[[dict[str, Any]], None],
                 http: httpx.Client | None = None, server: str = SERVER):
        self.tokens = dict(tokens)
        self.save = save
        self.http = http or httpx.Client(timeout=TIMEOUT)
        self.server = server
        self.session_id: str | None = None
        self._id = 0
        self._lock = threading.Lock()
        self._tools: list[dict[str, Any]] | None = None

    def close(self) -> None:
        if self.session_id:
            try:
                self.http.delete(self.server, headers=self._headers())
            except httpx.HTTPError:
                pass
        self.http.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    # ------------------------------------------------------------ auth
    def _fresh(self, force: bool = False) -> None:
        if force or self.tokens.get("expires_at", 0) <= time.time():
            self.tokens = refresh(self.http, self.tokens)
            self.save(self.tokens)  # rotation: persist before anything else can fail

    def _headers(self) -> dict[str, str]:
        h = {"Authorization": f"Bearer {self.tokens['access_token']}", "Accept": "application/json, text/event-stream",
             "Content-Type": "application/json", "MCP-Protocol-Version": PROTOCOL}
        if self.session_id:
            h["Mcp-Session-Id"] = self.session_id
        return h

    # ------------------------------------------------------------ JSON-RPC
    def _post(self, payload: dict[str, Any], retry_auth: bool = True) -> httpx.Response:
        self._fresh()
        r = self.http.post(self.server, json=payload, headers=self._headers())
        if r.status_code == 401 and retry_auth:
            self._fresh(force=True)
            return self._post(payload, retry_auth=False)
        if r.status_code == 401:
            raise NotionAuthError("Notion rejected the sign-in — reconnect")
        if r.status_code == 404 and self.session_id:  # session expired: start a new one
            self.session_id = None
            self._initialize()
            return self._post(payload, retry_auth)
        if r.status_code == 429:
            raise RateLimited("Notion rate limit reached — try again in a moment")
        if r.status_code >= 400:
            raise NotionError(f"Notion error {r.status_code}: {r.text[:300]}")
        return r

    def _request(self, method: str, params: dict[str, Any] | None = None) -> Any:
        with self._lock:
            if not self.session_id and method != "initialize":
                self._initialize()
            self._id += 1
            rid = self._id
            r = self._post({"jsonrpc": "2.0", "id": rid, "method": method, **({"params": params} if params else {})})
        for msg in _messages(r):
            if msg.get("id") == rid:
                if "error" in msg:
                    err = msg["error"]
                    raise NotionError(err.get("message") or str(err))
                return msg.get("result")
        raise NotionError(f"No answer from Notion for {method}")

    def _initialize(self) -> None:
        self._id += 1
        r = self._post({"jsonrpc": "2.0", "id": self._id, "method": "initialize", "params": {
            "protocolVersion": PROTOCOL, "capabilities": {},
            "clientInfo": {"name": "BRAIN2", "version": "1"}}})
        self.session_id = r.headers.get("mcp-session-id") or self.session_id
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    # ------------------------------------------------------------ tools
    def tools(self) -> list[dict[str, Any]]:
        if self._tools is None:
            out, cursor = [], None
            while True:
                res = self._request("tools/list", {"cursor": cursor} if cursor else None) or {}
                out += res.get("tools") or []
                cursor = res.get("nextCursor")
                if not cursor:
                    break
            self._tools = out
        return self._tools

    def call(self, name: str, arguments: dict[str, Any] | None = None, retries: int = 4) -> dict[str, Any]:
        """Call a tool; returns {"text": joined text content, "data": parsed JSON if the text is JSON, "raw": result}."""
        for attempt in range(retries + 1):
            try:
                res = self._request("tools/call", {"name": name, "arguments": arguments or {}}) or {}
            except RateLimited:
                if attempt == retries:
                    raise
                time.sleep(2 ** attempt)
                continue
            text = "\n".join(c.get("text", "") for c in res.get("content") or [] if c.get("type") == "text")
            data = res.get("structuredContent")
            if data is None:
                try:
                    data = json.loads(text) if text.strip()[:1] in ("{", "[") else None
                except ValueError:
                    data = None
            if res.get("isError"):
                low = text.lower()
                if "rate" in low and "limit" in low and attempt < retries:
                    time.sleep(2 ** attempt)
                    continue
                raise NotionError(text[:500] or f"{name} failed")
            return {"text": text, "data": data, "raw": res}
        raise NotionError(f"{name} failed")
