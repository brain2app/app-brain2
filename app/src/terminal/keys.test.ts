import { describe, expect, it } from "vitest";
import { isPosixShell, terminalKey } from "./keys";

const k = (key: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({
  key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods,
});
const mac = { mac: true, posix: true, fullscreen: false };
const linux = { mac: false, posix: true, fullscreen: false };

describe("terminal line-editing keys", () => {
  it("maps the macOS shortcuts", () => {
    expect(terminalKey(k("ArrowLeft", { metaKey: true }), mac)).toEqual({ send: "\x01" });
    expect(terminalKey(k("ArrowRight", { metaKey: true }), mac)).toEqual({ send: "\x05" });
    expect(terminalKey(k("ArrowLeft", { altKey: true }), mac)).toEqual({ send: "\x1bb" });
    expect(terminalKey(k("ArrowRight", { altKey: true }), mac)).toEqual({ send: "\x1bf" });
    expect(terminalKey(k("Backspace", { metaKey: true }), mac)).toEqual({ send: "\x15" });
    expect(terminalKey(k("Backspace", { altKey: true }), mac)).toEqual({ send: "\x1b\x7f" });
    expect(terminalKey(k("ArrowUp", { metaKey: true }), mac)).toEqual({ action: "top" });
    expect(terminalKey(k("k", { metaKey: true }), mac)).toEqual({ action: "clear" });
  });

  it("maps the Windows / Linux shortcuts", () => {
    expect(terminalKey(k("Home"), linux)).toEqual({ send: "\x01" });
    expect(terminalKey(k("End"), linux)).toEqual({ send: "\x05" });
    expect(terminalKey(k("ArrowLeft", { ctrlKey: true }), linux)).toEqual({ send: "\x1bb" });
    expect(terminalKey(k("ArrowRight", { ctrlKey: true }), linux)).toEqual({ send: "\x1bf" });
    expect(terminalKey(k("Backspace", { ctrlKey: true }), linux)).toEqual({ send: "\x1b\x7f" });
    expect(terminalKey(k("ArrowUp", { metaKey: true }), linux)).toBeNull();
  });

  it("leaves keys alone for full-screen apps, PowerShell and selections", () => {
    expect(terminalKey(k("ArrowLeft", { metaKey: true }), { ...mac, fullscreen: true })).toBeNull();
    expect(terminalKey(k("Home"), { ...linux, posix: false })).toBeNull();
    expect(terminalKey(k("ArrowLeft", { metaKey: true, shiftKey: true }), mac)).toBeNull();
    expect(terminalKey(k("a"), mac)).toBeNull();
  });

  it("recognises PowerShell and cmd", () => {
    expect(isPosixShell("/bin/zsh")).toBe(true);
    expect(isPosixShell("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe(false);
    expect(isPosixShell("powershell.exe")).toBe(false);
    expect(isPosixShell("cmd.exe")).toBe(false);
    expect(isPosixShell("C:\\Program Files\\Git\\bin\\bash.exe")).toBe(true);
  });
});
