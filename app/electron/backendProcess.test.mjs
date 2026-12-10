// Unit tests for stopping the backend on Quit: Windows ends the whole process tree, POSIX sends a signal.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { killTreeCommand, stopProcess } = require("./backendProcess.cjs");

const fakeChild = (over = {}) => ({ pid: 4321, exitCode: null, signalCode: null, kill: vi.fn(), ...over });

describe("stopping the backend", () => {
  it("Windows kills the tree with taskkill; elsewhere a signal is enough", () => {
    expect(killTreeCommand("win32", 4321)).toEqual(["taskkill", ["/pid", "4321", "/T", "/F"]]);
    expect(killTreeCommand("linux", 4321)).toBeNull();
    expect(killTreeCommand("darwin", 4321)).toBeNull();
    expect(killTreeCommand("win32", undefined)).toBeNull();
  });

  it("Windows: taskkill /T /F, no plain kill when it worked", () => {
    const child = fakeChild();
    const spawnSync = vi.fn(() => ({ status: 0 }));
    expect(stopProcess(child, { platform: "win32", spawnSync })).toBe("tree");
    expect(spawnSync).toHaveBeenCalledWith("taskkill", ["/pid", "4321", "/T", "/F"], expect.objectContaining({ windowsHide: true }));
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("Windows: falls back to a plain kill when taskkill fails", () => {
    const child = fakeChild();
    expect(stopProcess(child, { platform: "win32", spawnSync: () => ({ status: 128 }) })).toBe("signal");
    expect(child.kill).toHaveBeenCalledOnce();
    const other = fakeChild();
    expect(stopProcess(other, { platform: "win32", spawnSync: () => { throw new Error("ENOENT"); } })).toBe("signal");
    expect(other.kill).toHaveBeenCalledOnce();
  });

  it("POSIX: a signal; nothing to do when the process already ended", () => {
    const child = fakeChild();
    const spawnSync = vi.fn();
    expect(stopProcess(child, { platform: "linux", spawnSync })).toBe("signal");
    expect(spawnSync).not.toHaveBeenCalled();
    expect(stopProcess(fakeChild({ exitCode: 0 }), { platform: "linux" })).toBeNull();
    expect(stopProcess(fakeChild({ signalCode: "SIGTERM" }), { platform: "linux" })).toBeNull();
    expect(stopProcess(null)).toBeNull();
  });

  it("really ends a running process (this OS)", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((r) => child.once("spawn", r));
    const exited = new Promise((r) => child.once("exit", r));
    expect(stopProcess(child)).not.toBeNull();
    await exited;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });
});
