/**
 * Single canonical entry point for "open a file in megane".
 *
 * `performOpenFile` classifies the file by extension and configures the
 * pipeline accordingly:
 *
 * - `.megane.json`              → deserialize the pipeline, attach the files
 *                                 its nodes name by basename: the structures
 *                                 first, each other one as it arrives.
 * - structure formats           → ensure a minimal pipeline exists, parse the
 *                                 file, and feed the result into the first
 *                                 `load_structure` node (snapshot, frames,
 *                                 fileName, hasTrajectory, hasCell).
 * - pure trajectory formats     → require an existing `load_structure` to be
 *                                 populated; otherwise reject. On success,
 *                                 push frames into the global `fileFrames`
 *                                 channel and update the first
 *                                 `load_trajectory` node's fileName.
 *
 * The frames of a large file are not held: `streamingLoad.ts` shows its first
 * frame and then attaches a provider that decodes the others when they are
 * needed (`structureProvider` / `fileProvider`).
 *
 * This module is host-agnostic so the webapp, VSCode webview, JupyterLab
 * DocWidget, and anywidget bundle can share a single ingestion path. Hosts
 * call it via the `openFile` action on `usePipelineStore`.
 */

import type { StoreApi } from "zustand";
import type { Node, Edge } from "@xyflow/react";
import { parseTopBonds, parsePsfBonds } from "../parsers/structure";
import {
  basename,
  isVaspBareName,
  LAMMPS_DATA_EXT,
  lammpsPrefixExt,
  STRUCTURE_EXTS,
  TRAJECTORY_EXTS,
} from "../parsers/fileNames";
import { parseSpectrum } from "../parsers/spectrum";
import { loadVectorFileData } from "../logic/vectorSourceLogic";
import { companionFileName, type CompanionNodeType } from "./companionFiles";
import { parseVolumetric } from "./executors/parseVolumetric";
import { createMinimalStructurePipeline } from "./defaults";
import { getLayoutedElements } from "./layout";
import type { PipelineNodeData } from "./execute";
import type { PipelineStore } from "./store";
import { distanceBondParams } from "./distanceBonds";
import { loadStructureFile, loadTrajectoryFile } from "./streamingLoad";
import { DEFAULT_VIEWPORT_STATE, type SerializedPipeline } from "./types";
import type { BondSource, Frame, Snapshot, TrajectoryMeta, VectorChannel } from "../types";
import type { StructureParseResult } from "../parsers/structure";
import type { ProgressiveFile } from "../hosts/progressiveFile";
import { LazyFrameProvider } from "../stream/LazyFrameProvider";

export type OpenFileMode = "replace" | "merge";

/** A file its host is still fetching. */
export interface PendingFile {
  name: string;
  /** Resolves to null when there is no such file after all. */
  file: Promise<File | null>;
}

export interface OpenFileOptions {
  /** "replace" wipes the current graph and installs a minimal pipeline before
   * loading. "merge" keeps the existing graph and only updates target nodes.
   * Defaults to "replace" unless the current graph already contains a
   * matching loader (then "merge"). */
  mode?: OpenFileMode;
  /**
   * Companion files for `.megane.json` opens. Matched to nodes by basename. A
   * host that has to fetch them passes promises, so that the structures are
   * drawn while the other files are on their way.
   */
  companions?: (File | PendingFile)[];
  /** Called when a `.megane.json`'s structures are drawn, before its other files are in. */
  onStructuresShown?: () => void;
  /** Force the parsed result into a specific node ID instead of the first
   * matching loader. Useful for UI-driven file picker drops on a specific
   * node. */
  targetNodeId?: string;
}

type FileKind = "structure" | "trajectory" | "pipeline" | "unknown";

// Other spellings of a PDB entry that a generic open (drag-drop, a JupyterLab
// document merge) accepts and parses as PDB. They mirror the PDB family in
// megane_core::bonds::FILE_BOND_EXTS; the Load Structure picker does not list
// them.
const PDB_ALIAS_EXTS = [".ent", ".pdbx"];

const PIPELINE_SUFFIX = ".megane.json";

