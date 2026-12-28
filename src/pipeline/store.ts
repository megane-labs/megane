/**
 * Zustand store for pipeline state management.
 * Manages xyflow nodes/edges, pipeline execution, and serialization.
 */

import { create, type StateCreator, type StoreApi } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Node, Edge, OnNodesChange, OnEdgesChange, Connection } from "@xyflow/react";
import { applyNodeChanges, applyEdgeChanges, addEdge } from "@xyflow/react";
import type { PipelineNodeData, PipelineExecutionContext, NodeSnapshotData } from "./execute";
import type { NodeStreamingData } from "./executors/streaming";
import type { Snapshot, Frame, TrajectoryMeta, VectorFrame } from "../types";
import type {
  PipelineNodeType,
  ViewportState,
  SerializedPipeline,
  NodeError,
  FrameProvider,
  EditOp,
  LoadStructureParams,
} from "./types";
import { defaultParams, DEFAULT_VIEWPORT_STATE, canConnect } from "./types";
import { LazyFrameProvider } from "../stream/LazyFrameProvider";
import { executePipeline } from "./execute";
import { validatePipeline } from "./validate";
import { serializePipeline, deserializePipeline } from "./serialize";
import { createDefaultPipeline, createDemoPipeline, createEmptyPipeline } from "./defaults";
import { PIPELINE_TEMPLATES } from "./templates";
import { getLayoutedElements, allNodesMeasured } from "./layout";
import { performOpenFile, type OpenFileOptions } from "./openFile";
import { reconcileInspectorLayers, isInspectorLayerId, type InspectorLayer } from "./inspectorSync";
import { applyQuickStyle, type QuickStyle } from "./quickStyle";
import { findPrimaryLoader, loaderEdits } from "./editHistory";
import { mergeGeneratedGraph, withFileBoundParams, type GraphCheckpoint } from "./generatedApply";
import { registerTestStores, GLOBAL_BUNDLE_ID } from "../stores/testRegistry";
import { basename } from "../parsers/fileNames";

let nextNodeId = 1;

/** `record` without the entries keyed by `keys`. */
function withoutKeys<T>(record: Record<string, T>, keys: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)));
}

/** Whether two loader `fileName`s name the same file, whatever directory they give. */
function sameFileName(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return a === b;
  return basename(a) === basename(b);
}

/**
 * A `node-N` id that no node in `state` has and no per-node data is keyed by.
 * Graphs installed from a saved pipeline, a share link or the assistant carry
 * ids this counter never issued (the editor saves its own `node-N`s), so the
 * counter alone would hand one of them out again.
 */
function generateNodeId(
  state: Pick<PipelineStore, "nodes" | "nodeSnapshots" | "nodeParseErrors" | "nodeStreamingData">,
): string {
  const taken = new Set(state.nodes.map((n) => n.id));
  for (const data of [state.nodeSnapshots, state.nodeParseErrors, state.nodeStreamingData]) {
    for (const id of Object.keys(data)) taken.add(id);
  }
  let id = `node-${nextNodeId++}`;
  while (taken.has(id)) id = `node-${nextNodeId++}`;
  return id;
}

export interface PipelineStore {
  // xyflow state
  nodes: Node<PipelineNodeData>[];
  edges: Edge[];
  viewportState: ViewportState;
  nodeErrors: Record<string, NodeError[]>;

  // Molecular data for pipeline execution context
  snapshot: Snapshot | null;
  structureFrames: Frame[] | null;
  structureMeta: TrajectoryMeta | null;
  /** Pre-built lazy/streaming provider for a multi-frame structure file (mutually exclusive with structureFrames). */
  structureProvider: FrameProvider | null;
  fileFrames: Frame[] | null;
  fileMeta: TrajectoryMeta | null;
  /** Pre-built lazy/streaming provider for the file trajectory (mutually exclusive with fileFrames). */
  fileProvider: FrameProvider | null;
  fileVectors: VectorFrame[] | null;
  /**
   * Vector channels embedded in the loaded structure/trajectory file (GRO
   * velocities, LAMMPS dump vx/vy/vz, ...). These are OFFERED to the user —
   * nothing renders until a load_vector node activates one; a parse must not
   * switch a visual overlay on as a side effect.
   */
  embeddedVectorChannels: { name: string; frames: VectorFrame[] }[] | null;
  /** Name of the embedded channel currently feeding `fileVectors`, if any. */
  activeEmbeddedVectorChannel: string | null;

  // Per-node snapshot storage (keyed by load_structure node ID)
  nodeSnapshots: Record<string, NodeSnapshotData>;
  nodeParseErrors: Record<string, string>;

