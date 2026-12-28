/**
 * Simplified megane viewer for Jupyter widget embedding.
 * Minimal UI: Viewport + Timeline + Tooltip + MeasurementPanel, plus the
 * opt-in Quick Style panel (`MolecularViewer(quick_style=True)`).
 *
 * The visual pipeline editor is intentionally not mounted here — it is
 * webapp / JupyterLab / VSCode only. Pipeline data still flows in via
 * `pipelineJson` + `nodeSnapshotsData` from `MolecularViewer.set_pipeline()`.
 * Quick Style is the one exception that edits the pipeline in the widget: it
 * only changes node parameters (no graph UI), and every change is written
 * back through `onPipelineChange` so it lands in `_pipeline_json` and in the
 * notebook's saved widget state.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand";
import { Viewport } from "./Viewport";
import { Timeline } from "./Timeline";
import { Tooltip } from "./Tooltip";
import { MeasurementPanel } from "./MeasurementPanel";
import { ViewAxisControls } from "./ViewAxisControls";
import { XRControls } from "./XRControls";
import { CollapsiblePanel } from "./CollapsiblePanel";
import { QuickStylePanel } from "./QuickStylePanel";
import { OVERLAY_INSET } from "./overlayLayout";
import { MoleculeRenderer, type MeganeCameraState } from "../renderer/MoleculeRenderer";
import { latticeVectors, type ViewAxis } from "../renderer/cameraOrientation";
import { useAtomSelection } from "../hooks/useAtomSelection";
import { useFrameDistanceBonds } from "../hooks/useFrameDistanceBonds";
import { distanceBondParams } from "../pipeline/distanceBonds";
import { useViewportStateSync } from "../hooks/useViewportStateSync";
import { useControlledPlayback } from "../hooks/useControlledPlayback";
import { createPipelineStore, type PipelineStore } from "../pipeline/store";
import type { AddBondParams, FrameProvider } from "../pipeline/types";
import { HostFrameProvider } from "../stream/HostFrameProvider";
import { decodeSnapshot, decodeHeader, MSG_SNAPSHOT } from "../protocol/protocol";
import type { Snapshot, Frame, Measurement, HoverInfo } from "../types";
import { applyThemeBackground, useRendererThemeBackground } from "../stores/useThemeStore";

interface WidgetViewerProps {
  snapshot: Snapshot | null;
  frame: Frame | null;
  currentFrame: number;
  totalFrames: number;
  onSeek: (frame: number) => void;
  /** Where the frames that `onSeek` moves to come from, if they take time to come. */
  frames?: FrameProvider | null;
  /** Called when the playhead has come to rest (paused, or a scrub has ended). */
  onRest?: () => void;
  selectedAtoms?: number[];
  onMeasurementChange?: (measurement: Measurement | null) => void;
  pipelineJson?: string;
  nodeSnapshotsData?: Record<string, DataView>;
  onPipelineChange?: (json: string) => void;
  /** Initial camera state to restore on first snapshot load. */
  initialCameraState?: MeganeCameraState | null;
  /** Called when camera state changes (after user interaction ends). */
  onCameraStateChange?: (state: MeganeCameraState) => void;
  /**
   * A camera state set from Python after mount (`viewer.camera_state = …`).
   * Applied to the live view whenever a new object arrives.
   */
  cameraState?: MeganeCameraState | null;
  /** Show the Quick Style panel (the `quick_style` traitlet). */
  quickStyle?: boolean;
  // Optional pipeline store override. Each Jupyter widget mount creates its
  // own private store so multiple MolecularViewers in the same notebook do
  // not share state. Tests pass their own store to inspect internal state.
  pipelineStore?: StoreApi<PipelineStore>;
}

/** Quick Style edits are written back to Python at most this often while dragging. */
export const QUICK_STYLE_SYNC_DELAY_MS = 300;