// Structure formats that embed bond information directly in the file
// (PDB CONECT records, MOL/SDF bond block, LAMMPS data Bonds section).
// Other supported structure formats (xyz, gro, cif, traj) carry no bond
// information, so VDW distance inference is the more useful default.
//
// This list mirrors the canonical policy in the Rust core
// (`megane_core::bonds::FILE_BOND_EXTS` / `default_bond_source`), which the
// Python host consumes via PyO3 so every host opens the same file with the
// same bonds. It is duplicated here only because this synchronous load path
// runs before the WASM module is guaranteed to be initialised — change both
// lists together (a test on each side pins the contents).
const FILE_BOND_EXTS = [
  ".pdb",
  ".ent",
  ".pdbx",
  ".mol",
  ".sdf",
  ".data",
  ".lammps",
  ".cml",
  ".c3xml",
  // Odyssey <bond> / HESSIAN connectivity. A file that declares none still
  // falls back to distance inference, since `nFileBonds` stays 0.
  ".xodydata",
  ".odydata",
];

export function defaultBondSourceForFile(filename: string): "structure" | "distance" {
  const lower = filename.toLowerCase();
  if (FILE_BOND_EXTS.some((ext) => lower.endsWith(ext))) return "structure";
  // LAMMPS data named by its leading keyword (`data.peptide`).
  return lammpsPrefixExt(filename) === LAMMPS_DATA_EXT ? "structure" : "distance";
}

/**
 * Switch the AddBond node(s) consuming `loaderId`'s `particle` output to a
 * bondSource that matches the file format: `"structure"` for formats that
 * embed bonds (PDB/MOL/SDF/LAMMPS data), `"distance"` (VDW inference) for
 * formats that don't (XYZ/GRO/CIF/traj). Only nodes wired to the targeted
 * loader are touched; user-customised AddBond nodes wired elsewhere are
 * left alone.
 */
export function syncAddBondSourceForLoader(
  state: PipelineStore,
  loaderId: string,
  filename: string,
): void {
  syncAddBondSource(state, loaderId, defaultBondSourceForFile(filename));
}

/**
 * Set every AddBond node fed (directly or through particle pass-through
 * nodes) by `loaderId` to `desired`. `syncAddBondSourceForLoader` derives
 * `desired` from a file name; a blank cell to build into has no file and
 * asks for `"structure"` outright so the bonds the user draws are shown.
 */
export function syncAddBondSource(
  state: PipelineStore,
  loaderId: string,
  desired: "structure" | "distance",
): void {
  const targets = new Set<string>();
  // Walk forward along particle-carrying edges. AddBond may sit downstream of
  // particle pass-through nodes (symmetry / wrap / replicate / filter / modify /
  // color / representation), so we traverse through those to find it rather than only
  // looking at the loader's direct neighbours.
  const PASS_THROUGH = new Set([
    "symmetry",
    "wrap",
    "replicate",
    "filter",
    "modify",
    "color",
    "representation",
    "drawing_boundary",
  ]);
  const visited = new Set<string>([loaderId]);
  const stack: string[] = [loaderId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of state.edges) {
      if (edge.source !== id) continue;
      // Only follow particle-bearing outputs (load_structure "particle",
      // replicate "particle", filter/modify/color/representation "out").
      const sh = edge.sourceHandle ?? "particle";
      if (sh !== "particle" && sh !== "out") continue;
      const targetNode = state.nodes.find((n) => n.id === edge.target);
      if (!targetNode) continue;
      if (targetNode.type === "add_bond") {
        if ((edge.targetHandle ?? "particle") === "particle") targets.add(targetNode.id);
      } else if (PASS_THROUGH.has(targetNode.type ?? "") && !visited.has(targetNode.id)) {
        // Only chase particle inputs into the pass-through node.
        if ((edge.targetHandle ?? "particle") === "particle" || edge.targetHandle === "in") {
          visited.add(targetNode.id);
          stack.push(targetNode.id);
        }
      }
    }
  }
  for (const id of targets) {
    state.updateNodeParams(id, { bondSource: desired });
  }
}