  // Per-node streaming data (keyed by streaming node ID)
  nodeStreamingData: Record<string, NodeStreamingData>;

  setSnapshot: (s: Snapshot | null) => void;
  setStructureFrames: (frames: Frame[] | null, meta: TrajectoryMeta | null) => void;
  setStructureProvider: (provider: FrameProvider | null) => void;
  setFileFrames: (frames: Frame[] | null, meta: TrajectoryMeta | null) => void;
  setFileProvider: (provider: FrameProvider | null) => void;
  setFileVectors: (vectors: VectorFrame[] | null) => void;
  setEmbeddedVectorChannels: (channels: { name: string; frames: VectorFrame[] }[] | null) => void;
  activateEmbeddedVectorChannel: (name: string | null) => void;
  setNodeSnapshot: (nodeId: string, data: NodeSnapshotData) => void;
  removeNodeSnapshot: (nodeId: string) => void;
  setNodeParseError: (nodeId: string, message: string) => void;
  clearNodeParseError: (nodeId: string) => void;
  setNodeStreamingData: (nodeId: string, data: NodeStreamingData) => void;
  removeNodeStreamingData: (nodeId: string) => void;

  // xyflow change handlers
  onNodesChange: OnNodesChange<Node<PipelineNodeData>>;
  onEdgesChange: OnEdgesChange;
  onConnect: (connection: Connection) => void;
  /** Delete one edge (the editor's edge × button / drag-off disconnect). */
  removeEdge: (id: string) => void;
  /**
   * Move an existing edge's endpoint to `connection`. Invalid targets
   * (per `canConnect`) leave the edge untouched.
   */
  reconnectEdge: (oldEdge: Edge, connection: Connection) => void;

  // Node operations
  addNode: (type: PipelineNodeType, position?: { x: number; y: number }) => string;
  removeNode: (id: string) => void;
  updateNodeParams: (id: string, params: Record<string, unknown>) => void;
  toggleNode: (id: string) => void;
  /**
   * Make `id` the only selected node (null clears the selection). The
   * editor's properties pane edits the selected node.
   */
  selectNode: (id: string | null) => void;

  // Pipeline execution
  execute: () => void;
  /**
   * Run several updates as one: the pipeline executes once, after `update`
   * returns, however many setters it calls. Opening a file writes the
   * snapshot, the loader's params, the bond source and the trajectory
   * channels, and each of those executes the whole graph on its own. While
   * `update` runs, `viewportState` and `nodeErrors` keep their old values.
   */
  batch: <T>(update: () => T) => T;
  /** Internal: how deep `batch` calls are nested, and whether one needs an execute. */
  _batch: { depth: number; executePending: boolean };

  /**
   * Internal: the newest load into each node, by an identity of its own (see
   * `beginLoad` in openFile.ts). Emptied with the data a graph held, so a file
   * still loading into that graph never lands in the next one.
   */
  _loads: Record<string, object>;

  // Single canonical file ingestion entry. Classifies by extension and
  // configures the pipeline accordingly. See openFile.ts for details.
  openFile: (file: File, opts?: OpenFileOptions) => Promise<void>;

  // Serialization
  serialize: () => SerializedPipeline;
  deserialize: (json: SerializedPipeline) => void;

  // Atomically replace the graph and per-node snapshots. Used by anywidget
  // hosts (Jupyter widget, VSCode webview) when Python pushes a new pipeline
  // alongside the per-node binary snapshot blobs. `deserialize` alone wipes
  // `nodeSnapshots` (so that opening a new .megane.json doesn't bleed state
  // across documents in JupyterLab); calling `setNodeSnapshot` *before*
  // `deserialize` therefore loses the snapshot. `loadPipeline` performs both
  // updates inside a single store transaction so the post-deserialize
  // execute() sees the matching per-node snapshots.
  loadPipeline: (json: SerializedPipeline, nodeSnapshots: Record<string, NodeSnapshotData>) => void;

  // AI chat: replace the graph with a generated pipeline while keeping the
  // data loaded into it (see generatedApply.ts). With `checkpoint` (the first
  // apply of a request) the graph being replaced is pushed onto
  // `generatedUndoStack` and the checkpoint's id is returned; re-applying a
  // corrected pipeline within the same request passes false and returns null.
  applyGeneratedPipeline: (
    json: SerializedPipeline,
    opts?: { checkpoint?: boolean },
  ) => number | null;
  /** Restore the graph from before the latest generated apply. False when there is none. */
  undoGeneratedPipeline: () => boolean;
  /**
   * Graphs replaced by `applyGeneratedPipeline`, newest last. Emptied whenever
   * new data is loaded or the whole pipeline is replaced, because a checkpoint
   * holds the per-node data of the files that were loaded when it was taken.
   */
  generatedUndoStack: GraphCheckpoint[];