/**
 * The pipeline JSON Quick Style writes back to `_pipeline_json`.
 *
 * `serialize()` leaves out an add_bond node's `bondFileData`, which the editor
 * hosts read again from the topology file the node names. In the widget the
 * indices Python parsed for `AddBonds(top=...)` and sent inside the pipeline
 * JSON are the only copy, so they are written back with the rest.
 */
function quickStylePipelineJson(state: PipelineStore): string {
  const pipeline = state.serialize();
  const nodes = pipeline.nodes.map((node) => {
    if (node.type !== "add_bond") return node;
    const params = state.nodes.find((n) => n.id === node.id)?.data.params as
      | AddBondParams
      | undefined;
    const data = params?.bondFileData;
    return data ? { ...node, bondFileData: Array.from(data) } : node;
  });
  return JSON.stringify({ ...pipeline, nodes });
}

/**
 * The load_structure node the Viewport's built-in meshes draw: the one the
 * store's `snapshot` (the lowest-id entry of `nodeSnapshots`) belongs to.
 * `undefined` on the legacy `.load()` path, which has no per-node snapshots —
 * the first particle stream is the structure then.
 */
function primaryNodeId(state: PipelineStore): string | undefined {
  const { snapshot, nodeSnapshots } = state;
  if (!snapshot) return undefined;
  return Object.keys(nodeSnapshots)
    .sort()
    .find((id) => nodeSnapshots[id].snapshot === snapshot);
}

/**
 * The structure to draw: the primary node's particles as they reach the
 * viewport, i.e. after every node in between (Symmetry, Wrap, Replicate, …).
 * The file's own snapshot is the fallback while nothing reaches the viewport.
 */
function primaryPipelineSnapshot(state: PipelineStore): Snapshot | null {
  if (!state.snapshot) return null;
  const id = primaryNodeId(state);
  const { particles } = state.viewportState;
  const particle = id === undefined ? particles[0] : particles.find((p) => p.sourceNodeId === id);
  return particle?.source ?? state.snapshot;
}

/** Decode a binary DataView into a Snapshot. */
function decodeNodeSnapshot(data: DataView): Snapshot | null {
  if (!data || data.byteLength === 0) return null;
  const buffer = new ArrayBuffer(data.byteLength);
  new Uint8Array(buffer).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  const { msgType } = decodeHeader(buffer);
  if (msgType === MSG_SNAPSHOT) {
    return decodeSnapshot(buffer);
  }
  return null;
}