function classify(filename: string): FileKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith(PIPELINE_SUFFIX)) return "pipeline";
  // Structure is checked first so a format listed in both lists (a LAMMPS dump,
  // which can be opened standalone as a structure OR attached as a trajectory)
  // defaults to a standalone structure load on a generic/drag-drop open. The two
  // lists are otherwise disjoint, so pure trajectory formats are unaffected.
  for (const ext of STRUCTURE_EXTS) if (lower.endsWith(ext)) return "structure";
  for (const ext of PDB_ALIAS_EXTS) if (lower.endsWith(ext)) return "structure";
  if (isVaspBareName(lower)) return "structure";
  // LAMMPS's `data.*` / `dump.*` names: both resolve to structure extensions
  // (a dump opens standalone, like `.lammpstrj` above).
  if (lammpsPrefixExt(lower)) return "structure";
  for (const ext of TRAJECTORY_EXTS) if (lower.endsWith(ext)) return "trajectory";
  return "unknown";
}

/**
 * Read a Blob/File as UTF-8 text. Prefers `Blob.text()` when available
 * (browsers, modern Node) and falls back to `FileReader` for jsdom-based
 * test environments where Blob.text/arrayBuffer are not polyfilled.
 */
async function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof (blob as Blob & { text?: () => Promise<string> }).text === "function") {
    return (blob as Blob & { text: () => Promise<string> }).text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsText(blob);
  });
}

/**
 * Replace the graph with the minimal structure pipeline and drop every piece
 * of data the old graph held — per-node snapshots, parse errors, streaming
 * data and the global structure / trajectory / vector channels — so nothing
 * from the previous file leaks into the new graph. Lazy (worker-backed)
 * providers are disposed before they are dropped.
 */
export function installMinimalGraph(api: StoreApi<PipelineStore>): void {
  const prev = api.getState();
  for (const provider of [prev.fileProvider, prev.structureProvider]) {
    if (provider instanceof LazyFrameProvider) provider.dispose();
  }
  const raw = createMinimalStructurePipeline();
  const { nodes, edges } = getLayoutedElements(raw.nodes, raw.edges);
  api.setState({
    nodes: nodes as Node<PipelineNodeData>[],
    edges: edges as Edge[],
    layoutPending: true,
    nodeSnapshots: {},
    nodeParseErrors: {},
    nodeStreamingData: {},
    snapshot: null,
    structureFrames: null,
    structureMeta: null,
    structureProvider: null,
    fileFrames: null,
    fileMeta: null,
    fileProvider: null,
    fileVectors: null,
    // The viewer goes from frames to frames of the same shape as to other
    // positions of one trajectory: at the frame it is at, playing on.
    viewportState: { ...DEFAULT_VIEWPORT_STATE },
    _loads: {},
  });
}

function findNodeId(
  api: StoreApi<PipelineStore>,
  type: "load_structure" | "load_trajectory",
): string | null {
  return api.getState().nodes.find((n) => n.type === type)?.id ?? null;
}

/**
 * Return the `load_structure` node a structure open should fill, installing
 * the minimal pipeline first when `mode` is "replace" or the graph has no
 * loader at all. `mode` defaults to "merge" when a loader exists.
 */
export function ensureStructureLoader(
  api: StoreApi<PipelineStore>,
  opts: { mode?: OpenFileMode; targetNodeId?: string } = {},
): string {
  const hasLoader = api.getState().nodes.some((n) => n.type === "load_structure");
  const mode: OpenFileMode = opts.mode ?? (hasLoader ? "merge" : "replace");
  if (mode === "replace" || !hasLoader) {
    installMinimalGraph(api);
  }
  const loaderId = opts.targetNodeId ?? findNodeId(api, "load_structure");
  if (!loaderId) {
    throw new Error("No load_structure node available after installing minimal pipeline");
  }
  return loaderId;
}

/** The parts of a structure parse that `applyStructureToPipeline` consumes. */
export type AppliedStructure = Pick<
  StructureParseResult,
  "snapshot" | "frames" | "meta" | "labels"
> &
  Partial<Pick<StructureParseResult, "vectorChannels">>;

