import { describe, expect, it } from "vitest";
import { AGGREGATE_DEFAULTS, DEFAULT_SEPARATOR, aggregateOf, aggregateSummary, escapeSeparator, presetOf, unescapeSeparator } from "./aggregate";
import { KIND, exitsOf, summary } from "./catalog";

describe("AGGREGATE TEXT model", () => {
  it("is a palette operator with one exit and the spec defaults", () => {
    expect(KIND["op.aggregate"].label).toBe("AGGREGATE TEXT");
    expect(KIND["op.aggregate"].group).toBe("operator");
    expect(KIND["op.aggregate"].hint).toBe("Aggregate multiple messages");
    expect(exitsOf("op.aggregate")).toEqual(["out"]);
    expect(AGGREGATE_DEFAULTS).toEqual({ separator: "\n\n---\n\n", include_headers: false, order: "connection", template: "" });
  });

  it("reads stored data, filling what's missing", () => {
    expect(aggregateOf({})).toEqual(AGGREGATE_DEFAULTS);
    expect(aggregateOf({ separator: "", include_headers: true, order: "arrival", template: "{{inputs}}" }))
      .toEqual({ separator: "", include_headers: true, order: "arrival", template: "{{inputs}}" });
    expect(aggregateOf({ separator: 3, include_headers: "yes", order: "random" })).toEqual(AGGREGATE_DEFAULTS);
  });

  it("escapes separators for a one-line input and back", () => {
    for (const s of [DEFAULT_SEPARATOR, "\t|\t", "a\\nb", "", " "]) expect(unescapeSeparator(escapeSeparator(s))).toBe(s);
    expect(escapeSeparator("\n\n---\n\n")).toBe("\\n\\n---\\n\\n");
    expect(unescapeSeparator("\\n***\\n")).toBe("\n***\n");
    expect(unescapeSeparator("a\\b")).toBe("a\\b"); // a backslash before anything else stays
  });

  it("knows the separator presets", () => {
    expect(presetOf(DEFAULT_SEPARATOR)).toBe("rule");
    expect(presetOf("\n\n")).toBe("blank");
    expect(presetOf("")).toBe("none");
    expect(presetOf(" | ")).toBe("custom");
  });

  it("summarizes the node", () => {
    expect(aggregateSummary({})).toBe("By connection · separated by horizontal rule");
    expect(aggregateSummary({ order: "arrival", separator: " | ", include_headers: true, template: "x" }))
      .toBe("By arrival · separated by “ | ” · with headers · template");
    const names = { vault: () => undefined, repo: () => undefined, echo: () => undefined, calendar: () => undefined };
    expect(summary({ id: "g", type: "op.aggregate", x: 0, y: 0, data: { separator: "\n" } }, names)).toBe("By connection · separated by new line");
  });
});
