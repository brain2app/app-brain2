import { describe, expect, it } from "vitest";
import type { WfEdge, WfNode } from "../lib/workflowTypes";
import { DEFAULT_EXIT, exitLabel, exitsOf } from "./catalog";
import { NODE_SIZE, freeSpot, fromFlow, fromFlowEdge, newFlowEdge, toFlow, toFlowEdge, viewportShowsAll } from "./flow";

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

describe("viewportShowsAll", () => {
  const size = { width: 1600, height: 900 };
  const wide = { x: 0, y: 0, width: 2400, height: 300 };
  it("keeps a saved viewport that shows every node", () => {
    expect(viewportShowsAll({ x: 40, y: 40, zoom: 0.6 }, wide, size)).toBe(true);
  });
  it("rejects one that cuts the first nodes off on the left", () => {
    expect(viewportShowsAll({ x: -900, y: 40, zoom: 1 }, wide, size)).toBe(false);
  });
  it("rejects one that is too zoomed in for the canvas", () => {
    expect(viewportShowsAll({ x: 0, y: 0, zoom: 1 }, wide, size)).toBe(false);
  });
  it("rejects one that cuts nodes off at the bottom", () => {
    expect(viewportShowsAll({ x: 0, y: 800, zoom: 0.5 }, wide, size)).toBe(false);
  });
  it("has nothing to judge before the nodes or the canvas are measured", () => {
    expect(viewportShowsAll({ x: -5000, y: 0, zoom: 1 }, { x: 0, y: 0, width: 0, height: 0 }, size)).toBe(true);
    expect(viewportShowsAll({ x: -5000, y: 0, zoom: 1 }, wide, { width: 0, height: 0 })).toBe(true);
  });
});

describe("freeSpot (#57)", () => {
  const at = (x: number, y: number, measured?: { width: number; height: number }) => ({ position: { x, y }, measured });

  it("keeps the wanted spot when it is free", () => {
    expect(freeSpot({ x: 0, y: 0 }, [])).toEqual({ x: 0, y: 0 });
    expect(freeSpot({ x: 0, y: 0 }, [at(600, 0)])).toEqual({ x: 0, y: 0 });
  });

  it("moves a node that would cover an existing one below it", () => {
    const p = freeSpot({ x: 100, y: 100 }, [at(100, 100)]);
    expect(p.x).toBe(100);
    expect(p.y).toBeGreaterThanOrEqual(100 + NODE_SIZE.height);
  });

  it("skips past a column of nodes and uses measured sizes", () => {
    const nodes = [at(0, 0), at(0, 104), at(0, 208, { width: 240, height: 200 })];
    const p = freeSpot({ x: 10, y: 10 }, nodes);
    expect(p.y).toBeGreaterThanOrEqual(408);
    const q = freeSpot(p, nodes);
    expect(q).toEqual(p);
  });
});
