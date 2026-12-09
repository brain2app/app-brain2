import { describe, expect, it } from "vitest";
import { CASE_DEFAULTS, caseConditionsText, caseMatchOf, caseRef, caseSummary, casesOf, defaultLabel, describeCase, duplicateLabels, labelOf, moveCase, newCase } from "./cases";
import { KIND, exitsOf } from "./catalog";

describe("CASE model", () => {
  it("is a palette node with TRUE / FALSE exits and two starting cases", () => {
    expect(KIND["op.case"].label).toBe("CASE");
    expect(KIND["op.case"].hint).toBe("Test multiple conditions");
    expect(exitsOf("op.case")).toEqual(["true", "false"]);
    expect(CASE_DEFAULTS.match).toBe("first");
    expect(CASE_DEFAULTS.cases.map((c) => c.label)).toEqual(["Case 1", "Case 2"]);
    // The editor copies the defaults: a new node never shares them.
    const copy = structuredClone(KIND["op.case"].defaults) as typeof CASE_DEFAULTS;
    copy.cases[0].label = "changed";
    expect(CASE_DEFAULTS.cases[0].label).toBe("Case 1");
  });

  it("reads stored data, tolerating the IF spelling and missing parts", () => {
    const data = {
      match: "any",
      cases: [
        { label: "Urgent", mode: "any", conditions: [{ left: "{{input}}", op: "contains", right: "!" }] },
        { label: "Bug", match: "any", conditions: [] },
        { conditions: "nope" },
        null,
      ],
    };
    const cs = casesOf(data);
    expect(cs).toHaveLength(3);
    expect(cs[0]).toEqual({ label: "Urgent", mode: "any", conditions: [{ left: "{{input}}", op: "contains", right: "!", case_sensitive: false }] });
    expect(cs[1].mode).toBe("any");
    expect(cs[2]).toEqual({ label: "Case 3", mode: "all", conditions: [] });
    expect(caseMatchOf(data)).toBe("any");
    expect(caseMatchOf({})).toBe("first");
    expect(casesOf({})).toEqual([]);
  });

  it("keeps an empty label while editing but goes by Case N", () => {
    const [c] = casesOf({ cases: [{ label: "", conditions: [] }] });
    expect(c.label).toBe("");
    expect(labelOf(c, 0)).toBe("Case 1");
    expect(describeCase(c, 0)).toBe("Case 1: no condition");
  });

  it("names new cases after the ones taken", () => {
    const a = newCase();
    expect(a.label).toBe(defaultLabel(0));
    expect(newCase([a]).label).toBe("Case 2");
    expect(newCase([{ ...a, label: "Case 2" }]).label).toBe("Case 3");
  });

  it("reorders cases", () => {
    expect(moveCase(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveCase(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveCase(["a", "b", "c"], 1, -5)).toEqual(["b", "a", "c"]);
    const same = ["a"];
    expect(moveCase(same, 0, 0)).toBe(same);
  });

  it("flags duplicate labels, case ignored", () => {
    const cs = casesOf({ cases: [{ label: "Bug" }, { label: "bug" }, { label: "Other" }, { label: "" }, { label: "Case 4" }] });
    expect([...duplicateLabels(cs)].sort()).toEqual(["bug", "case 4"]);
  });

  it("summarises the node and builds the label reference", () => {
    expect(caseSummary({ cases: [{ label: "Bug", conditions: [{ op: "contains", right: "bug" }] }] })).toBe("Bug: input contains “bug”");
    expect(caseSummary({ match: "any", cases: [{ label: "A" }, { label: "B" }] })).toBe("Every matching of 2: A · B");
    expect(describeCase({ label: "A", mode: "any", conditions: casesOf({ cases: [{ conditions: [{}, {}] }] })[0].conditions })).toBe("A: any of 2 conditions");
    expect(caseRef({ id: "c1" }, "Triage")).toBe('{{node."Triage".case}}');
    expect(caseRef({ id: "c1" }, undefined)).toBe("{{node.c1.case}}");
  });

  it("words a collapsed case's conditions", () => {
    const two = casesOf({ cases: [{ mode: "any", conditions: [{ left: "{{input}}", op: "contains", right: "x" }, { left: "{{input}}", op: "is_empty" }] }] })[0];
    expect(caseConditionsText({ mode: "all", conditions: [] })).toBe("no condition");
    expect(caseConditionsText(two)).toBe("any of 2 conditions");
    expect(caseConditionsText(two, true)).toMatch(/^input contains “x” or input is empty$/);
    expect(caseConditionsText({ ...two, mode: "all" }, true)).toContain(" and ");
  });
});