/**
 * Write a parsed structure file into the `load_structure` node `loaderId`.
 *
 * This is the one place that decides what opening a structure does to the
 * pipeline; every structure-open path (`loadStructure`, which `openFile` and
 * the `useMeganeLocal` loader of the VSCode / JupyterLab single-file viewers
 * go through, and the Load Structure node's own file picker) calls it, so a
 * file opens the same way on every host.
 *
 * For any loader it sets the node snapshot and `fileName` / `hasTrajectory` /
 * `hasCell`, picks the downstream AddBond source from the file format, and
 * offers the file's embedded vector channels to the load_vector node UI.
 *
 * For the graph's primary (first) loader it also owns the global trajectory
 * state: the structure-frame channel always follows the new file (so a
 * single-frame file never inherits the previous file's frames), a
 * multi-frame file switches the first load_trajectory node to its
 * "structure" source and drops any file trajectory, and a single-frame file
 * switches it back to "file", dropping a loaded trajectory whose atom count
 * no longer matches. The node's `fileName` and error are cleared whenever no
 * file trajectory is left, so it never names a file that is not loaded.
 *
 * `restore` puts the file back into a saved graph instead: the graph already
 * says where its bonds come from and which trajectory it plays.
 */
export function applyStructureToPipeline(
  api: StoreApi<PipelineStore>,
  loaderId: string,
  result: AppliedStructure,
  fileName: string,
  restore = false,
): void {
  api.getState().batch(() => writeStructure(api, loaderId, result, fileName, restore));
}

function writeStructure(
  api: StoreApi<PipelineStore>,
  loaderId: string,
  result: AppliedStructure,
  fileName: string,
  restore: boolean,
): void {
  const state = api.getState();
  const isPrimary = findNodeId(api, "load_structure") === loaderId;
  const prevSnapshot = state.nodeSnapshots[loaderId]?.snapshot ?? null;
  const hasFrames = result.frames.length > 0;

  state.setNodeSnapshot(loaderId, {
    snapshot: result.snapshot,
    frames: hasFrames ? result.frames : null,
    meta: result.meta,
    labels: result.labels,
  });
  state.updateNodeParams(loaderId, {
    fileName,
    hasTrajectory: hasFrames,
    hasCell: !!result.snapshot.box,
  });

  offerVectorChannels(state, result.vectorChannels ?? []);
  if (restore) return;

  syncAddBondSourceForLoader(api.getState(), loaderId, fileName);

  if (!isPrimary) return;

  if (hasFrames) {
    // Multi-frame structure (.traj, multi-MODEL PDB, multi-frame XYZ): the
    // frames live in the structure file itself. Feed the structure channel
    // and switch LoadTrajectory to its visible "structure" source instead of
    // silently removing it from the graph.
    state.setStructureFrames(
      result.frames,
      result.meta ?? {
        nFrames: result.frames.length + 1,
        timestepPs: 1.0,
        nAtoms: result.snapshot.nAtoms,
      },
    );
    playStructureFrames(api);
  } else {
    state.setStructureFrames(null, null);
    // A loaded file trajectory survives a structure swap only while it still
    // fits the atoms; never drop one on the very first load (no previous
    // structure), which may be racing a follow-up trajectory load.
    if (prevSnapshot && prevSnapshot.nAtoms !== result.snapshot.nAtoms) {
      state.setFileFrames(null, null);
    }
  }

  const trajNodeId = findNodeId(api, "load_trajectory");
  if (!trajNodeId) return;
  const after = api.getState();
  const fileTrajectoryLive = !!after.fileProvider || (after.fileFrames?.length ?? 0) > 0;
  if (!hasFrames) {
    state.updateNodeParams(
      trajNodeId,
      fileTrajectoryLive ? { source: "file" } : { source: "file", fileName: "" },
    );
  }
  // What the node says of a file that did not fit the structure before goes with
  // the file's name. (The whole of a file whose frame 0 is up has its snapshot.)
  if (!fileTrajectoryLive && result.snapshot !== prevSnapshot) {
    state.clearNodeParseError(trajNodeId);
  }
}

/** Play the structure file's own frames, in place of a trajectory file. */
function playStructureFrames(api: StoreApi<PipelineStore>): void {
  const state = api.getState();
  state.setFileFrames(null, null);
  const trajNodeId = findNodeId(api, "load_trajectory");
  if (trajNodeId) state.updateNodeParams(trajNodeId, { source: "structure", fileName: "" });
}

