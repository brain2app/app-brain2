// Unit tests for the main process's idle auto-sync (runs only while no BRAIN2 window exists).
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { createIdleSync } = require("./idleSync.cjs");

const MIN = 60_000;
const vault = (id, git = true) => ({ id, connections: git ? { git: ["git@example.com:me/notes.git"] } : {} });

function setup({ windows = false, autoSync = { a: { on: true, idleMinutes: 2 } }, vaults = [vault("a"), vault("b")], syncOk = true } = {}) {
  let t = 1_000_000;
  const posts = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "POST") {
      posts.push(url);
      return { ok: syncOk, json: async () => ({}) };
    }
    const body = url.endsWith("/api/settings") ? { autoSync } : vaults;
    return { ok: true, json: async () => body };
  };
  const idle = createIdleSync({ getConfig: () => ({ baseUrl: "http://b", token: "tok" }), hasWindows: () => windows,
    fetchImpl, now: () => t, log: () => undefined });
  return { idle, posts, advance: (ms) => (t += ms), setWindows: (w) => (windows = w) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("idle auto-sync without a window", () => {
  it("syncs a vault with auto-sync on once its idle time passed, then once per idle period", async () => {
    const s = setup();
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual([]);
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual(["a"]); // b has auto-sync off
    await flush();
    expect(s.posts).toEqual(["http://b/api/vaults/a/git/sync"]);
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual([]);
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual(["a"]);
  });
  it("leaves auto-sync to the windows while one exists, and counts their activity", async () => {
    const s = setup({ windows: true });
    s.advance(5 * MIN);
    expect(await s.idle.tick()).toEqual([]);
    s.setWindows(false);
    s.idle.activity(); // the last thing the user did before closing the window
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual([]);
    s.advance(1 * MIN);
    expect(await s.idle.tick()).toEqual(["a"]);
  });
  it("does not retry a failed sync until the user is back", async () => {
    const s = setup({ syncOk: false });
    s.advance(2 * MIN);
    expect(await s.idle.tick()).toEqual(["a"]);
    await flush();
    s.advance(5 * MIN);
    expect(await s.idle.tick()).toEqual([]);
    s.idle.activity();
    s.advance(2 * MIN);
    expect(await s.idle.tick()).toEqual(["a"]);
  });
  it("skips vaults without a repository", async () => {
    const s = setup({ vaults: [vault("a", false)] });
    s.advance(10 * MIN);
    expect(await s.idle.tick()).toEqual([]);
  });
});