  // Selection Inspector: replace the Inspector-owned subgraph with the nodes
  // realizing `layers` (filter → color/representation/modify → viewport),
  // branching from whatever currently feeds viewport.particle so replicate /
  // supercell effects are preserved. Non-Inspector nodes are left untouched.
  setInspectorLayers: (layers: InspectorLayer[]) => void;
  /** Apply Quick Style controls to the graph (see `quickStyle.ts`). */
  setQuickStyle: (patch: Partial<QuickStyle>) => void;

  // Structure editing: the edit history is the primary load_structure
  // node's `edits` list (see editHistory.ts) — part of the input, not a node
  // in the graph. These actions append / pop ops on it; every one re-executes
  // the pipeline so the 3D view reflects the edit immediately.
  /** Append an op to the primary loader's edits. Returns the loader id ("" without one). */
  pushEditOp: (op: EditOp) => string;
  /** Replace the most recent op (used while a drag is in progress). */
  replaceLastEditOp: (op: EditOp) => void;
  /** Remove and return the most recent op, or null when there is none. */
  undoEditOp: () => EditOp | null;
  /** Drop every op. */
  clearEditOps: () => void;
  /**
   * Bumped whenever a loader's edit list changes (ops pushed / undone /
   * cleared, or the list edited directly) and when the original-structure
   * preview is toggled. The viewer keeps the camera where it is on such
   * re-executions: an edit reshapes the snapshot arrays, which would
   * otherwise read as a new structure and re-fit the view.
   */
  editRevision: number;

  // Templates
  pendingTemplateId: string | null;
  applyTemplate: (templateId: string) => void;
  clearPendingTemplate: () => void;

  // Layout
  autoLayout: () => void;
  /**
   * True while the graph was laid out with estimated node sizes (a template,
   * the initial graph, a chat-generated pipeline). The editor re-runs
   * `autoLayout` once xyflow has measured every node, which clears it.
   */
  layoutPending: boolean;

  // Reset
  reset: () => void;
}

function getInitialPipeline() {
  const search = new URLSearchParams(globalThis.location?.search ?? "");
  if (search.has("demo")) return createDemoPipeline();
  if ((globalThis as any).__MEGANE_CONTEXT__ === "vscode") return createEmptyPipeline();
  return createDefaultPipeline();
}

/**
 * Build a FRESH default graph. Called once per store instance rather than
 * memoised at module scope: with a shared object every store created by
 * `createPipelineStore()` would start out holding the *same* node objects, so
 * two viewers' initial graphs would be aliases of each other. The layout pass
 * is cheap (a handful of nodes) and runs once per viewer mount.
 */
function createInitialGraph(): { nodes: Node<PipelineNodeData>[]; edges: Edge[] } {
  const raw = getInitialPipeline();
  return getLayoutedElements(raw.nodes, raw.edges);
}

const CLEARED_EXECUTION_CONTEXT = {
  snapshot: null,
  structureFrames: null,
  structureMeta: null,
  structureProvider: null,
  fileFrames: null,
  fileMeta: null,
  fileProvider: null,
  fileVectors: null,
  embeddedVectorChannels: null,
  activeEmbeddedVectorChannel: null,
  nodeSnapshots: {} as Record<string, NodeSnapshotData>,
  nodeParseErrors: {} as Record<string, string>,
  nodeStreamingData: {} as Record<string, NodeStreamingData>,
  _loads: {} as Record<string, object>,
} as const;

/**
 * A saved pipeline keeps the user's own node positions, except when it has
 * none worth keeping: the Python `Pipeline` builder writes every node at
 * (0, 0), which would stack the whole graph on one spot. Lay such a graph out
 * (from estimated sizes, refined by the editor once it is measured). The
 * check reads the saved JSON, because `deserializePipeline` may inject nodes
 * (an `add_bond`) at an offset that would hide the stacking.
 */
function deserializeAndPlace(json: SerializedPipeline): {
  nodes: Node<PipelineNodeData>[];
  edges: Edge[];
  layoutPending: boolean;
} {
  const { nodes, edges } = deserializePipeline(json);
  const positions = json.nodes.map((n) => n.position ?? { x: 0, y: 0 });
  const [first, ...rest] = positions;
  const stacked =
    first !== undefined && rest.length > 0 && rest.every((p) => p.x === first.x && p.y === first.y);
  if (!stacked) return { nodes, edges, layoutPending: false };
  return { nodes: getLayoutedElements(nodes, edges).nodes, edges, layoutPending: true };
}