/**
 * Offer a file's embedded vector channels to the load_vector node UI; nothing
 * renders until the user activates one (a parse must not switch a visual
 * overlay on as a side effect).
 */
function offerVectorChannels(state: PipelineStore, channels: VectorChannel[]): void {
  state.setEmbeddedVectorChannels(
    channels.length > 0 ? channels.map((ch) => ({ name: ch.name, frames: ch.frames })) : null,
  );
}

/**
 * Register a load into `target`; the result tells whether it is still the
 * newest. Parses can finish out of order — the worker reads each file in full
 * first, so a small file dropped right after a big one can be done first — and
 * a load that is no longer the newest for its node must not overwrite the one
 * that is. Neither may one land in a graph that replaced the one it was for.
 */
function beginLoad(api: StoreApi<PipelineStore>, target: string): () => boolean {
  const load = {};
  api.setState((s) => ({ _loads: { ...s._loads, [target]: load } }));
  return () => api.getState()._loads[target] === load;
}

/**
 * Register a structure load into the `load_structure` node `loaderId` (the
 * graph's first by default), for a host that parses the file itself. The
 * result tells whether it is still the newest load into that node, from any
 * path.
 */
export function beginStructureLoad(
  api: StoreApi<PipelineStore>,
  loaderId = findNodeId(api, "load_structure") ?? "",
): () => boolean {
  return beginLoad(api, `structure:${loaderId}`);
}

/** The structure trajectories belong to: the one in the first loader that has any. */
export function firstStructure(api: StoreApi<PipelineStore>): Snapshot | null {
  const { nodes, nodeSnapshots } = api.getState();
  const loader = nodes.find((n) => n.type === "load_structure" && nodeSnapshots[n.id]);
  return loader ? nodeSnapshots[loader.id].snapshot : null;
}

/** A file being loaded. Both promises reject when it cannot be read. */
export interface FileLoad {
  /** Resolves when its first frame is up (all of it, if it is parsed whole). */
  shown: Promise<void>;
  /** Resolves when all of its frames are available. */
  done: Promise<void>;
}

/** Say on the loader `nodeId`, if it is still there, why its file cannot be read. */
export function showLoadError(
  api: StoreApi<PipelineStore>,
  nodeId: string | null,
  err: unknown,
): void {
  const state = api.getState();
  const node = state.nodes.find((n) => n.id === nodeId);
  const message = err instanceof Error ? err.message : String(err);
  if (node) state.setNodeParseError(node.id, `Failed to parse file: ${message}`);
}

/**
 * Start `load`, which calls the function it is given once the first frame is
 * up. If it fails, the node that `loaderId` then gives says why. A load that
 * something newer replaced just ends, even if it failed: what counts is then
 * the newer one's result.
 */
function startLoad(
  api: StoreApi<PipelineStore>,
  loaderId: () => string | null,
  isCurrent: () => boolean,
  load: (onShown: () => void) => Promise<void>,
): FileLoad {
  api.getState().clearNodeParseError(loaderId() ?? "");
  let onShown!: () => void;
  const firstFrame = new Promise<void>((resolve) => (onShown = resolve));
  const done = load(onShown).catch((err: unknown) => {
    if (!isCurrent()) return;
    showLoadError(api, loaderId(), err);
    throw err;
  });
  const shown = Promise.race([firstFrame, done]);
  // A caller that waits for one of them leaves the other's failure unhandled.
  done.catch(() => {});
  shown.catch(() => {});
  return { shown, done };
}

export interface LoadStructureOptions extends Pick<OpenFileOptions, "mode" | "targetNodeId"> {
  /** Put the file back into a saved graph (see `applyStructureToPipeline`). */
  restore?: boolean;
  /**
   * The pipeline has `result` in its loader `loaderId`: frame 0, or the whole
   * file, which may follow the frame 0 shown before. The load waits for it.
   */
  onShown?: (result: StructureParseResult, loaderId: string) => void | Promise<void>;
  /** The pipeline plays the file's frames, decoded as they are needed. */
  onStreaming?: (meta: TrajectoryMeta) => void;
}

/**
 * Load a structure file into the pipeline, in two phases when it is large
 * (`streamingLoad.ts`). Its frames stream only in the graph's first loader,
 * the one whose frames play; any other loader gets them all in memory.
 */
