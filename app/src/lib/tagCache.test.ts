import { afterEach, describe, expect, it } from "vitest";
import { refreshTags, setTagLoader, tagsFor } from "./tagCache";

afterEach(() => setTagLoader(null));

describe("tagCache", () => {
  it("waits for the first load, then answers from the cache", async () => {
    let calls = 0;
    setTagLoader(async (id) => {
      calls++;
      return [`${id}-tag`];
    });
    const first = tagsFor("v1");
    expect(first).toBeInstanceOf(Promise);
    expect(await first).toEqual(["v1-tag"]);
    expect(tagsFor("v1")).toEqual(["v1-tag"]);
    expect(calls).toBe(1);
  });

  it("shares one in-flight load and keeps vaults apart", async () => {
    let calls = 0;
    setTagLoader(async (id) => {
      calls++;
      return [id];
    });
    const a = tagsFor("a");
    const b = tagsFor("a");
    expect(a).toBe(b);
    expect(await tagsFor("b")).toEqual(["b"]);
    expect(await a).toEqual(["a"]);
    expect(calls).toBe(2);
  });

  it("refresh replaces the list; a failed refresh keeps the old one", async () => {
    let next: string[] | null = ["x"];
    setTagLoader(async () => {
      if (!next) throw new Error("offline");
      return next;
    });
    await refreshTags("v");
    next = ["x", "y"];
    await refreshTags("v");
    expect(tagsFor("v")).toEqual(["x", "y"]);
    next = null;
    expect(await refreshTags("v")).toEqual(["x", "y"]);
    expect(tagsFor("v")).toEqual(["x", "y"]);
  });

  it("a failed first load yields no tags instead of an error", async () => {
    setTagLoader(async () => {
      throw new Error("down");
    });
    expect(await tagsFor("v")).toEqual([]);
  });
});
