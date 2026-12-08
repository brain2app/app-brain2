import { describe, expect, it } from "vitest";
import type { WfEdge, WfNode } from "../lib/workflowTypes";
import { DEFAULT_EXIT, exitLabel, exitsOf } from "./catalog";
import { fromFlow, fromFlowEdge, newFlowEdge, toFlow, toFlowEdge } from "./flow";

describe("exits", () => {
  it("gives every node the default exit unless its type declares others", () => {
    expect(exitsOf("agent")).toEqual([DEFAULT_EXIT]);
    expect(exitsOf("rocket")).toEqual(["out"]);
    expect(exitsOf("op.if")).toEqual(["true", "false"]);
    expect(exitsOf("op.case")).toEqual(["true", "false"]);
  });

  it("labels named exits only", () => {
    expect(exitLabel("out")).toBeUndefined();
    expect(exitLabel(undefined)).toBeUndefined();
    expect(exitLabel("true")).toBe("TRUE");
  });
});

describe("flow conversions", () => {
  it("round-trips nodes", () => {
    const n: WfNode = { id: "a", type: "agent", x: 10, y: 20, data: { prompt: "x" } };
    expect(fromFlow(toFlow(n))).toEqual(n);
  });

  it("maps source_handle to the React Flow source handle and back", () => {
    const edges: WfEdge[] = [
      { id: "e1", source: "t", target: "a", source_handle: "out" },
      { id: "e2", source: "i", target: "b", source_handle: "true" },
      { id: "e3", source: "i", target: "c", source_handle: "false" },
    ];
    const flow = edges.map(toFlowEdge);
    expect(flow.map((e) => e.sourceHandle)).toEqual(["out", "true", "false"]);
    expect(flow.map((e) => e.label)).toEqual([undefined, "TRUE", "FALSE"]);
    expect(flow[1].className).toBe("wf-exit-true");
    // Named exits get a padded, rounded label background; the default exit has no label at all.
    expect(flow[1].labelBgBorderRadius).toBe(5);
    expect(flow[0]).not.toHaveProperty("labelBgPadding");
    expect(flow[0].className).toBeUndefined();
    expect(flow.map(fromFlowEdge)).toEqual(edges);
  });

  it("treats legacy edges without source_handle as the default exit", () => {
    const flow = toFlowEdge({ id: "e", source: "t", target: "a" });
    expect(flow.sourceHandle).toBe("out");
    expect(flow.label).toBeUndefined();
    expect(fromFlowEdge(flow)).toEqual({ id: "e", source: "t", target: "a", source_handle: "out" });
  });

  it("keeps several edges from the same exit (fan-out)", () => {
    const edges = ["a", "b", "c"].map((t, i) => newFlowEdge(`e${i}`, "t", "out", t));
    expect(edges.map(fromFlowEdge)).toEqual(["a", "b", "c"].map((t, i) => ({ id: `e${i}`, source: "t", target: t, source_handle: "out" })));
    expect(newFlowEdge("x", "t", null, "a").sourceHandle).toBe("out");
  });
});