export function WidgetViewer({
  snapshot,
  frame,
  currentFrame,
  totalFrames,
  onSeek,
  frames = null,
  onRest,
  selectedAtoms,
  onMeasurementChange,
  pipelineJson,
  nodeSnapshotsData,
  onPipelineChange,
  initialCameraState,
  onCameraStateChange,
  cameraState,
  quickStyle = false,
  pipelineStore: pipelineStoreProp,
}: WidgetViewerProps) {
  // Each WidgetViewer instance owns a private pipeline store. The webapp
  // singleton (`usePipelineStore`) is intentionally avoided here so that
  // multiple MolecularViewers in one notebook do not share state — without
  // this, the second viewer's loadPipeline() overwrites the first viewer's
  // pipeline, leaving it blank.
  const [defaultStore] = useState(() => createPipelineStore());
  const pipelineStore = pipelineStoreProp ?? defaultStore;

  const rendererRef = useRef<MoleculeRenderer | null>(null);
  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [bondCount, setBondCount] = useState<number>(0);
  const onCameraStateChangeRef = useRef(onCameraStateChange);
  onCameraStateChangeRef.current = onCameraStateChange;
  const initialCameraStateRef = useRef(initialCameraState);

  // A camera state Python sets on a displayed widget moves the view now; one
  // that arrives before the renderer exists is restored when it attaches.
  useEffect(() => {
    if (!cameraState) return;
    initialCameraStateRef.current = cameraState;
    rendererRef.current?.applyCameraState(cameraState);
  }, [cameraState]);

  const {
    selection,
    measurement,
    handleAtomRightClick,
    handleClearSelection,
    handleFrameUpdated,
    setExternalSelection,
  } = useAtomSelection(rendererRef, onMeasurementChange);

  // Keep a ref so handleRendererReady can apply the initial selection
  const selectedAtomsRef = useRef(selectedAtoms);
  selectedAtomsRef.current = selectedAtoms;

  // The playhead is the Python model's `frame_index`, so playback is
  // controlled: ticks go out through `onSeek` and come back as `currentFrame`.
  const playback = useControlledPlayback({ currentFrame, totalFrames, onSeek, frames, onRest });

  // Sync external atom selection from Python
  useEffect(() => {
    setExternalSelection(selectedAtoms ?? []);
  }, [selectedAtoms, setExternalSelection]);
  const storeSnapshot = useStore(pipelineStore, primaryPipelineSnapshot);
  const setSnapshot = useStore(pipelineStore, (s) => s.setSnapshot);

  // Apply pipeline + per-node snapshots from Python.
  //
  // Order matters: `deserialize()` clears `nodeSnapshots` (so opening a new
  // .megane.json doesn't bleed state across JupyterLab documents), so a
  // separate effect that calls `setNodeSnapshot` followed by another that
  // calls `deserialize` would race — the deserialize wins, leaves
  // nodeSnapshots empty, and `executeLoadStructure` produces no particles
  // (blank viewport). Using `loadPipeline` performs both updates in a
  // single store transaction so the post-deserialize execute() sees the
  // matching snapshots.
  const prevPipelineJsonRef = useRef<string>("");
  // The pipeline JSON this viewer last wrote back (Quick Style). When the
  // model echoes it, nothing else changed, so there is nothing to reload.
  const echoedPipelineJsonRef = useRef<string | null>(null);
  const prevInputsRef = useRef<{ snapshot: Snapshot | null; data?: Record<string, DataView> }>({
    snapshot: null,
  });
  useEffect(() => {
    const inputsUnchanged =
      prevInputsRef.current.snapshot === snapshot &&
      prevInputsRef.current.data === nodeSnapshotsData;
    prevInputsRef.current = { snapshot, data: nodeSnapshotsData };
    if (pipelineJson && pipelineJson === echoedPipelineJsonRef.current && inputsUnchanged) {
      return;
    }
    const store = pipelineStore.getState();
    const decodedSnapshots: Record<string, Parameters<typeof store.setNodeSnapshot>[1]> = {};
    if (nodeSnapshotsData) {
      for (const [nodeId, data] of Object.entries(nodeSnapshotsData)) {
        const decoded = decodeNodeSnapshot(data);
        if (decoded) {
          decodedSnapshots[nodeId] = {
            snapshot: decoded,
            frames: null,
            meta: null,
            labels: null,
          };
        }
      }
    }

    if (pipelineJson && pipelineJson !== prevPipelineJsonRef.current) {
      prevPipelineJsonRef.current = pipelineJson;
      try {
        const config = JSON.parse(pipelineJson);
        store.loadPipeline(config, decodedSnapshots);
      } catch {
        // Ignore invalid JSON
      }
    } else if (Object.keys(decodedSnapshots).length > 0) {
      // Pipeline JSON is unchanged but the per-node snapshots may have
      // refreshed (e.g. trajectory tick or a follow-up `.load()` call).
      for (const [nodeId, data] of Object.entries(decodedSnapshots)) {
        store.setNodeSnapshot(nodeId, data);
      }
      const sortedIds = Object.keys(decodedSnapshots).sort();
      setSnapshot(decodedSnapshots[sortedIds[0]].snapshot);
    } else {
      // Legacy `.load()` path: no pipeline JSON, no per-node snapshots.
      setSnapshot(snapshot);
    }
    // Re-applying the viewport state and restoring the camera are
    // useViewportStateSync's job: it runs once the Viewport has loaded the
    // snapshot these updates produce.
  }, [snapshot, nodeSnapshotsData, pipelineJson, setSnapshot, pipelineStore]);

  // The trajectory, as the pipeline's `load_trajectory` source. Python sends
  // (or embeds) the frames; the pipeline here never reads the trajectory file,
  // so without this the nodes between the trajectory and the viewport (Wrap,
  // Replicate) had nothing to map and the raw frame was drawn over a structure
  // they had changed. Declared after the pipeline effect on purpose:
  // `loadPipeline` clears the store's file channels, so the provider is put
  // back in the same commit.
  const hostProviderRef = useRef<HostFrameProvider | null>(null);
  useEffect(() => {
    const state = pipelineStore.getState();
    const nAtoms = state.snapshot?.nAtoms ?? 0;
    let provider = hostProviderRef.current;
    if (totalFrames <= 0) {
      provider = null;
    } else if (
      !provider ||
      provider.meta.nFrames !== totalFrames ||
      provider.meta.nAtoms !== nAtoms ||
      provider.source !== frames
    ) {
      provider = new HostFrameProvider({ nFrames: totalFrames, timestepPs: 0, nAtoms }, frames);
    }
    hostProviderRef.current = provider;
    if (state.fileProvider !== provider) state.setFileProvider(provider);
  }, [snapshot, nodeSnapshotsData, pipelineJson, totalFrames, frames, pipelineStore]);

  // Quick Style → Python. Debounced so dragging a slider sends one update, and
  // flushed on unmount so the last change is not lost.
  const onPipelineChangeRef = useRef(onPipelineChange);
  onPipelineChangeRef.current = onPipelineChange;
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncPendingRef = useRef(false);
  const flushPipelineSync = useCallback(() => {
    if (syncTimerRef.current !== null) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = null;
    if (!syncPendingRef.current) return;
    syncPendingRef.current = false;
    const json = quickStylePipelineJson(pipelineStore.getState());
    prevPipelineJsonRef.current = json;
    echoedPipelineJsonRef.current = json;
    onPipelineChangeRef.current?.(json);
  }, [pipelineStore]);
  const schedulePipelineSync = useCallback(() => {
    syncPendingRef.current = true;
    if (syncTimerRef.current !== null) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(flushPipelineSync, QUICK_STYLE_SYNC_DELAY_MS);
  }, [flushPipelineSync]);
  useEffect(() => flushPipelineSync, [flushPipelineSync]);
  const [quickStyleCollapsed, setQuickStyleCollapsed] = useState(false);

  const effectiveSnapshot = storeSnapshot ?? snapshot;

  // Renderer ⇄ viewportState sync, shared with MeganeViewer / PipelineViewer.
  // Subscribes without re-rendering this component, so a Quick Style edit (or
  // any other execute) no longer re-renders the Timeline and overlays.
  //
  // Primary node: the Viewport draws `effectiveSnapshot`, the particles of
  // the node the store's `snapshot` belongs to — the lowest-id entry of
  // `nodeSnapshots`, not necessarily the node behind the first particle
  // stream. Name that node explicitly, or with two structures whose viewport
  // edges come in the other order the built-in meshes would get the other
  // node's overrides and the Viewport's own structure would be drawn a second
  // time as a layer.
  const [trajectoryProvider, setTrajectoryProvider] = useState<FrameProvider | null>(null);
  const { attachRenderer } = useViewportStateSync(rendererRef, pipelineStore, {
    snapshot: effectiveSnapshot,
    getPrimaryNodeId: () => primaryNodeId(pipelineStore.getState()),
    getInitialCameraState: () => initialCameraStateRef.current,
    onBondCount: setBondCount,
    onTrajectoryProvider: setTrajectoryProvider,
  });

  // The frame to draw: the one Python delivered, read back through the
  // viewport's trajectory stream so every node on the way has mapped it. A
  // pipeline that routes no trajectory to its viewport draws the frame as
  // delivered.
  const displayFrame = useMemo(() => {
    const host = hostProviderRef.current;
    if (!frame || !host || !trajectoryProvider) return frame;
    host.setFrame(frame);
    return trajectoryProvider.getFrame(frame.frameId) ?? frame;
  }, [frame, trajectoryProvider]);

  // Per-frame bond recalculation for distance mode, on the structure and the
  // frame as drawn.
  const distanceBond = useStore(pipelineStore, (s) => distanceBondParams(s.nodes));
  useFrameDistanceBonds({
    rendererRef,
    snapshot: effectiveSnapshot,
    frame: displayFrame,
    bondParams: distanceBond,
    provider: trajectoryProvider ?? frames,
    onBondCount: setBondCount,
  });

  useRendererThemeBackground(rendererRef);

  const handleRendererReady = useCallback(
    (renderer: MoleculeRenderer) => {
      applyThemeBackground(renderer);
      attachRenderer(renderer);
      // Apply initial selectedAtoms that may have arrived before the renderer was ready
      setExternalSelection(selectedAtomsRef.current ?? []);
      // Register camera change callback for host-side persistence
      renderer.setCameraChangeCallback(() => {
        const state = renderer.getCameraState();
        if (state) onCameraStateChangeRef.current?.(state);
      });
    },
    [setExternalSelection, attachRenderer],
  );

  // Axis alignment moves the camera like a drag does; the renderer's
  // camera-change callback then syncs `camera_state` back to Python.
  const getXRTarget = useCallback(() => rendererRef.current, []);

  const handleAlignView = useCallback((axis: ViewAxis) => {
    rendererRef.current?.alignCameraToAxis(axis);
  }, []);
  const hasCell = latticeVectors(effectiveSnapshot?.box) !== null;

  return (
    <div
      // Focusable (by click, not Tab) so a click on the viewer takes keyboard
      // focus away from the notebook cell: the Timeline's ←/→ shortcut only
      // answers while focus is inside the viewer it is drawn over.
      tabIndex={-1}
      data-testid="megane-viewer"
      data-megane-context="widget-pipeline"
      data-atom-count={effectiveSnapshot?.nAtoms ?? 0}
      data-bond-count={bondCount}
      data-total-frames={totalFrames}
      data-current-frame={currentFrame}
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        overflow: "hidden",
        outline: "none",
      }}
    >
      <Viewport
        snapshot={effectiveSnapshot}
        frame={displayFrame}
        onRendererReady={handleRendererReady}
        onHover={setHoverInfo}
        onAtomRightClick={handleAtomRightClick}
        onFrameUpdated={handleFrameUpdated}
      />

      {totalFrames > 1 && (
        <Timeline {...playback} currentFrame={currentFrame} totalFrames={totalFrames} />
      )}
      <div
        data-testid="view-controls"
        style={{ position: "absolute", top: OVERLAY_INSET, left: OVERLAY_INSET, zIndex: 10 }}
      >
        <ViewAxisControls hasCell={hasCell} onAlign={handleAlignView} />
        <XRControls
          getTarget={getXRTarget}
          style={{ marginTop: 4 }}
          playback={{
            currentFrame,
            totalFrames,
            playing: playback.playing,
            onSeek: playback.onSeek,
            onPlayPause: playback.onPlayPause,
          }}
          onToggleMeasureAtom={handleAtomRightClick}
          onClearMeasurement={handleClearSelection}
        />
      </div>
      {quickStyle && (
        <CollapsiblePanel
          title="Style"
          collapsed={quickStyleCollapsed}
          onToggleCollapse={() => setQuickStyleCollapsed((c) => !c)}
          width={260}
          bottom="auto"
        >
          <div style={{ padding: "10px 14px", overflowY: "auto", maxHeight: 300 }}>
            <QuickStylePanel
              store={pipelineStore}
              framed={false}
              onApplied={schedulePipelineSync}
              disabledReason={
                pipelineJson
                  ? null
                  : "Quick style edits the viewer's pipeline. Load data with viewer.set_pipeline(...) to use it."
              }
            />
          </div>
        </CollapsiblePanel>
      )}
      <Tooltip info={hoverInfo} />
      <MeasurementPanel
        selection={selection}
        measurement={measurement}
        elements={effectiveSnapshot?.elements ?? null}
        onClear={handleClearSelection}
      />
    </div>
  );
}
