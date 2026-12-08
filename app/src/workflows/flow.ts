// Conversions between the stored workflow graph and React Flow's nodes and edges.
import type { Edge, Node } from "@xyflow/react";
import type { WfEdge, WfNode, WfNodeType } from "../lib/workflowTypes";
import { DEFAULT_EXIT, exitLabel } from "./catalog";

export type FlowNode = Node<{ wtype: WfNodeType; config: Record<string, unknown> }, "wf">;

export const toFlow = (n: WfNode): FlowNode => ({ id: n.id, type: "wf", position: { x: n.x, y: n.y }, data: { wtype: n.type, config: n.data ?? {} } });
export const fromFlow = (n: FlowNode): WfNode => ({ id: n.id, type: n.data.wtype, x: Math.round(n.position.x), y: Math.round(n.position.y), data: n.data.config });

/** Class of an edge leaving from a named exit (colours TRUE / FALSE edges). */
const exitClass = (exit: string) => (exit === DEFAULT_EXIT ? undefined : `wf-exit-${exit.replace(/[^\w-]/g, "")}`);

/** A stored edge on the canvas: its exit becomes the source handle (edges without one leave from "out"). */
export function toFlowEdge(e: WfEdge): Edge {
  const exit = e.source_handle || DEFAULT_EXIT;
  const label = exitLabel(exit);
  return {
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: exit,
    className: exitClass(exit),
    ...(label ? { label, labelBgPadding: [5, 2] as [number, number], labelBgBorderRadius: 5 } : {}),
  };
}

/** A canvas edge as it is saved. */
export const fromFlowEdge = (e: Edge): WfEdge => ({ id: e.id, source: e.source, target: e.target, source_handle: e.sourceHandle || DEFAULT_EXIT });

/** A new edge from a node's exit to another node. */
export const newFlowEdge = (id: string, source: string, exit: string | null | undefined, target: string): Edge =>
  toFlowEdge({ id, source, target, source_handle: exit || DEFAULT_EXIT });
