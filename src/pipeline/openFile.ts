/**
 * Single canonical entry point for "open a file in megane".
 *
 * `performOpenFile` classifies the file by extension and configures the
 * pipeline accordingly:
 *
 * - `.megane.json`              → deserialize the pipeline, attach companion
 *                                 structure / trajectory files by basename.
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
 * This module is host-agnostic so the webapp, VSCode webview, JupyterLab
 * DocWidget, and anywidget bundle can share a single ingestion path. Hosts
 * call it via the `openFile` action on `usePipelineStore`.
 */

import type { StoreApi } from "zustand";
import type { Node, Edge } from "@xyflow/react";
import { parseStructureFile, parseTopBonds, parsePsfBonds } from "../parsers/structure";
import {
  basename,
  isVaspBareName,
  LAMMPS_DATA_EXT,
  lammpsPrefixExt,
  STRUCTURE_EXTS,
  TRAJECTORY_EXTS,
} from "../parsers/fileNames";
import { parseTrajectoryByName } from "../parsers/trajectoryDispatch";
import { parseSpectrum } from "../parsers/spectrum";
import { loadVectorFileData } from "../logic/vectorSourceLogic";
import { companionFileName } from "./companionFiles";
import { parseVolumetric } from "./executors/parseVolumetric";
import { createMinimalStructurePipeline } from "./defaults";
import { getLayoutedElements } from "./layout";
import type { PipelineNodeData } from "./execute";
import type { PipelineStore } from "./store";
import type { SerializedPipeline } from "./types";
import type { Snapshot, BondSource } from "../types";
import type { StructureParseResult } from "../parsers/structure";
import { LazyFrameProvider } from "../stream/LazyFrameProvider";

export type OpenFileMode = "replace" | "merge";

