/**
 * Local (in-memory) data source hook.
 * Loads structure and trajectory files into the pipeline store in the browser —
 * no server communication needed — and mirrors what is loaded as React state.
 * How a file is read, and how its frames stream in, is `openFile.ts`'s job.
 */

import { useState, useRef, useCallback } from "react";
import { parseStructureText } from "../parsers/structure";
import type { StructureParseResult } from "../parsers/structure";
import type { ProgressiveFile } from "../hosts/progressiveFile";
import { usePipelineStoreApi } from "../stores/MeganeProvider";
import {
  applyStructureToPipeline,
  applyTopologyFile,
  beginStructureLoad,
  ensureStructureLoader,
  firstStructure,
  loadStructure,
  loadTrajectory,
} from "../pipeline/openFile";
import type { LoadTrajectoryParams } from "../pipeline/types";
import type { Snapshot, Frame, TrajectoryMeta, TrajectorySource } from "../types";

/** What the viewer calls the frames a structure file carries itself. */
const STRUCTURE_FRAMES_NAME = "PDB models";

export interface MeganeLocalState {
  snapshot: Snapshot | null;
  frame: Frame | null;
  meta: TrajectoryMeta | null;
  connected: boolean;
  currentFrame: number;
  currentFrameRef: React.MutableRefObject<number>;
  pdbFileName: string | null;
  xtcFileName: string | null;
  loadFile: (pdb: File, topFile?: File) => Promise<void>;
  loadFileProgressive: (file: ProgressiveFile, topFile?: File) => Promise<void>;
  applyStructureResult: (
    result: StructureParseResult,
    fileName: string,
    topFile?: File,
  ) => Promise<void>;
  loadText: (text: string, fileName?: string) => Promise<StructureParseResult>;
  loadXtc: (xtc: File) => Promise<void>;
  seekFrame: (frameIdx: number) => void;
  trajectorySource: TrajectorySource;
  setTrajectorySource: (source: TrajectorySource) => void;
  hasStructureFrames: boolean;
  hasFileFrames: boolean;
}

