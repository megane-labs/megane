/**
 * Stand-in for React Flow in the Jupyter widget's bundle: the functions the
 * pipeline store calls for the graph editor, which the widget does not have.
 */
import type { Edge } from "@xyflow/react";

function unavailable(): never {
  throw new Error("the Jupyter widget has no graph editor");
}

export { unavailable as applyEdgeChanges, unavailable as applyNodeChanges };

/** Nothing in the widget connects two nodes, but its end-to-end tests do. */
export function addEdge(edge: Edge, edges: Edge[]): Edge[] {
  return [...edges, edge];
}
