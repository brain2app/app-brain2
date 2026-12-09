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

export interface Rect { x: number; y: number; width: number; height: number }
export interface Viewport { x: number; y: number; zoom: number }

/** True when ``bounds`` (the nodes' box, in flow coordinates) is wholly on screen in a canvas of ``size`` pixels at
 * ``vp``. A saved viewport is restored only then: one saved in a wider window (or panned to one end of a long
 * workflow) would open with nodes cut off, so the editor fits the workflow instead. */
export function viewportShowsAll(vp: Viewport, bounds: Rect, size: { width: number; height: number }, margin = 8): boolean {
  if (!(bounds.width > 0 && bounds.height > 0) || !(size.width > 0 && size.height > 0)) return true;
  const left = bounds.x * vp.zoom + vp.x;
  const top = bounds.y * vp.zoom + vp.y;
  const right = (bounds.x + bounds.width) * vp.zoom + vp.x;
  const bottom = (bounds.y + bounds.height) * vp.zoom + vp.y;
  return left >= -margin && top >= -margin && right <= size.width + margin && bottom <= size.height + margin;
}

/** Default footprint of a node on the canvas, used when React Flow has not measured it yet. */
export const NODE_SIZE = { width: 240, height: 80 };

/** A spot for a node added by click (#57): `want` when it is free, otherwise the first spot below it
 * (one row at a time) that does not overlap any existing node. */
export function freeSpot(
  want: { x: number; y: number },
  nodes: { position: { x: number; y: number }; measured?: { width?: number; height?: number } }[],
  gap = 24,
): { x: number; y: number } {
  const { width, height } = NODE_SIZE;
  const hits = (p: { x: number; y: number }) =>
    nodes.some((n) => {
      const w = n.measured?.width ?? width, h = n.measured?.height ?? height;
      return p.x < n.position.x + w + gap && n.position.x < p.x + width + gap
        && p.y < n.position.y + h + gap && n.position.y < p.y + height + gap;
    });
  const pos = { ...want };
  for (let i = 0; i < 200 && hits(pos); i++) pos.y += height + gap;
  return pos;
}