export function useMeganeLocal(): MeganeLocalState {
  // Resolved through the provider, so a viewer inside a <MeganeProvider> has
  // its loader write to the same store the viewer renders. With no provider
  // this is the module-global singleton, exactly as before.
  const pipelineApi = usePipelineStoreApi();

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [meta, setMeta] = useState<TrajectoryMeta | null>(null);
  const [currentFrame, setCurrentFrame] = useState(0);
  const [pdbFileName, setPdbFileName] = useState<string | null>(null);
  const [xtcFileName, setXtcFileName] = useState<string | null>(null);
  const [trajectorySource, setTrajectorySourceState] = useState<TrajectorySource>("structure");
  const [hasStructureFrames, setHasStructureFrames] = useState(false);
  const [hasFileFrames, setHasFileFrames] = useState(false);

  const currentFrameRef = useRef(0);
  const trajectorySourceRef = useRef<TrajectorySource>("structure");

  // The trajectory that plays now, from its first frame.
  const showTrajectory = useCallback(
    (source: TrajectorySource, meta: TrajectoryMeta | null, fileName: string | null) => {
      trajectorySourceRef.current = source;
      setTrajectorySourceState(source);
      setMeta(meta);
      setXtcFileName(fileName);
      setFrame(null);
      setCurrentFrame(0);
      currentFrameRef.current = 0;
    },
    [],
  );

  const showStructure = useCallback(
    (result: StructureParseResult, fileName: string) => {
      const hasFrames = result.frames.length > 0;
      setSnapshot(result.snapshot);
      setPdbFileName(fileName);
      setHasStructureFrames(hasFrames);
      setHasFileFrames(false);
      showTrajectory(
        hasFrames ? "structure" : "file",
        result.meta,
        result.meta ? STRUCTURE_FRAMES_NAME : null,
      );
    },
    [showTrajectory],
  );

  // Apply an ALREADY-parsed structure result without re-reading or re-parsing
  // the file. Exposed so callers that have already parsed the file (e.g. the
  // pipeline load_structure node handler) can reuse the result instead of
  // paying a second file read + WASM parse. It is a new load: the frames of an
  // older one must not land on top of it.
  const applyStructureResult = useCallback(
    async (result: StructureParseResult, fileName: string, topFile?: File) => {
      beginStructureLoad(pipelineApi);
      const loaderId = ensureStructureLoader(pipelineApi);
      applyStructureToPipeline(pipelineApi, loaderId, result, fileName);
      showStructure(result, fileName);
      if (topFile) await applyTopologyFile(pipelineApi.getState(), loaderId, topFile);
    },
    [pipelineApi, showStructure],
  );

  // Resolves once the structure is up; the frames of a large file follow.
  const loadFile = useCallback(
    (file: File | ProgressiveFile, topFile?: File) =>
      loadStructure(pipelineApi, file, {
        onShown: async (result, loaderId) => {
          showStructure(result, file.name);
          // The format's bond source is in place ("distance" for a GRO); a
          // sibling .top the host found overwrites it with topology bonds.
          if (topFile) await applyTopologyFile(pipelineApi.getState(), loaderId, topFile);
        },
        onStreaming: (streamed) => {
          setHasStructureFrames(true);
          showTrajectory("structure", streamed, STRUCTURE_FRAMES_NAME);
        },
      }).shown,
    [pipelineApi, showStructure, showTrajectory],
  );

  const loadText = useCallback(
    async (text: string, fileName = "caffeine_water.pdb") => {
      const isLatest = beginStructureLoad(pipelineApi);
      const result = await parseStructureText(text, fileName);
      if (isLatest()) await applyStructureResult(result, fileName);
      return result;
    },
    [pipelineApi, applyStructureResult],
  );

  const loadXtc = useCallback(
    async (xtc: File) => {
      if (!firstStructure(pipelineApi)) {
        throw new Error("Load a structure before loading a trajectory");
      }
      await loadTrajectory(pipelineApi, xtc, {
        onShown: (loaded) => {
          setHasFileFrames(true);
          showTrajectory("file", loaded, xtc.name);
        },
      }).shown;
    },
    [pipelineApi, showTrajectory],
  );

  const seekFrame = useCallback(
    (frameIdx: number) => {
      const { fileFrames, structureFrames } = pipelineApi.getState();
      const base = firstStructure(pipelineApi);
      const frames = trajectorySourceRef.current === "file" ? fileFrames : structureFrames;
      const next =
        frameIdx === 0
          ? base && { frameId: 0, nAtoms: base.nAtoms, positions: base.positions }
          : frames?.[frameIdx - 1];
      if (next) setFrame(next);
      setCurrentFrame(frameIdx);
      currentFrameRef.current = frameIdx;
    },
    [pipelineApi],
  );

  const setTrajectorySource = useCallback(
    (source: TrajectorySource) => {
      const state = pipelineApi.getState();
      if (source === "structure") {
        const own = state.structureProvider?.meta ?? state.structureMeta;
        showTrajectory(source, own, own && STRUCTURE_FRAMES_NAME);
        return;
      }
      const node = state.nodes.find((n) => n.type === "load_trajectory");
      const fileName = (node?.data.params as LoadTrajectoryParams | undefined)?.fileName;
      showTrajectory(source, state.fileProvider?.meta ?? state.fileMeta, fileName || null);
    },
    [pipelineApi, showTrajectory],
  );

  return {
    snapshot,
    frame,
    meta,
    connected: true,
    currentFrame,
    currentFrameRef,
    pdbFileName,
    xtcFileName,
    loadFile,
    loadFileProgressive: loadFile,
    applyStructureResult,
    loadText,
    loadXtc,
    seekFrame,
    trajectorySource,
    setTrajectorySource,
    hasStructureFrames,
    hasFileFrames,
  };
}
