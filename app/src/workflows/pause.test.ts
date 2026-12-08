import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({
  pauseApi: {
    get: vi.fn(async () => ({ paused: true, since: "2026-12-08T10:00:00+00:00", running: [] })),
    set: vi.fn(async (paused: boolean) => ({ paused, since: paused ? "2026-12-08T11:00:00+00:00" : null, running: [] })),
  },
}));
const navigate = vi.fn();
vi.mock("../store", () => ({ useApp: { getState: () => ({ navigate }) } }));

const { handlePauseEvent, openWorkflowMonitor, pauseHint, pausedSinceText, sinceText, usePause, WORKFLOW_TAB_EVENT, WORKFLOW_TAB_KEY } = await import("./pause");
const { pauseApi } = await import("../lib/api");

afterEach(() => vi.unstubAllGlobals());

describe("pause background workflows (renderer)", () => {
  it("loads, sets and follows the live event", async () => {
    await usePause.getState().load();
    expect(usePause.getState()).toMatchObject({ paused: true, loaded: true, since: "2026-12-08T10:00:00+00:00" });
    await usePause.getState().set(false);
    expect(pauseApi.set).toHaveBeenCalledWith(false);
    expect(usePause.getState()).toMatchObject({ paused: false, since: null, busy: false });
    expect(handlePauseEvent({ type: "workflows.paused", paused: true, since: "2026-12-08T12:00:00Z" } as never)).toBe(true);
    expect(usePause.getState()).toMatchObject({ paused: true, since: "2026-12-08T12:00:00Z" });
    expect(handlePauseEvent({ type: "workflow.run" } as never)).toBe(false);
    expect(usePause.getState().paused).toBe(true);
  });

  it("describes since when", () => {
    expect(pausedSinceText(null)).toBe("Paused");
    expect(pausedSinceText("nope")).toBe("Paused");
    const now = new Date(2026, 11, 8, 15, 0);
    expect(pausedSinceText(new Date(2026, 11, 8, 14, 5).toISOString(), now)).toMatch(/^Paused since \d{1,2}[:.]05/);
    expect(pausedSinceText(new Date(2026, 11, 3, 14, 5).toISOString(), now)).toMatch(/^Paused since .*3.*, /);
  });

  it("words the Settings hint and the banner's since", () => {
    const now = new Date(2026, 11, 8, 15, 0);
    const at = new Date(2026, 11, 8, 14, 5).toISOString();
    expect(sinceText(null)).toBeNull();
    expect(sinceText(at, now)).toMatch(/^since \d{1,2}[:.]05/);
    expect(pauseHint({ paused: false, since: null, menuBar: false })).toBe("");
    expect(pauseHint({ paused: false, since: null, menuBar: true })).toBe("Also in the BRAIN2 menu bar icon.");
    expect(pauseHint({ paused: true, since: at, menuBar: false, now })).toMatch(/^Paused since .*05.*\.$/);
    expect(pauseHint({ paused: true, since: null, menuBar: true, now })).toBe("Paused. Also in the BRAIN2 menu bar icon.");
    expect(pauseHint({ paused: false, since: null, menuBar: false, tray: true })).toBe("Also in the BRAIN2 system tray icon.");
  });

  it("tray Monitor opens Workflow → Monitor, also when the home is already on screen", () => {
    const store = new Map<string, string>();
    const target = new EventTarget();
    vi.stubGlobal("localStorage", { setItem: (k: string, v: string) => store.set(k, v), getItem: (k: string) => store.get(k) ?? null });
    vi.stubGlobal("window", target);
    const seen: string[] = [];
    target.addEventListener(WORKFLOW_TAB_EVENT, (e) => seen.push((e as CustomEvent).detail));
    openWorkflowMonitor();
    expect(store.get(WORKFLOW_TAB_KEY)).toBe("monitor");
    expect(seen).toEqual(["monitor"]);
    expect(navigate).toHaveBeenCalledWith({ module: "workflows" });
  });
});