/** Free a lazy trajectory provider's worker decoder when it is replaced/cleared. */
function disposeIfLazy(provider: FrameProvider | null | undefined): void {
  if (provider instanceof LazyFrameProvider) provider.dispose();
}

/** How many generated applies the chat can step back through. */
const MAX_GENERATED_UNDO = 20;
let nextCheckpointId = 1;

/** Spread into a `set` that loads new data, which invalidates every checkpoint. */
const NO_GENERATED_UNDO = { generatedUndoStack: [] as GraphCheckpoint[] };

export const pipelineStateCreator: StateCreator<PipelineStore> = (set, get, api) => ({
  ...createInitialGraph(),
  layoutPending: true,
  viewportState: { ...DEFAULT_VIEWPORT_STATE },
  nodeErrors: {},
  editRevision: 0,
  snapshot: null,
  structureFrames: null,
  structureMeta: null,
  structureProvider: null,
  fileFrames: null,
  fileMeta: null,
  fileProvider: null,
  fileVectors: null,
  embeddedVectorChannels: null,
  activeEmbeddedVectorChannel: null,
  nodeSnapshots: {},
  nodeParseErrors: {},
  nodeStreamingData: {},
  generatedUndoStack: [],
  _batch: { depth: 0, executePending: false },
  _loads: {},

  setSnapshot: (s) => {
    set({ snapshot: s, ...NO_GENERATED_UNDO });
    get().execute();
  },
  setStructureFrames: (frames, meta) => {
    // Eager frames and a lazy provider are mutually exclusive; installing frames
    // releases any active lazy structure decoder.
    disposeIfLazy(get().structureProvider);
    set({
      structureFrames: frames,
      structureMeta: meta,
      structureProvider: null,
      ...NO_GENERATED_UNDO,
    });
    get().execute();
  },
  setStructureProvider: (provider) => {
    const prev = get().structureProvider;
    if (prev !== provider) disposeIfLazy(prev);
    // Clear the eager structure-frame channel so executeLoadStructure sees only the provider.
    set({
      structureProvider: provider,
      structureFrames: null,
      structureMeta: null,
      ...NO_GENERATED_UNDO,
    });
    get().execute();
  },
  setFileFrames: (frames, meta) => {
    // Eager frames and a lazy provider are mutually exclusive inputs; installing
    // frames releases any active lazy decoder.
    disposeIfLazy(get().fileProvider);
    set({ fileFrames: frames, fileMeta: meta, fileProvider: null, ...NO_GENERATED_UNDO });
    get().execute();
  },
  setFileProvider: (provider) => {
    const prev = get().fileProvider;
    if (prev !== provider) disposeIfLazy(prev);
    // Clear the eager frame channel so executeLoadTrajectory sees only the provider.
    set({ fileProvider: provider, fileFrames: null, fileMeta: null, ...NO_GENERATED_UNDO });
    get().execute();
  },
  setFileVectors: (vectors) => {
    set({ fileVectors: vectors });
    get().execute();
  },
  setEmbeddedVectorChannels: (channels) => {
    const active = get().activeEmbeddedVectorChannel;
    if (active === null) {
      set({ embeddedVectorChannels: channels });
      return;
    }
    // An activated channel follows its source data: refresh the overlay when
    // the channel still exists (e.g. lazy decode streamed in more frames),
    // deactivate it when the new file no longer carries it.
    const match = channels?.find((c) => c.name === active) ?? null;
    set({
      embeddedVectorChannels: channels,
      activeEmbeddedVectorChannel: match ? active : null,
      fileVectors: match ? match.frames : null,
    });
    get().execute();
  },
  activateEmbeddedVectorChannel: (name) => {
    const match =
      name === null ? null : (get().embeddedVectorChannels?.find((c) => c.name === name) ?? null);
    set({
      activeEmbeddedVectorChannel: match ? name : null,
      fileVectors: match ? match.frames : null,
    });
    get().execute();
  },

  setNodeSnapshot: (nodeId, data) => {
    set((state) => ({
      nodeSnapshots: { ...state.nodeSnapshots, [nodeId]: data },
      ...NO_GENERATED_UNDO,
    }));
    get().execute();
  },

  removeNodeSnapshot: (nodeId) => {
    set((state) => {
      const { [nodeId]: _, ...rest } = state.nodeSnapshots;
      const { [nodeId]: __, ...restErrors } = state.nodeParseErrors;
      return { nodeSnapshots: rest, nodeParseErrors: restErrors, ...NO_GENERATED_UNDO };
    });
    get().execute();
  },

  setNodeParseError: (nodeId, message) => {
    set((state) => ({
      nodeParseErrors: { ...state.nodeParseErrors, [nodeId]: message },
    }));
    get().execute();
  },

  clearNodeParseError: (nodeId) => {
    set((state) => {
      const { [nodeId]: _, ...rest } = state.nodeParseErrors;
      return { nodeParseErrors: rest };
    });
  },

  setNodeStreamingData: (nodeId, data) => {
    set((state) => ({
      nodeStreamingData: { ...state.nodeStreamingData, [nodeId]: data },
    }));
    get().execute();
  },

  removeNodeStreamingData: (nodeId) => {
    set((state) => {
      const { [nodeId]: _, ...rest } = state.nodeStreamingData;
      return { nodeStreamingData: rest };
    });
    get().execute();
  },

  onNodesChange: (changes) => {
    // Prevent viewport nodes from being deleted (via keyboard Delete etc.)
    const { nodes } = get();
    const filtered = changes.filter((change) => {
      if (change.type === "remove") {
        const node = nodes.find((n) => n.id === change.id);
        if (node?.type === "viewport") return false;
      }
      return true;
    });
    if (filtered.length === 0) return;
    const removed = new Set(filtered.flatMap((c) => (c.type === "remove" ? [c.id] : [])));
    set((state) => ({
      nodes: applyNodeChanges(filtered, state.nodes),
      // A node deleted with the Delete key takes its per-node data with it,
      // as removeNode does; a stale entry would otherwise be picked up by any
      // later node given the same id.
      ...(removed.size > 0 && {
        nodeSnapshots: withoutKeys(state.nodeSnapshots, removed),
        nodeParseErrors: withoutKeys(state.nodeParseErrors, removed),
        nodeStreamingData: withoutKeys(state.nodeStreamingData, removed),
      }),
    }));
    // Only re-execute pipeline for structural changes (node removal),
    // not for position/dimension/selection changes which don't affect pipeline logic.
    if (filtered.some((c) => c.type === "remove")) {
      get().execute();
    }
  },

  onEdgesChange: (changes) => {
    set((state) => ({
      edges: applyEdgeChanges(changes, state.edges),
    }));
    get().execute();
  },

  onConnect: (connection) => {
    const { nodes } = get();
    const sourceNode = nodes.find((n) => n.id === connection.source);
    const targetNode = nodes.find((n) => n.id === connection.target);
    if (!sourceNode?.type || !targetNode?.type) return;

    if (
      !canConnect(
        sourceNode.type as PipelineNodeType,
        connection.sourceHandle ?? null,
        targetNode.type as PipelineNodeType,
        connection.targetHandle ?? null,
      )
    ) {
      return;
    }

    set((state) => ({
      edges: addEdge(
        {
          ...connection,
          id: `e-${connection.source}-${connection.sourceHandle}-${connection.target}-${connection.targetHandle}`,
        },
        state.edges,
      ),
    }));
    get().execute();
  },

  removeEdge: (id) => {
    if (!get().edges.some((e) => e.id === id)) return;
    set((state) => ({ edges: state.edges.filter((e) => e.id !== id) }));
    get().execute();
  },

  reconnectEdge: (oldEdge, connection) => {
    const { nodes } = get();
    const sourceNode = nodes.find((n) => n.id === connection.source);
    const targetNode = nodes.find((n) => n.id === connection.target);
    if (!sourceNode?.type || !targetNode?.type) return;
    if (
      !canConnect(
        sourceNode.type as PipelineNodeType,
        connection.sourceHandle ?? null,
        targetNode.type as PipelineNodeType,
        connection.targetHandle ?? null,
      )
    ) {
      return;
    }
    const id = `e-${connection.source}-${connection.sourceHandle}-${connection.target}-${connection.targetHandle}`;
    set((state) => ({
      edges: [
        ...state.edges.filter((e) => e.id !== oldEdge.id && e.id !== id),
        { ...oldEdge, ...connection, id },
      ],
    }));
    get().execute();
  },

  addNode: (type, position) => {
    const id = generateNodeId(get());
    let fallbackPosition = { x: 425, y: 50 };
    if (!position) {
      const currentNodes = get().nodes;
      if (currentNodes.length > 0) {
        const maxY = Math.max(...currentNodes.map((n) => n.position.y));
        fallbackPosition = { x: 425, y: maxY + 200 };
      }
    }
    const newNode: Node<PipelineNodeData> = {
      id,
      type,
      position: position ?? fallbackPosition,
      data: {
        params: defaultParams(type),
        enabled: true,
      },
    };
    set((state) => ({
      nodes: [...state.nodes, newNode],
    }));
    return id;
  },

  removeNode: (id) => {
    set((state) => {
      const { [id]: _, ...restSnapshots } = state.nodeSnapshots;
      const { [id]: __, ...restParseErrors } = state.nodeParseErrors;
      const { [id]: ___, ...restStreaming } = state.nodeStreamingData;
      return {
        nodes: state.nodes.filter((n) => n.id !== id),
        edges: state.edges.filter((e) => e.source !== id && e.target !== id),
        nodeSnapshots: restSnapshots,
        nodeParseErrors: restParseErrors,
        nodeStreamingData: restStreaming,
      };
    });
    get().execute();
  },

  updateNodeParams: (id, params) => {
    set((state) => ({
      nodes: state.nodes.map((n) => {
        if (n.id !== id) return n;
        const next = { ...n.data.params, ...params } as typeof n.data.params;
        // The edit history belongs to the file it was authored against:
        // loading a different file into the loader starts it fresh. The same
        // file under another directory is not a different file: a pipeline
        // written by Python names it by its path ("data/water.pdb"), and the
        // hosts attach it from beside the pipeline by its basename.
        if (
          n.type === "load_structure" &&
          "fileName" in params &&
          !sameFileName(params.fileName, (n.data.params as LoadStructureParams).fileName) &&
          (n.data.params as LoadStructureParams).edits?.length
        ) {
          (next as LoadStructureParams).edits = [];
        }
        return { ...n, data: { ...n.data, params: next } };
      }),
      // Rewriting a loader's edit list is a structure edit (see editRevision).
      editRevision: state.editRevision + ("edits" in params ? 1 : 0),
    }));
    get().execute();
  },

  toggleNode: (id) => {
    set((state) => ({
      nodes: state.nodes.map((n) => {
        if (n.id !== id) return n;
        return {
          ...n,
          data: { ...n.data, enabled: !n.data.enabled },
        };
      }),
    }));
    get().execute();
  },

  selectNode: (id) => {
    set((state) => ({
      nodes: state.nodes.map((n) =>
        (n.id === id) === (n.selected === true) ? n : { ...n, selected: n.id === id },
      ),
    }));
  },

  batch: (update) => {
    const { _batch } = get();
    _batch.depth++;
    try {
      return update();
    } finally {
      _batch.depth--;
      if (_batch.depth === 0 && _batch.executePending) {
        _batch.executePending = false;
        get().execute();
      }
    }
  },

  execute: () => {
    const { _batch } = get();
    if (_batch.depth > 0) {
      _batch.executePending = true;
      return;
    }
    const {
      nodes,
      edges,
      snapshot,
      structureFrames,
      structureMeta,
      structureProvider,
      fileFrames,
      fileMeta,
      fileProvider,
      fileVectors,
      nodeSnapshots,
      nodeParseErrors,
      nodeStreamingData,
    } = get();
    const ctx: PipelineExecutionContext = {
      snapshot,
      structureFrames,
      structureMeta,
      structureProvider,
      fileFrames,
      fileMeta,
      fileProvider,
      fileVectors,
      nodeSnapshots,
      nodeStreamingData,
    };

    // Run validation and execution
    const validationErrors = validatePipeline(nodes, edges);
    const { viewportState, nodeErrors: executionErrors } = executePipeline(nodes, edges, ctx);

    // Merge validation, execution, and parse errors
    const merged: Record<string, NodeError[]> = {};
    for (const [id, errs] of validationErrors) {
      merged[id] = [...errs];
    }
    for (const [id, errs] of executionErrors) {
      if (!merged[id]) merged[id] = [];
      merged[id].push(...errs);
    }
    for (const [id, message] of Object.entries(nodeParseErrors)) {
      if (!merged[id]) merged[id] = [];
      merged[id].push({ message, severity: "error" });
    }

    set({ viewportState, nodeErrors: merged });
  },

  openFile: async (file, opts) => {
    await performOpenFile(api, file, opts);
  },

  serialize: () => {
    const { nodes, edges } = get();
    return serializePipeline(nodes, edges);
  },

  deserialize: (json) => {
    const { nodes, edges, layoutPending } = deserializeAndPlace(json);
    // Clear all execution context tied to the previous graph: per-node
    // snapshots are keyed by node ID and would orphan across opens, but
    // worse, the global snapshot/frames/vectors fields would silently
    // bleed into the new pipeline's execution. Hosts (JupyterLab,
    // VSCode) reuse this singleton store across documents, so every
    // .megane.json open must start from a clean slate.
    disposeIfLazy(get().fileProvider);
    disposeIfLazy(get().structureProvider);
    set({
      nodes,
      edges,
      layoutPending,
      viewportState: { ...DEFAULT_VIEWPORT_STATE },
      ...CLEARED_EXECUTION_CONTEXT,
      ...NO_GENERATED_UNDO,
    });
    get().execute();
  },

  loadPipeline: (json, nodeSnapshots) => {
    const { nodes, edges, layoutPending } = deserializeAndPlace(json);
    // Pick a primary snapshot for the legacy `snapshot` field so the
    // Viewport's loadSnapshot path still has data to render. Iterate in
    // node-id order to be deterministic across hosts.
    const sortedIds = Object.keys(nodeSnapshots).sort();
    const primarySnapshot = sortedIds.length > 0 ? nodeSnapshots[sortedIds[0]].snapshot : null;
    disposeIfLazy(get().fileProvider);
    disposeIfLazy(get().structureProvider);
    set({
      nodes,
      edges,
      layoutPending,
      viewportState: { ...DEFAULT_VIEWPORT_STATE },
      ...CLEARED_EXECUTION_CONTEXT,
      ...NO_GENERATED_UNDO,
      nodeSnapshots: { ...nodeSnapshots },
      snapshot: primarySnapshot,
    });
    get().execute();
  },

  applyGeneratedPipeline: (json, opts) => {
    const prev = get();
    // Carry the loaded files' params into the JSON before the graph is built
    // from it: the edges the deserializer derives depend on them (a loader
    // with a trajectory feeds the viewport's trajectory port), and the model's
    // loaders say no file and no trajectory.
    const draft = mergeGeneratedGraph(prev, deserializePipeline(json).nodes);
    const generated = deserializePipeline(withFileBoundParams(json, draft.nodes));
    const merged = mergeGeneratedGraph(prev, generated.nodes);
    let checkpointId: number | null = null;
    let stack = prev.generatedUndoStack;
    if (opts?.checkpoint) {
      checkpointId = nextCheckpointId++;
      const checkpoint: GraphCheckpoint = {
        id: checkpointId,
        nodes: prev.nodes,
        edges: prev.edges,
        nodeSnapshots: prev.nodeSnapshots,
        nodeParseErrors: prev.nodeParseErrors,
        nodeStreamingData: prev.nodeStreamingData,
      };
      stack = [...stack, checkpoint].slice(-MAX_GENERATED_UNDO);
    }
    // Laid out from estimated sizes; the editor refines it once measured.
    const { nodes } = getLayoutedElements(merged.nodes, generated.edges);
    set({
      nodes,
      edges: generated.edges,
      layoutPending: true,
      nodeSnapshots: merged.nodeSnapshots,
      nodeParseErrors: merged.nodeParseErrors,
      nodeStreamingData: merged.nodeStreamingData,
      generatedUndoStack: stack,
    });
    get().execute();
    return checkpointId;
  },

  undoGeneratedPipeline: () => {
    const stack = get().generatedUndoStack;
    const checkpoint = stack[stack.length - 1];
    if (!checkpoint) return false;
    set({
      nodes: checkpoint.nodes,
      edges: checkpoint.edges,
      layoutPending: false,
      nodeSnapshots: checkpoint.nodeSnapshots,
      nodeParseErrors: checkpoint.nodeParseErrors,
      nodeStreamingData: checkpoint.nodeStreamingData,
      generatedUndoStack: stack.slice(0, -1),
    });
    get().execute();
    return true;
  },

  setInspectorLayers: (layers) => {
    const { nodes, edges } = get();
    const viewport = nodes.find((n) => n.type === "viewport");
    if (!viewport) return;

    // Prefer the node currently feeding viewport.particle (e.g. replicate) as
    // the branch source so filtered layers inherit any supercell expansion.
    const baseEdge = edges.find(
      (e) =>
        e.target === viewport.id &&
        (e.targetHandle ?? "") === "particle" &&
        !isInspectorLayerId(e.source),
    );
    let source: { nodeId: string; handle: string } | null = null;
    if (baseEdge) {
      source = { nodeId: baseEdge.source, handle: baseEdge.sourceHandle ?? "particle" };
    } else {
      const loader = nodes.find((n) => n.type === "load_structure");
      if (loader) source = { nodeId: loader.id, handle: "particle" };
    }
    if (!source) return;

    const next = reconcileInspectorLayers(nodes, edges, layers, source, viewport.id);
    set({ nodes: next.nodes, edges: next.edges });
    get().execute();
  },

  setQuickStyle: (patch) => {
    const { nodes, edges } = get();
    const next = applyQuickStyle(nodes, edges, patch);
    if (next.nodes === nodes && next.edges === edges) return;
    set({ nodes: next.nodes, edges: next.edges });
    get().execute();
  },

  pushEditOp: (op) => {
    const loader = findPrimaryLoader(get().nodes);
    if (!loader) return "";
    get().updateNodeParams(loader.id, { edits: [...loaderEdits(loader), op] });
    return loader.id;
  },

  replaceLastEditOp: (op) => {
    const loader = findPrimaryLoader(get().nodes);
    const edits = loaderEdits(loader);
    if (!loader || edits.length === 0) return;
    get().updateNodeParams(loader.id, { edits: [...edits.slice(0, -1), op] });
  },

  undoEditOp: () => {
    const loader = findPrimaryLoader(get().nodes);
    const edits = loaderEdits(loader);
    if (!loader || edits.length === 0) return null;
    const last = edits[edits.length - 1];
    get().updateNodeParams(loader.id, { edits: edits.slice(0, -1) });
    return last;
  },

  clearEditOps: () => {
    const loader = findPrimaryLoader(get().nodes);
    if (!loader || loaderEdits(loader).length === 0) return;
    get().updateNodeParams(loader.id, { edits: [] });
  },

  pendingTemplateId: null,

  applyTemplate: (templateId) => {
    const template = PIPELINE_TEMPLATES.find((t) => t.id === templateId);
    if (!template) return;
    const raw = template.create();
    const { nodes, edges } = getLayoutedElements(raw.nodes, raw.edges);
    disposeIfLazy(get().fileProvider);
    disposeIfLazy(get().structureProvider);
    set({
      nodes,
      edges,
      layoutPending: true,
      viewportState: { ...DEFAULT_VIEWPORT_STATE },
      pendingTemplateId: templateId,
      ...CLEARED_EXECUTION_CONTEXT,
      ...NO_GENERATED_UNDO,
    });
    get().execute();
  },

  clearPendingTemplate: () => {
    set({ pendingTemplateId: null });
  },

  autoLayout: () => {
    const { nodes, edges } = get();
    const { nodes: layoutedNodes } = getLayoutedElements(nodes, edges);
    set({ nodes: layoutedNodes, layoutPending: !allNodesMeasured(nodes) });
  },

  reset: () => {
    // Laid out like the initial graph: the default pipelines carry no
    // positions of their own (see `graphFactory.ts`).
    const { nodes, edges } = createInitialGraph();
    disposeIfLazy(get().fileProvider);
    disposeIfLazy(get().structureProvider);
    set({
      nodes,
      edges,
      layoutPending: true,
      viewportState: { ...DEFAULT_VIEWPORT_STATE },
      ...CLEARED_EXECUTION_CONTEXT,
      ...NO_GENERATED_UNDO,
    });
  },
});

// Default app-wide singleton — used by the webapp, PipelineEditor, node
// components, and any host that wants a shared global pipeline. The Jupyter
// widget intentionally does NOT use this: each MolecularViewer needs an
// isolated store so that two viewers in the same notebook don't stomp on
// each other's pipeline (loadPipeline replaces nodes/edges/snapshot).
export const usePipelineStore = create<PipelineStore>(pipelineStateCreator);

// Factory for hosts that need a private pipeline store (e.g. each Jupyter
// widget instance). Returns a vanilla Zustand store; consume with `useStore`
// from "zustand" inside React.
export function createPipelineStore(): StoreApi<PipelineStore> {
  return createStore<PipelineStore>(pipelineStateCreator);
}

// ── Test-only window hook ──────────────────────────────────────────────
// Publishes the singleton so Playwright specs (tests/e2e/lib/pipeline.ts) can
// drive addNode / removeNode / connectEdge / updateNodeParams without
// scripting React Flow mouse interactions. Registered through the shared
// registry so a mounted <MeganeProvider> can take the hook over with the
// store it actually renders — see src/stores/testRegistry.ts. No-op outside
// testMode.
registerTestStores(GLOBAL_BUNDLE_ID, { pipeline: usePipelineStore });
