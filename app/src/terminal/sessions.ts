// xterm.js sessions, one per backend terminal. They live outside React so the
// scrollback and connection survive panel unmounts (switching modules).
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { terminalSocketUrl } from "../lib/api";
import { bridge, modKey } from "../lib/bridge";
import { isPosixShell, terminalKey } from "./keys";
import { DEFAULT_TERMINAL_LOOK, type TerminalLook, xtermTheme } from "./look";

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

let look: TerminalLook = DEFAULT_TERMINAL_LOOK;

export function terminalTheme() {
  return xtermTheme(look, cssVar("--accent", "#1a9cf0"));
}

function fontFamily() {
  const mono = look.fontFamily || cssVar("--font-mono", "");
  return `${mono ? `${mono}, ` : ""}"MesloLGS NF", "JetBrainsMono Nerd Font", "Hack Nerd Font", Menlo, Consolas, monospace`;
}

/** Shift+Enter: a new line instead of running the command. Sends ESC+CR (what Option+Enter
 *  sends), which zsh/bash insert as a line break and Claude Code / Codex treat as "newline". */
function newlineKey(e: KeyboardEvent): boolean {
  return e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
}

export class Session {
  readonly term: Terminal;
  readonly fit = new FitAddon();
  readonly host: HTMLDivElement;
  private ws: WebSocket | null = null;
  private disposed = false;
  private retry = 500;
  onExit?: () => void;
  /** The terminal's shell (from the backend), used to pick the line-editing key bytes. */
  shell?: string;

  constructor(readonly id: string) {
    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontSize: look.fontSize,
      lineHeight: look.lineHeight,
      allowTransparency: true,
      scrollback: 8000,
      fontFamily: fontFamily(),
      theme: terminalTheme(),
      macOptionIsMeta: true,
      // Hyperlinks printed by programs (OSC 8: Claude Code, gh, ls --hyperlink) open in the browser like plain
      // URLs. xterm's default handler asks with a confirm() dialog and window.open, which never opens anything here.
      linkHandler: { activate: (_e, url) => void bridge.openExternal(url) },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((_e, url) => bridge.openExternal(url)));
    this.host = document.createElement("div");
    this.host.className = "xterm-host";
    this.term.open(this.host);
    this.term.attachCustomKeyEventHandler((e) => {
      if (newlineKey(e)) {
        if (e.type === "keydown") this.send({ type: "input", data: "\x1b\r" });
        e.preventDefault();
        return false; // swallow keydown + keypress so xterm doesn't also send a plain Enter
      }
      const hit = terminalKey(e, {
        mac: modKey === "⌘",
        posix: isPosixShell(this.shell),
        fullscreen: this.term.buffer.active.type === "alternate",
      });
      if (!hit) return true;
      if (e.type === "keydown") {
        if ("send" in hit) {
          this.term.scrollToBottom();
          this.send({ type: "input", data: hit.send });
        } else if (hit.action === "top") this.term.scrollToTop();
        else if (hit.action === "bottom") this.term.scrollToBottom();
        else this.term.clear();
      }
      e.preventDefault();
      return false;
    });
    this.term.onData((data) => this.send({ type: "input", data }));
    this.term.onBinary((data) => this.send({ type: "input", data }));
    this.term.onResize(({ cols, rows }) => this.send({ type: "resize", cols, rows }));
    this.connect();
  }

  private connect() {
    if (this.disposed) return;
    const ws = new WebSocket(terminalSocketUrl(this.id));
    ws.binaryType = "arraybuffer";
    let first = true;
    ws.onopen = () => {
      this.retry = 500;
      this.send({ type: "resize", cols: this.term.cols, rows: this.term.rows });
    };
    ws.onmessage = (m) => {
      if (first) {
        // The backend replays its scrollback on (re)connect.
        first = false;
        this.term.reset();
      }
      this.term.write(typeof m.data === "string" ? m.data : new Uint8Array(m.data as ArrayBuffer));
    };
    ws.onclose = (e) => {
      this.ws = null;
      if (e.code === 4404) {
        this.onExit?.();
        return;
      }
      if (!this.disposed) setTimeout(() => this.connect(), (this.retry = Math.min(this.retry * 2, 8000)));
    };
    this.ws = ws;
  }

  /** Connected to the backend and the shell has switched on bracketed paste (its prompt is up), so a
   *  multi-line paste lands as one block instead of running line by line. */
  get readyForPaste() {
    return this.ws?.readyState === WebSocket.OPEN && this.term.modes.bracketedPasteMode;
  }

  private send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  attach(container: HTMLElement) {
    if (this.host.parentElement !== container) container.appendChild(this.host);
    this.fitNow();
  }

  fitNow() {
    if (!this.host.isConnected || this.host.clientWidth === 0) return;
    try {
      this.fit.fit();
    } catch {
      /* not visible yet */
    }
  }

  restyle() {
    this.term.options.theme = terminalTheme();
    this.term.options.fontFamily = fontFamily();
    this.term.options.fontSize = look.fontSize;
    this.term.options.lineHeight = look.lineHeight;
    this.fitNow();
  }

  dispose() {
    this.disposed = true;
    this.ws?.close();
    this.term.dispose();
    this.host.remove();
  }
}

const sessions = new Map<string, Session>();

export function getSession(id: string): Session {
  let s = sessions.get(id);
  if (!s) {
    s = new Session(id);
    sessions.set(id, s);
  }
  return s;
}

export function dropSession(id: string) {
  sessions.get(id)?.dispose();
  sessions.delete(id);
}

export function pruneSessions(alive: Set<string>) {
  for (const id of [...sessions.keys()]) if (!alive.has(id)) dropSession(id);
}

export function restyleSessions(next?: TerminalLook) {
  if (next) look = next;
  sessions.forEach((s) => s.restyle());
}