export function loadStructure(
  api: StoreApi<PipelineStore>,
  source: File | ProgressiveFile,
  opts: LoadStructureOptions = {},
): FileLoad {
  const firstLoaderId = findNodeId(api, "load_structure");
  const streams = (opts.targetNodeId ?? firstLoaderId) === firstLoaderId;
  let isLatest = beginStructureLoad(api, opts.targetNodeId);
  let shown: Snapshot | null = null;
  let playing: unknown = null;
  const isCurrent = () => isLatest() && (shown === null || firstStructure(api) === shown);
  const target = () => (shown ? null : opts.targetNodeId) ?? findNodeId(api, "load_structure");

  return startLoad(api, target, isCurrent, (onShown) =>
    loadStructureFile(source, {
      isCurrent,
      bondParams: distanceBondParams(api.getState().nodes),
      async show(result) {
        const loaderId = ensureStructureLoader(api, shown ? {} : opts);
        // The graph may be a new one, which does not know of this load yet.
        isLatest = beginStructureLoad(api, loaderId);
        shown = result.snapshot;
        applyStructureToPipeline(api, loaderId, result, source.name, opts.restore);
        playing = fileTrajectory(api);
        await opts.onShown?.(result, loaderId);
        onShown();
      },
      ...(streams && {
        stream(provider, channels) {
          const state = api.getState();
          state.batch(() => {
            state.setStructureProvider(provider);
            const loaderId = findNodeId(api, "load_structure");
            if (loaderId) state.updateNodeParams(loaderId, { hasTrajectory: true });
            // A trajectory attached since frame 0 was shown is the user's
            // newer choice: it goes on playing, with its own vectors.
            if (fileTrajectory(api) !== playing) return;
            if (channels.length > 0) offerVectorChannels(state, channels);
            if (!opts.restore) playStructureFrames(api);
          });
          opts.onStreaming?.(provider.meta);
        },
      }),
    }),
  );
}

/** The load that brought each trajectory: of a large file, first frame 0 and then all of it. */
const trajectoryLoads = new WeakMap<object, unknown>();

/** What identifies the trajectory file that is attached, if one is. */
function fileTrajectory(api: StoreApi<PipelineStore>): unknown {
  const { fileProvider, fileFrames } = api.getState();
  const frames = fileProvider ?? fileFrames;
  return frames && (trajectoryLoads.get(frames) ?? frames);
}

export interface LoadTrajectoryOptions extends Pick<OpenFileOptions, "targetNodeId"> {
  /** Put the file back into a saved graph, which says whether it is the one to play. */
  restore?: boolean;
  /** The pipeline has frames of the file: frame 0 on its own first, then all. */
  onShown?: (meta: TrajectoryMeta | null) => void;
}

/**
 * Load a trajectory of the structure in the pipeline, in two phases when the
 * file is large (`streamingLoad.ts`).
 */
export function loadTrajectory(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: LoadTrajectoryOptions = {},
): FileLoad {
  const structure = firstStructure(api);
  if (!structure) {
    throw new Error(
      `Cannot open ${file.name}: load a structure file first. Trajectory files require a structure to know the atom count and identities.`,
    );
  }
  const target = () => opts.targetNodeId ?? findNodeId(api, "load_trajectory");
  const isLatest = beginLoad(api, `trajectory:${target() ?? ""}`);
  let frame0: Frame[] | null = null;
  // The frames are read against `structure`; one opened meanwhile may have
  // other atoms. Once frame 0 is attached, the pipeline drops it with the
  // structure it does not fit, like any trajectory.
  const isCurrent = () =>
    isLatest() &&
    (frame0 ? api.getState().fileFrames === frame0 : firstStructure(api) === structure);

  return startLoad(api, target, isCurrent, (onShown) => {
    const attach = (
      frames: Frame[] | LazyFrameProvider,
      meta: TrajectoryMeta | null,
      channels?: VectorChannel[],
    ) => {
      trajectoryLoads.set(frames, isLatest);
      const state = api.getState();
      state.batch(() => {
        if (Array.isArray(frames)) state.setFileFrames(frames, meta);
        else state.setFileProvider(frames);
        const trajNodeId = target();
        if (trajNodeId) {
          state.updateNodeParams(trajNodeId, {
            fileName: file.name,
            ...(!opts.restore && { source: "file" }),
          });
        }
        if (channels) offerVectorChannels(state, channels);
      });
      opts.onShown?.(meta);
      onShown();
    };
    return loadTrajectoryFile(file, structure, {
      isCurrent,
      bondParams: distanceBondParams(api.getState().nodes),
      show(frames, meta, channels) {
        frame0 = frames;
        attach(frames, meta, channels);
      },
      stream(provider, channels) {
        attach(provider, provider.meta, channels);
      },
    });
  });
}

