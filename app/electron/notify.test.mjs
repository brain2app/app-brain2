// Unit tests for how the main process routes workflow notifications (Beep a sound, Open a file) it hears on
// background mode's event bridge: main plays them with no window, after a grace with only hidden windows.
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { claim, createNotifyHandler, notifyRoute } = require("./notify.cjs");

let seq = 0;
const openEv = () => ({ type: "workflow.notify", kind: "open", target: "url", url: "https://example.com/x", id: `ev-${++seq}` });

describe("notifyRoute", () => {
  it("main with no window, fallback with only hidden windows, the window when one is visible", () => {
    expect(notifyRoute({ windows: 0, visible: 0 })).toBe("main");
    expect(notifyRoute({ windows: 1, visible: 0 })).toBe("fallback");
    expect(notifyRoute({ windows: 2, visible: 1 })).toBe("window");
  });
});

describe("createNotifyHandler", () => {
  it("no window: main opens the event right away", () => {
    const openExternal = vi.fn();
    const handle = createNotifyHandler({ openExternal, openPath: vi.fn() });
    handle(openEv(), { windows: 0, visible: 0 });
    expect(openExternal).toHaveBeenCalledWith("https://example.com/x");
  });

  it("a visible window: main leaves it to the window", () => {
    const openExternal = vi.fn();
    const setTimer = vi.fn();
    createNotifyHandler({ openExternal, openPath: vi.fn() }, { setTimer })(openEv(), { windows: 1, visible: 1 });
    expect(openExternal).not.toHaveBeenCalled();
    expect(setTimer).not.toHaveBeenCalled();
  });

  it("only hidden windows: main plays it after the grace unless a window claimed it first (never twice)", () => {
    const openExternal = vi.fn();
    const timers = [];
    const handle = createNotifyHandler({ openExternal, openPath: vi.fn() }, { setTimer: (fn, ms) => timers.push({ fn, ms }) });
    const unclaimed = openEv();
    const claimedByWindow = openEv();
    handle(unclaimed, { windows: 1, visible: 0 });
    handle(claimedByWindow, { windows: 1, visible: 0 });
    expect(claim(claimedByWindow.id)).toBe(true); // the hidden window's renderer plays it
    expect(openExternal).not.toHaveBeenCalled();
    for (const t of timers) t.fn();
    expect(timers.every((t) => t.ms > 0)).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it("ignores other events", () => {
    const openExternal = vi.fn();
    createNotifyHandler({ openExternal, openPath: vi.fn() })({ type: "workflow.run" }, { windows: 0, visible: 0 });
    expect(openExternal).not.toHaveBeenCalled();
  });
});
