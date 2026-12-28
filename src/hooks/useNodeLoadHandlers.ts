/**
 * Custom hook that wires up node-level file load event handlers.
 * Manages structure, trajectory, and vector load handler registration/teardown.
 * Returns a ref to the primary load_structure node ID for downstream use.
 */

import { useEffect, useRef, type MutableRefObject } from "react";
import {
  useScopedPipelineStore,
  usePipelineStoreApi,
  useLoadHandlers,
} from "../stores/MeganeProvider";
import { loadVectorFileData } from "../logic/vectorSourceLogic";
import { parseStructureFile } from "../parsers/structure";
import { mayHaveMoreFrames } from "../parsers/frameSniff";
import type { StructureParseResult } from "../parsers/structure";
import { applyStructureToPipeline, beginStructureLoad } from "../pipeline/openFile";
import { lazyStructureKind } from "../pipeline/streamingLoad";
import type { Snapshot } from "../types";
import type {
  StructureLoadHandler,
  TrajectoryLoadHandler,
  VectorLoadHandler,
} from "../stores/loadHandlers";

interface UseNodeLoadHandlersOptions {
  snapshot: Snapshot | null;
  onUploadStructure: (file: File, preParsed?: StructureParseResult) => void;
  onUploadTrajectory?: (file: File) => void;
}

/**
 * Registers node load event handlers for structure, trajectory, and vector nodes.
 * Returns a ref containing the ID of the primary load_structure node.
 */
export function useNodeLoadHandlers({
  snapshot,
  onUploadStructure,
  onUploadTrajectory,
}: UseNodeLoadHandlersOptions): MutableRefObject<string | null> {
  const setNodeParseError = useScopedPipelineStore((s) => s.setNodeParseError);
  const clearNodeParseError = useScopedPipelineStore((s) => s.clearNodeParseError);
  const setFileVectors = useScopedPipelineStore((s) => s.setFileVectors);
  const pipelineNodes = useScopedPipelineStore((s) => s.nodes);

  const pipelineApi = usePipelineStoreApi();
  const loadHandlers = useLoadHandlers();

  const primaryNodeIdRef = useRef<string | null>(null);

  // Track the primary load_structure node (first one, for backward compat)
  useEffect(() => {
    const primary = pipelineNodes.find((n) => n.type === "load_structure");
    primaryNodeIdRef.current = primary?.id ?? null;
  }, [pipelineNodes]);

  // Wire up structure load handler
  useEffect(() => {
    const handler: StructureLoadHandler = (nodeId, file) => {
      const isPrimary = nodeId === primaryNodeIdRef.current;
      // Parses finish out of order (a small file picked right after a big one
      // can be done first); only the newest load into this node may land.
      const isLatest = beginStructureLoad(pipelineApi, nodeId);

      // A large multi-frame file whose frames can stream: the host loads it,
      // through the same `loadStructure` that `openFile` uses, which streams
      // only into the primary node. Any other file is parsed here, where a
      // failure is shown on the node, as is an unreadable file's.
      const lazyKind = isPrimary ? lazyStructureKind(file.name, file.size) : null;
      if (lazyKind) {
        mayHaveMoreFrames(file, lazyKind).then(
          (streams) => (streams ? streamIt() : parseEagerly()),
          parseEagerly,
        );
      } else {
        parseEagerly();
      }

      function streamIt() {
        if (!isLatest()) return;
        clearNodeParseError(nodeId);
        onUploadStructure(file);
      }

      function parseEagerly() {
        parseStructureFile(file)
          .then((result) => {
            if (!isLatest()) return;
            clearNodeParseError(nodeId);
            // The same helper every structure-open path uses: node snapshot,
            // AddBond source, embedded vector channels and — for the primary
            // node — the global structure/trajectory state.
            applyStructureToPipeline(pipelineApi, nodeId, result, file.name);
            // For the primary node, also drive the legacy load path for
            // trajectory/label/bond source management. Pass the ALREADY-parsed
            // result so it reuses this parse instead of reading + WASM-parsing the
            // same file a second time (previously ~2x wall-clock per open). Doing
            // it inside .then also removes the prior race between this parse and
            // the legacy path's concurrent parse.
            if (isPrimary) {
              onUploadStructure(file, result);
            }
          })
          .catch((err: unknown) => {
            if (!isLatest()) return;
            const message = err instanceof Error ? err.message : String(err);
            setNodeParseError(nodeId, `Failed to parse file: ${message}`);
          });
      }
    };
    loadHandlers.setStructure(handler);
    return () => {
      // Only release the slot if it is still ours — StrictMode's double-effect
      // otherwise has the first cleanup clear the second registration.
      if (loadHandlers.structure === handler) loadHandlers.setStructure(null);
    };
  }, [
    onUploadStructure,
    setNodeParseError,
    clearNodeParseError,
    setFileVectors,
    pipelineApi,
    loadHandlers,
  ]);

  // Wire up trajectory load handler
  useEffect(() => {
    if (!onUploadTrajectory) return;
    const handler: TrajectoryLoadHandler = (file) => onUploadTrajectory(file);
    loadHandlers.setTrajectory(handler);
    return () => {
      if (loadHandlers.trajectory === handler) loadHandlers.setTrajectory(null);
    };
  }, [onUploadTrajectory, loadHandlers]);

  // Wire up vector load handler
  useEffect(() => {
    const handler: VectorLoadHandler = (file) => {
      const nAtoms = snapshot?.nAtoms ?? 0;
      if (nAtoms === 0) return;
      loadVectorFileData(file, nAtoms)
        .then(({ vectors }) => {
          setFileVectors(vectors);
        })
        .catch((err: unknown) => {
          console.error("Failed to load vector file:", err);
        });
    };
    loadHandlers.setVector(handler);
    return () => {
      if (loadHandlers.vector === handler) loadHandlers.setVector(null);
    };
  }, [snapshot, setFileVectors, loadHandlers]);

  return primaryNodeIdRef;
}