async function openPipeline(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: OpenFileOptions,
): Promise<void> {
  const files = new Map<string, Promise<File | null>>();
  for (const companion of opts.companions ?? []) {
    const arrival = "file" in companion ? companion.file : Promise.resolve(companion);
    arrival.catch(() => {}); // A fetch that fails is reported where its file is needed.
    files.set(companion.name, arrival);
  }

  const text = await readBlobAsText(file);
  const pipeline = JSON.parse(text) as SerializedPipeline;
  if (pipeline.version !== 3) {
    throw new Error(
      `Not a valid Megane pipeline file (version 3 required, got ${pipeline.version})`,
    );
  }

  api.getState().deserialize(pipeline);

  const isOpen = beginLoad(api, "pipeline");

  /** Load the file of each `type` node in turn, until `load` returns true. */
  const attach = async (
    type: CompanionNodeType,
    load: (nodeId: string, file: File, name: string) => Promise<boolean | void>,
  ): Promise<void> => {
    for (const node of pipeline.nodes ?? []) {
      const fname = node.type === type ? companionFileName(node) : null;
      if (!fname) continue;
      const f = await files.get(basename(fname));
      // A file that took its time is dropped if another document is open by
      // then (whose nodes may have the same ids), or if the user has removed
      // its node or given it another file.
      const params = api.getState().nodes.find((n) => n.id === node.id)?.data.params;
      if (!f || !isOpen() || !params || companionFileName(params) !== fname) continue;
      if (await load(node.id, f, basename(fname))) return;
    }
  };

  // Phase 1: structure files.
  const structures: Promise<void>[] = [];
  await attach("load_structure", async (targetNodeId, f) => {
    const { shown, done } = loadStructure(api, f, { targetNodeId, restore: true });
    structures.push(done);
    await shown;
  });
  if (structures.length > 0 && isOpen()) opts.onStructuresShown?.();
  // What follows belongs to the structures as they end up: one whose atoms
  // vary is shown again once it is parsed whole.
  await Promise.all(structures);

  // Phase 2: the other files, each as it arrives.
  await Promise.all([
    attach("load_trajectory", async (targetNodeId, f) => {
      if (!firstStructure(api)) return false;
      await loadTrajectory(api, f, { targetNodeId, restore: true }).done;
      // Single global trajectory channel: the first one that is there wins.
      return true;
    }),
    // What the rest load (see companionFiles.ts) is ephemeral (a topology's
    // bond list, a grid, a spectrum, vectors), so the saved pipeline only names
    // the file and the data comes back from the companion here, as it would
    // when the user drops the file on the node. A file that fails to parse is
    // reported on its node rather than aborting the whole open.
    ...(["add_bond", "load_volumetric", "load_spectrum", "load_vector"] as const).map((type) =>
      attach(type, (nodeId, f, name) => attachAuxiliaryCompanion(api, nodeId, type, f, name)),
    ),
  ]);
}

