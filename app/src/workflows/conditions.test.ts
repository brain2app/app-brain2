import { describe, expect, it } from "vitest";
import { KIND } from "./catalog";
import {
  IF_DEFAULTS, OPS, conditionsOf, convertFilter, describeCondition, filterToIf, ifSummary, insertAt, matchOf, nodeRef, prettyTemplate,
  upstreamOf, variablesIn,
} from "./conditions";

const fnode = (id: string, wtype: string, config: Record<string, unknown> = {}) => ({ id, type: "wf", position: { x: 0, y: 0 }, data: { wtype, config } });

describe("IF condition model", () => {
  it("lists every operator once, with a right side except the empty checks", () => {
    // The labels and order are checked against conditions.py by backend/tests/test_conditions.py.
    expect(new Set(OPS.map((o) => o.op)).size).toBe(13);
    expect(OPS.filter((o) => !o.right).map((o) => o.op)).toEqual(["is_empty", "not_empty"]);
  });

  it("reads conditions, a top-level single condition and the match mode", () => {
    expect(conditionsOf({ conditions: [{ op: "gt", right: 3 }] })).toEqual([{ left: "{{input}}", op: "gt", right: "3", case_sensitive: false }]);
    expect(conditionsOf({ left: "{{trigger}}", op: "is_empty" })).toEqual([{ left: "{{trigger}}", op: "is_empty", right: "", case_sensitive: false }]);
    expect(conditionsOf({ conditions: [{ op: "rocket", left: "  " }] })[0]).toMatchObject({ op: "contains", left: "{{input}}" });
    expect(conditionsOf({})).toEqual([]);
    expect(matchOf({ match: "any" })).toBe("any");
    expect(matchOf({ match: "zzz" })).toBe("all");
  });

  it("gives a new IF one condition on the input, as its catalog defaults", () => {
    expect(KIND["op.if"].defaults).toBe(IF_DEFAULTS);
    expect(IF_DEFAULTS).toEqual({ match: "all", conditions: [{ left: "{{input}}", op: "contains", right: "", case_sensitive: false }] });
  });

  it("describes conditions in words", () => {
    expect(prettyTemplate('{{node."Ask"}} / {{node.a1.exit}} / {{var.X}} / {{ input }}')).toBe("Ask / a1.exit / X / input");
    expect(describeCondition({ left: "{{input}}", op: "not_contains", right: "x", case_sensitive: false })).toBe("input does not contain “x”");
    expect(describeCondition({ left: '{{node."Ask"}}', op: "not_empty", right: "", case_sensitive: false })).toBe("Ask is not empty");
    expect(ifSummary({ conditions: [{}, {}, {}] })).toBe("If all of 3 conditions");
  });
});

describe("Convert to IF", () => {
  it.each([
    [{ contains: " go " }, "contains", "go"],
    [{ contains: "go", negate: true }, "not_contains", "go"],
    [{ contains: "" }, "not_empty", ""],
    [{ contains: "", negate: true }, "is_empty", ""],
  ])("maps filter %j to an IF that behaves the same", (data, op, right) => {
    expect(filterToIf({ ...data, title: "Gate" })).toEqual({ title: "Gate", match: "all", conditions: [{ left: "{{input}}", op, right, case_sensitive: false }] });
  });

  it("turns the filter node into an IF and its edges into TRUE edges", () => {
    const nodes = [fnode("t", "trigger.manual"), fnode("f", "filter", { contains: "x" }), fnode("w", "vault.write")];
    const edges = [{ id: "e1", source: "t", target: "f", sourceHandle: "out" }, { id: "e2", source: "f", target: "w", sourceHandle: "out" }];
    const out = convertFilter(nodes, edges, "f");
    expect(out.nodes[1].data).toEqual({ wtype: "op.if", config: { match: "all", conditions: [{ left: "{{input}}", op: "contains", right: "x", case_sensitive: false }] } });
    expect(out.edges.map((e) => e.sourceHandle)).toEqual(["out", "true"]);
    expect(convertFilter(nodes, edges, "w")).toEqual({ nodes, edges }); // not a filter: unchanged
  });
});

describe("reference menu", () => {
  it("lists the nodes before a node, nearest first, without loops", () => {
    const nodes = [fnode("t", "trigger.manual"), fnode("a", "agent"), fnode("b", "vault.write"), fnode("i", "op.if"), fnode("z", "agent")];
    const edges = [{ source: "t", target: "a" }, { source: "a", target: "b" }, { source: "b", target: "i" }, { source: "i", target: "a" }, { source: "i", target: "z" }];
    expect(upstreamOf("i", nodes, edges).map((n) => n.id)).toEqual(["b", "a", "t"]);
    expect(upstreamOf("t", nodes, edges)).toEqual([]);
  });

  it("refers to a node by name when it can, else by id", () => {
    expect(nodeRef({ id: "a1" }, "Summary")).toBe('{{node."Summary"}}');
    expect(nodeRef({ id: "a1" }, "  ")).toBe("{{node.a1}}");
    expect(nodeRef({ id: "a1" }, 'Say "hi"')).toBe("{{node.a1}}");
  });

  it("finds the variables a workflow mentions", () => {
    expect(variablesIn([{ prompt: "use {{var.TARGET}} and {{ var.env }}" }, { conditions: [{ left: "{{var.TARGET}}" }] }, { name: "COUNT", value: "1" }]))
      .toEqual(["COUNT", "env", "TARGET"]);
  });

  it("inserts a reference at the caret", () => {
    expect(insertAt("ab", "{{input}}", 1, 1)).toEqual({ value: "a{{input}}b", caret: 10 });
    expect(insertAt("abc", "X", 1, 2)).toEqual({ value: "aXc", caret: 2 });
    expect(insertAt("ab", "X")).toEqual({ value: "abX", caret: 3 });
  });
});