export interface OpenFileOptions {
  /** "replace" wipes the current graph and installs a minimal pipeline before
   * loading. "merge" keeps the existing graph and only updates target nodes.
   * Defaults to "replace" unless the current graph already contains a
   * matching loader (then "merge"). */
  mode?: OpenFileMode;
  /** Companion files for `.megane.json` opens. Matched to nodes by basename. */
  companions?: File[];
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
 * pipeline; every structure-open path (`openFile`, the legacy
 * `useMeganeLocal` loader the VSCode / JupyterLab single-file viewers use, and
 * the Load Structure node's own file picker) calls it, so a file opens the
 * same way on every host.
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
 * no longer matches. The node's `fileName` is cleared whenever no file
 * trajectory is left, so it never names a file that is not loaded.
 */
export function applyStructureToPipeline(
  api: StoreApi<PipelineStore>,
  loaderId: string,
  result: AppliedStructure,
  fileName: string,
): void {
  api.getState().batch(() => writeStructure(api, loaderId, result, fileName));
}

function writeStructure(
  api: StoreApi<PipelineStore>,
  loaderId: string,
  result: AppliedStructure,
  fileName: string,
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

  syncAddBondSourceForLoader(api.getState(), loaderId, fileName);

  // Offer embedded vector channels to the load_vector node UI; nothing
  // renders until the user activates one (a parse must not switch a visual
  // overlay on as a side effect).
  const channels = result.vectorChannels ?? [];
  state.setEmbeddedVectorChannels(
    channels.length > 0 ? channels.map((ch) => ({ name: ch.name, frames: ch.frames })) : null,
  );

  if (!isPrimary) return;

  const trajNodeId = findNodeId(api, "load_trajectory");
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
    state.setFileFrames(null, null);
    if (trajNodeId) {
      state.updateNodeParams(trajNodeId, { source: "structure", fileName: "" });
    }
    return;
  }

  state.setStructureFrames(null, null);
  // A loaded file trajectory survives a structure swap only while it still
  // fits the atoms; never drop one on the very first load (no previous
  // structure), which may be racing a follow-up trajectory load.
  if (prevSnapshot && prevSnapshot.nAtoms !== result.snapshot.nAtoms) {
    state.setFileFrames(null, null);
  }
  if (trajNodeId) {
    const after = api.getState();
    const fileTrajectoryLive = !!after.fileProvider || (after.fileFrames?.length ?? 0) > 0;
    state.updateNodeParams(
      trajNodeId,
      fileTrajectoryLive ? { source: "file" } : { source: "file", fileName: "" },
    );
  }
}

/**
 * The newest load request per store and per target node. Parses can finish out
 * of order — the worker reads each file in full first, so a small file dropped
 * right after a big one can be done first — and a load that is no longer the
 * newest for its node must not overwrite the one that is.
 */
const loadGenerations = new WeakMap<StoreApi<PipelineStore>, Map<string, number>>();

/** Register a load into `target`; the result tells whether it is still the newest. */
function beginLoad(api: StoreApi<PipelineStore>, target: string): () => boolean {
  let generations = loadGenerations.get(api);
  if (!generations) {
    generations = new Map();
    loadGenerations.set(api, generations);
  }
  const generation = (generations.get(target) ?? 0) + 1;
  generations.set(target, generation);
  return () => generations.get(target) === generation;
}

/**
 * Register a structure load into the `load_structure` node `loaderId`, for a
 * load path outside `openFile` (the Load Structure node's own file picker).
 * The result tells whether it is still the newest load into that node, from
 * either path.
 */
export function beginStructureLoad(api: StoreApi<PipelineStore>, loaderId: string): () => boolean {
  return beginLoad(api, `structure:${loaderId}`);
}

/**
 * Await a load's parse. Resolves to null when a newer load into the same node
 * started meanwhile, whose result (or failure) is the one that counts; a
 * failure of the newest load still throws.
 */
async function parseUnlessSuperseded<T>(
  isLatest: () => boolean,
  parse: Promise<T>,
): Promise<T | null> {
  try {
    const result = await parse;
    return isLatest() ? result : null;
  } catch (err) {
    if (!isLatest()) return null;
    throw err;
  }
}

async function openStructure(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: OpenFileOptions,
): Promise<void> {
  const target = opts.targetNodeId ?? findNodeId(api, "load_structure") ?? "";
  const isLatest = beginStructureLoad(api, target);
  const result = await parseUnlessSuperseded(isLatest, parseStructureFile(file));
  if (!result) return;
  const loaderId = ensureStructureLoader(api, opts);
  applyStructureToPipeline(api, loaderId, result, file.name);
}

async function openTrajectory(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: OpenFileOptions,
): Promise<void> {
  const state = api.getState();
  const loaderId = findNodeId(api, "load_structure");
  const loaderSnapshot = loaderId ? state.nodeSnapshots[loaderId]?.snapshot : null;
  if (!loaderId || !loaderSnapshot) {
    throw new Error(
      `Cannot open ${file.name}: load a structure file first. Trajectory files require a structure to know the atom count and identities.`,
    );
  }

  const target = opts.targetNodeId ?? findNodeId(api, "load_trajectory") ?? "";
  const isLatest = beginLoad(api, `trajectory:${target}`);
  const parsed = await parseUnlessSuperseded(
    isLatest,
    parseTrajectoryByName(file, loaderSnapshot.nAtoms, loaderSnapshot.elements),
  );
  // The frames were read against `loaderSnapshot`; a structure opened while
  // they parsed may have other atoms, so they no longer belong to anything.
  if (!parsed || api.getState().nodeSnapshots[loaderId]?.snapshot !== loaderSnapshot) return;
  const { frames, meta } = parsed;

  state.batch(() => {
    state.setFileFrames(frames, meta ?? null);
    const trajId = opts.targetNodeId ?? findNodeId(api, "load_trajectory");
    if (trajId) {
      state.updateNodeParams(trajId, { fileName: file.name, source: "file" });
    }
  });
}

async function openPipeline(
  api: StoreApi<PipelineStore>,
  file: File,
  opts: OpenFileOptions,
): Promise<void> {
  const text = await readBlobAsText(file);
  const pipeline = JSON.parse(text) as SerializedPipeline;
  if (pipeline.version !== 3) {
    throw new Error(
      `Not a valid Megane pipeline file (version 3 required, got ${pipeline.version})`,
    );
  }

  api.getState().deserialize(pipeline);

  const companions = opts.companions ?? [];
  if (companions.length === 0) return;

  const fileMap = new Map(companions.map((f) => [f.name, f]));

  // Phase 1: structure files. Match by basename of the node's fileName.
  let firstSnapshot: Snapshot | null = null;
  for (const node of pipeline.nodes ?? []) {
    if (node.type !== "load_structure") continue;
    const fname = companionFileName(node);
    if (!fname) continue;
    const name = basename(fname);
    const f = fileMap.get(name);
    if (!f) continue;
    const result = await parseStructureFile(f);
    const state = api.getState();
    state.batch(() => {
      state.setNodeSnapshot(node.id, {
        snapshot: result.snapshot,
        frames: result.frames.length > 0 ? result.frames : null,
        meta: result.meta,
        labels: result.labels,
      });
      state.updateNodeParams(node.id, {
        fileName: name,
        hasTrajectory: result.frames.length > 0,
        hasCell: !!result.snapshot.box,
      });
    });
    if (!firstSnapshot) firstSnapshot = result.snapshot;
  }

  // Phase 2: trajectory files. Single global trajectory channel — only
  // attach the first one we find that has a matching companion.
  for (const node of pipeline.nodes ?? []) {
    if (node.type !== "load_trajectory") continue;
    if (!firstSnapshot) break;
    const fname = companionFileName(node);
    if (!fname) continue;
    const name = basename(fname);
    const f = fileMap.get(name);
    if (!f) continue;
    const { frames, meta } = await parseTrajectoryByName(
      f,
      firstSnapshot.nAtoms,
      firstSnapshot.elements,
    );
    const state = api.getState();
    state.batch(() => {
      state.setFileFrames(frames, meta ?? null);
      state.updateNodeParams(node.id, { fileName: name });
    });
    break;
  }

  // Phase 3: the other file-bearing nodes (see companionFiles.ts). What they
  // load is ephemeral — a topology's bond list, a grid, a spectrum, vectors —
  // so the saved pipeline only names the file and the data comes back from the
  // companion here, as it would when the user drops the file on the node. A
  // file that fails to parse is reported on its node rather than aborting the
  // whole open.
  let vectorsAttached = false;
  for (const node of pipeline.nodes ?? []) {
    if (
      node.type !== "add_bond" &&
      node.type !== "load_volumetric" &&
      node.type !== "load_spectrum" &&
      node.type !== "load_vector"
    ) {
      continue;
    }
    const fname = companionFileName(node);
    if (!fname) continue;
    const name = basename(fname);
    const f = fileMap.get(name);
    if (!f) continue;
    await attachAuxiliaryCompanion(api, node.id, node.type, f, name, () => {
      // Single global vector channel, like the trajectory: first one wins, and
      // it needs a structure for the atom count.
      if (vectorsAttached || !firstSnapshot) return null;
      vectorsAttached = true;
      return firstSnapshot.nAtoms;
    });
  }
}

async function attachAuxiliaryCompanion(
  api: StoreApi<PipelineStore>,
  nodeId: string,
  type: "add_bond" | "load_volumetric" | "load_spectrum" | "load_vector",
  file: File,
  name: string,
  claimVectorAtoms: () => number | null,
): Promise<void> {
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
      const nAtoms = claimVectorAtoms();
      if (nAtoms === null) return;
      try {
        const { vectors } = await loadVectorFileData(file, nAtoms);
        state.batch(() => {
          state.setFileVectors(vectors);
          state.updateNodeParams(nodeId, { fileName: name });
        });
      } catch (err) {
        console.error(`Failed to load vector file ${name}:`, err);
      }
      return;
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
      return openStructure(api, file, opts);
    case "trajectory":
      return openTrajectory(api, file, opts);
    case "unknown":
    default:
      throw new Error(`Unsupported file type: ${file.name}`);
  }
}
