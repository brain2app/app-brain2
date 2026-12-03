import { describe, expect, it } from "vitest";
import { groupModels } from "./ModelPicker";

describe("groupModels", () => {
  it("groups an API's models into families with newest versions first", () => {
    const g = groupModels(["gpt-4o", "gpt-5", "gpt-4o-mini", "gpt-4.1-2025-04-14", "claude-sonnet-4-6", "claude-sonnet-5-5", "o3", "openrouter/gpt-5"]);
    const by = Object.fromEntries(g.map((f) => [f.family, f.versions.map((v) => v.label)]));
    expect(by.gpt).toEqual(["5", "4.1 (2025-04-14)", "4o", "4o-mini"]);
    expect(by["claude-sonnet"]).toEqual(["5-5", "4-6"]);
    expect(by.o3).toEqual(["o3"]);
    expect(by["openrouter/gpt"]).toEqual(["5"]);
  });
});
