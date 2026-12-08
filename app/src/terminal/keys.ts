// OS line-editing shortcuts for the terminal. xterm.js sends raw escape sequences for keys like
// Cmd+Left or Ctrl+Left that most shells don't bind, so the cursor didn't move. Here they're
// translated to the bytes the shell's line editor understands (readline / zle emacs bindings),
// matching what macOS Terminal, iTerm2 and VS Code do.

/** What a key press turns into: bytes for the shell, or a terminal action. */
export type KeyResult = { send: string } | { action: "top" | "bottom" | "clear" };

export interface KeyContext {
  mac: boolean;
  /** POSIX shell (bash, zsh, fish…). PowerShell and cmd already handle the native sequences. */
  posix: boolean;
  /** A full-screen app (vim, less, htop…) is running: it gets the raw keys. */
  fullscreen: boolean;
}

type Key = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const ESC = "\x1b";
const LINE_START = "\x01"; // Ctrl+A
const LINE_END = "\x05"; // Ctrl+E
const WORD_BACK = `${ESC}b`;
const WORD_FORWARD = `${ESC}f`;
const KILL_TO_START = "\x15"; // Ctrl+U
const KILL_TO_END = "\x0b"; // Ctrl+K
const KILL_WORD_BACK = `${ESC}\x7f`;
const KILL_WORD_FORWARD = `${ESC}d`;

export function terminalKey(e: Key, ctx: KeyContext): KeyResult | null {
  if (e.shiftKey) return null; // Shift+… is selection / other bindings
  const only = (m: "meta" | "ctrl" | "alt") =>
    e.metaKey === (m === "meta") && e.ctrlKey === (m === "ctrl") && e.altKey === (m === "alt");

  if (ctx.mac) {
    // Scrollback and clear work in every program, like Terminal.app.
    if (only("meta") && e.key === "ArrowUp") return { action: "top" };
    if (only("meta") && e.key === "ArrowDown") return { action: "bottom" };
    if (only("meta") && e.key.toLowerCase() === "k") return { action: "clear" };
    if (ctx.fullscreen || !ctx.posix) return null;
    if (only("meta")) {
      if (e.key === "ArrowLeft") return { send: LINE_START };
      if (e.key === "ArrowRight") return { send: LINE_END };
      if (e.key === "Backspace") return { send: KILL_TO_START };
      if (e.key === "Delete") return { send: KILL_TO_END };
    }
    if (only("alt")) {
      if (e.key === "ArrowLeft") return { send: WORD_BACK };
      if (e.key === "ArrowRight") return { send: WORD_FORWARD };
      if (e.key === "Backspace") return { send: KILL_WORD_BACK };
      if (e.key === "Delete") return { send: KILL_WORD_FORWARD };
    }
    return null;
  }

  // Windows / Linux
  if (ctx.fullscreen || !ctx.posix) return null;
  const none = !e.metaKey && !e.ctrlKey && !e.altKey;
  if (none && e.key === "Home") return { send: LINE_START };
  if (none && e.key === "End") return { send: LINE_END };
  if (only("ctrl") || only("alt")) {
    if (e.key === "ArrowLeft") return { send: WORD_BACK };
    if (e.key === "ArrowRight") return { send: WORD_FORWARD };
  }
  if (only("ctrl")) {
    if (e.key === "Backspace") return { send: KILL_WORD_BACK };
    if (e.key === "Delete") return { send: KILL_WORD_FORWARD };
  }
  return null;
}

/** PowerShell and cmd read the native key sequences themselves (PSReadLine). */
export function isPosixShell(shell: string | undefined): boolean {
  if (!shell) return true;
  const name = shell.split(/[\\/]/).pop()!.toLowerCase();
  return !/^(pwsh|powershell|cmd)(\.exe)?$/.test(name);
}
