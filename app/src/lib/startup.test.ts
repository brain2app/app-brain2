import { describe, expect, it } from "vitest";
import { untilReachable } from "./startup";

const noWait = () => Promise.resolve();

describe("untilReachable", () => {
  it("retries while the backend can't be reached, then returns the result (no error screen flash)", async () => {
    let calls = 0;
    const result = await untilReachable(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError("Failed to fetch");
      return "ok";
    }, { sleep: noWait });
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up after the time budget and rethrows the last error", async () => {
    let now = 0;
    await expect(
      untilReachable(async () => { throw new TypeError("Failed to fetch"); }, {
        timeoutMs: 1000, sleep: async (ms) => { now += ms; }, now: () => now,
      }),
    ).rejects.toThrow("Failed to fetch");
  });

  it("does not retry real answers from the backend (HTTP errors)", async () => {
    let calls = 0;
    await expect(untilReachable(async () => { calls += 1; throw new Error("500 Internal Server Error"); }, { sleep: noWait }))
      .rejects.toThrow("500");
    expect(calls).toBe(1);
  });
});
