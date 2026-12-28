/**
 * Stand-in for React Flow in the Jupyter widget's bundle: the functions the
 * pipeline store calls for the graph editor, which the widget does not have.
 */
function unavailable(): never {
  throw new Error("the Jupyter widget has no graph editor");
}

export { unavailable as addEdge, unavailable as applyEdgeChanges, unavailable as applyNodeChanges };
