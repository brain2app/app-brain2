import { describe, expect, it } from "vitest";
import { startAccountAutoRefresh } from "./autoRefresh";

function fakeDoc(state = "visible") {
  const listeners = new Set<() => void>();
  return {
    visibilityState: state,
    addEventListener: (_: "visibilitychange", fn: () => void) => listeners.add(fn),
    removeEventListener: (_: "visibilitychange", fn: () => void) => listeners.delete(fn),
    set(next: string) {
      this.visibilityState = next;
      listeners.forEach((fn) => fn());
    },
    listeners,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("account auto-refresh", () => {
  it("refreshes once when the app opens", async () => {
    let calls = 0;
    const doc = fakeDoc();
    startAccountAutoRefresh(async () => void calls++, doc, () => 0);
    await flush();
    expect(calls).toBe(1);
  });

  it("refreshes again when the window is shown after a long time in the background", async () => {
    let calls = 0;
    let t = 0;
    const doc = fakeDoc();
    startAccountAutoRefresh(async () => void calls++, doc, () => t, 1000);
    await flush();
    doc.set("hidden");
    t = 500;
    doc.set("visible"); // short hide: no refresh
    await flush();
    expect(calls).toBe(1);
    doc.set("hidden");
    t = 2000;
    doc.set("visible");
    await flush();
    expect(calls).toBe(2);
  });

  it("ignores failures and stops listening", async () => {
    let calls = 0;
    let t = 0;
    const doc = fakeDoc();
    const stop = startAccountAutoRefresh(async () => {
      calls++;
      throw new Error("offline");
    }, doc, () => t, 10);
    await flush();
    stop();
    expect(doc.listeners.size).toBe(0);
    doc.set("hidden");
    t = 100;
    doc.set("visible");
    await flush();
    expect(calls).toBe(1);
  });
});
