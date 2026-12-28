/**
 * Unified data source hook.
 * Wraps streaming (WebSocket) and local (WASM) data sources behind a
 * common interface so that index.tsx doesn't need mode-switching boilerplate.
 */

import { useCallback } from "react";
import { useMeganeWebSocket } from "./useMeganeWebSocket";
import { useMeganeLocal, type MeganeLocalState } from "./useMeganeLocal";
import type { DataMode, Snapshot, TrajectoryMeta } from "../types";
import type { StructureParseResult } from "../parsers/structure";

export interface DataSource {
  snapshot: Snapshot | null;
  meta: TrajectoryMeta | null;

  seekFrame: (frameIdx: number) => void;
  uploadStructure: (file: File, preParsed?: StructureParseResult) => void;
  uploadTrajectory: (file: File) => void;

  /** Access to the full local state for demo loading etc. */
  local: MeganeLocalState;
}

async function uploadFiles(pdb: File): Promise<void> {
  const form = new FormData();
  form.append("pdb", pdb);
  await fetch("/api/upload", { method: "POST", body: form });
}

export function useDataSource(mode: DataMode): DataSource {
  const wsUrl =
    mode === "streaming"
      ? `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`
      : null;
  const ws = useMeganeWebSocket(wsUrl);
  const local = useMeganeLocal();

  const snapshot = mode === "streaming" ? ws.snapshot : local.snapshot;
  const meta = mode === "streaming" ? ws.meta : local.meta;

  const seekFrame = useCallback(
    (frameIdx: number) => {
      // A streamed frame is asked for by the playback store's frame provider.
      if (mode === "local") {
        local.seekFrame(frameIdx);
      }
    },
    [mode, local.seekFrame],
  );

  const uploadStructure = useCallback(
    (file: File, preParsed?: StructureParseResult) => {
      if (mode === "streaming") {
        uploadFiles(file);
      } else if (preParsed) {
        // The pipeline load_structure node already parsed this file; reuse its
        // result so we don't read + WASM-parse the same file a second time
        // (previously this doubled the wall-clock parse time on every open).
        void local.applyStructureResult(preParsed, file.name);
      } else {
        local.loadFile(file);
      }
    },
    [mode, local.loadFile, local.applyStructureResult],
  );

  const uploadTrajectory = useCallback(
    (file: File) => {
      if (mode === "local") {
        local.loadXtc(file);
      }
    },
    [mode, local.loadXtc],
  );

  return {
    snapshot,
    meta,
    seekFrame,
    uploadStructure,
    uploadTrajectory,
    local,
  };
}