/** Returns true when no other node of this `type` can load a file next to this one. */
async function attachAuxiliaryCompanion(
  api: StoreApi<PipelineStore>,
  nodeId: string,
  type: "add_bond" | "load_volumetric" | "load_spectrum" | "load_vector",
  file: File,
  name: string,
): Promise<boolean | void> {
  const state = api.getState();
  switch (type) {
    case "add_bond": {
      const lower = name.toLowerCase();
      if (!lower.endsWith(".top") && !lower.endsWith(".psf")) return;
      const text = await readBlobAsText(file);
      try {
        const bondFileData = lower.endsWith(".psf")
          ? await parsePsfBonds(text, 0xffffffff)
          : await parseTopBonds(text, 0xffffffff);
        // Keep the saved bondSource: the user may have switched the node away
        // from "file" while leaving the topology attached.
        state.updateNodeParams(nodeId, { bondFileName: name, bondFileData });
      } catch (err) {
        console.error(`Failed to parse topology ${name}:`, err);
      }
      return;
    }
    case "load_volumetric": {
      const text = await readBlobAsText(file);
      try {
        state.updateNodeParams(nodeId, {
          fileName: name,
          volumetricData: parseVolumetric(name, text),
          parseError: null,
        });
      } catch (err) {
        state.updateNodeParams(nodeId, {
          fileName: name,
          volumetricData: null,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    case "load_spectrum": {
      const text = await readBlobAsText(file);
      try {
        const spectrumData = await parseSpectrum(text);
        state.updateNodeParams(nodeId, { fileName: name, spectrumData, parseError: null });
      } catch (err) {
        state.updateNodeParams(nodeId, {
          fileName: name,
          spectrumData: null,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    case "load_vector": {
      // Single global vector channel, like the trajectory: first one wins, and
      // it needs a structure for the atom count.
      const structure = firstStructure(api);
      if (!structure) return;
      try {
        const { vectors } = await loadVectorFileData(file, structure.nAtoms);
        state.batch(() => {
          state.setFileVectors(vectors);
          state.updateNodeParams(nodeId, { fileName: name });
        });
      } catch (err) {
        console.error(`Failed to load vector file ${name}:`, err);
      }
      return true;
    }
  }
}

/**
 * Parse a topology file (.top or .psf) and apply the resulting bonds to every
 * AddBond node that is downstream of `loaderId` in the current graph.
 *
 * This is the programmatic equivalent of the user dropping a .top file onto
 * the AddBond node in the UI.  Call it *after* `syncAddBondSourceForLoader`
 * so it overwrites the format-based default ("distance" for GRO).
 */
export async function applyTopologyFile(
  state: PipelineStore,
  loaderId: string,
  topFile: File,
): Promise<void> {
  const text = await readBlobAsText(topFile);
  const lower = topFile.name.toLowerCase();
  const bondIndices = lower.endsWith(".psf")
    ? await parsePsfBonds(text, 0xffffffff)
    : await parseTopBonds(text, 0xffffffff);

  const PASS_THROUGH = new Set([
    "symmetry",
    "wrap",
    "replicate",
    "filter",
    "modify",
    "color",
    "representation",
    "drawing_boundary",
  ]);
  const visited = new Set<string>([loaderId]);
  const stack: string[] = [loaderId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const edge of state.edges) {
      if (edge.source !== id) continue;
      const sh = edge.sourceHandle ?? "particle";
      if (sh !== "particle" && sh !== "out") continue;
      const targetNode = state.nodes.find((n) => n.id === edge.target);
      if (!targetNode) continue;
      if (targetNode.type === "add_bond") {
        if ((edge.targetHandle ?? "particle") === "particle") {
          state.updateNodeParams(targetNode.id, {
            bondSource: "file" as BondSource,
            bondFileName: topFile.name,
            bondFileData: bondIndices,
          });
        }
      } else if (PASS_THROUGH.has(targetNode.type ?? "") && !visited.has(targetNode.id)) {
        if ((edge.targetHandle ?? "particle") === "particle" || edge.targetHandle === "in") {
          visited.add(targetNode.id);
          stack.push(targetNode.id);
        }
      }
    }
  }
}

/**
 * Entry point used by `usePipelineStore.openFile`. Hosts should not call
 * this directly — use the store action so subscribers see the changes.
 */
export async function performOpenFile(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: OpenFileOptions = {},
): Promise<void> {
  const kind = classify(file.name);
  switch (kind) {
    case "pipeline":
      return openPipeline(api, file, opts);
    case "structure":
      return loadStructure(api, file, opts).done;
    case "trajectory":
      return loadTrajectory(api, file, opts).done;
    case "unknown":
    default:
      throw new Error(`Unsupported file type: ${file.name}`);
  }
}
