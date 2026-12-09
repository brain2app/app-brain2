import { afterEach, describe, expect, it, vi } from "vitest";

const navigate = vi.fn();
const setState = vi.fn();
vi.stubGlobal("window", new EventTarget());
vi.mock("../store", () => ({ useApp: { getState: () => ({ navigate }), setState } }));

const { ECHO_CHAT, chatWithEcho, goToEcho, goToEchoes, takePendingChat } = await import("./settingsActions");

afterEach(() => {
  vi.clearAllMocks();
  takePendingChat("e1");
  takePendingChat("e2");
});

describe("Settings → Echoes actions", () => {
  it("Go to echo closes Settings and opens the echo page", () => {
    goToEcho("e1");
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "echo", echoId: "e1" });
    expect(takePendingChat("e1")).toBe(false);
  });

  it("Chat opens the echo page and asks it (once) to focus its task box", () => {
    const seen: string[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent<string>).detail);
    window.addEventListener(ECHO_CHAT, on);
    chatWithEcho("e2");
    window.removeEventListener(ECHO_CHAT, on);
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "echo", echoId: "e2" });
    expect(seen).toEqual(["e2"]);
    expect(takePendingChat("e1")).toBe(false);
    expect(takePendingChat("e2")).toBe(true);
    expect(takePendingChat("e2")).toBe(false);
  });

  it("New echo opens the Echoes home", () => {
    goToEchoes();
    expect(setState).toHaveBeenCalledWith({ settingsSection: null });
    expect(navigate).toHaveBeenCalledWith({ module: "echoes" });
  });
});
