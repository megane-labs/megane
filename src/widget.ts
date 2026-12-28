/**
 * anywidget entry point.
 * Bridges the Python widget model to the WidgetViewer React component.
 *
 * Handles deferred initialization: Jupyter widget output areas may have
 * zero dimensions when the render function is first called.  We use a
 * ResizeObserver to wait until the container is laid out before mounting React.
 */

import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WidgetViewer } from "./components/WidgetViewer";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { perfMark, perfMeasure } from "./perf";
import { installThemeSync } from "./stores/useThemeStore";
import {
  decodeSnapshot,
  decodeFrame,
  decodeHeader,
  decodeTrajectory,
  MSG_SNAPSHOT,
  MSG_FRAME,
  MSG_TRAJECTORY,
  type EmbeddedTrajectory,
} from "./protocol/protocol";
import { KernelFrameProvider, type MessageBuffer } from "./stream/KernelFrameProvider";
import type { Snapshot, Frame, Measurement } from "./types";
import type { MeganeCameraState } from "./renderer/MoleculeRenderer";

interface AnyWidgetModel {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  save_changes(): void;
  send(content: unknown): void;
  on(event: string, callback: Listener): void;
  off(event: string, callback: Listener): void;
}

type Listener = (...args: unknown[]) => void;

function render({ model, el }: { model: AnyWidgetModel; el: HTMLElement }) {
  perfMark("megane:widget:start");
  // Container setup
  const container = document.createElement("div");
  container.style.width = "100%";
  container.style.height = "500px";
  container.style.position = "relative";
  container.style.background = "var(--megane-bg, #ffffff)";
  container.style.borderRadius = "8px";
  container.style.overflow = "hidden";
  el.appendChild(container);

  // Colour tokens + data-theme on the document root, following the notebook
  // host's theme (JupyterLab / VSCode) or the OS preference.
  const uninstallThemeSync = installThemeSync();

  let root: Root | null = null;
  let currentSnapshot: Snapshot | null = null;
  let disposed = false;

  // The trajectory: embedded in the widget state, or read by the kernel, which
  // sends the frames this view asks for (`kernelFrames`). `_frame_data` holds
  // the frame Python code moved to, or the one the playhead came to rest at.
  let trajectoryEpoch: unknown;
  let embeddedTrajectory: EmbeddedTrajectory | null = null;
  let kernelFrames: KernelFrameProvider | null = null;
  // The frame on screen; null shows the structure itself.
  let currentFrame: Frame | null = null;
  // The frames the playhead came to before they were here, the latest last.
  const awaited = new Set<number>();
  // Whether this view moved the playhead without `_frame_data` following it.
  let movedAhead = false;
  // Whether the playhead has not moved since the start, when its frame was not
  // here: a notebook saved during playback does not hold it, and there may be no
  // kernel to send it.
  let startsWithoutFrame = false;

  // Without a kernel (a saved notebook reopened, or a static HTML export) the
  // model has no comm to sync over and save_changes() throws. Local state is
  // already updated by then, so playback of an embedded trajectory goes on.
  function saveChanges() {
    try {
      model.save_changes();
    } catch {
      // No kernel to tell.
    }
  }

  function parseSnapshot(): Snapshot | null {
    const data = model.get("_snapshot_data") as DataView | null;
    if (!data || data.byteLength === 0) return null;
    const buffer = new ArrayBuffer(data.byteLength);
    new Uint8Array(buffer).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const { msgType } = decodeHeader(buffer);
    if (msgType === MSG_SNAPSHOT) {
      return decodeSnapshot(buffer);
    }
    return null;
  }

  function parseFrame(): Frame | null {
    const data = model.get("_frame_data") as DataView | null;
    if (!data || data.byteLength === 0) return null;
    const buffer = new ArrayBuffer(data.byteLength);
    new Uint8Array(buffer).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const { msgType } = decodeHeader(buffer);
    if (msgType === MSG_FRAME) {
      return decodeFrame(buffer);
    }
    return null;
  }

  function parseTrajectory(): EmbeddedTrajectory | null {
    const data = model.get("_trajectory_data") as DataView | null;
    if (!data || data.byteLength === 0) return null;
    // The whole trajectory is decoded in place, frame by frame, rather than
    // copied: it can be most of the notebook's payload.
    const buffer = data.buffer as ArrayBuffer;
    const { msgType } = decodeHeader(buffer.slice(data.byteOffset, data.byteOffset + 8));
    return msgType === MSG_TRAJECTORY ? decodeTrajectory(buffer, data.byteOffset) : null;
  }

  function playhead(): number {
    return (model.get("frame_index") as number) || 0;
  }

  function openKernelFrames(): KernelFrameProvider | null {
    const nFrames = (model.get("total_frames") as number) || 0;
    if (embeddedTrajectory || nFrames <= 1) return null;
    const structures = [
      model.get("_snapshot_data"),
      ...Object.values(model.get("_node_snapshots_data") ?? {}),
    ] as (DataView | undefined)[];
    // A snapshot message starts with its header (8 bytes) and its atom count.
    const nAtoms = Math.max(...structures.map((s) => (s?.byteLength ? s.getUint32(8, true) : 0)));
    const frames = new KernelFrameProvider(
      (request) => model.send(request),
      trajectoryEpoch as number,
      { nFrames, timestepPs: 0, nAtoms },
    );
    frames.playheadAt(playhead());
    frames.onFrameReady(showIfAwaited);
    return frames;
  }

  /** Take over the trajectory the model holds now. */
  function startOver() {
    trajectoryEpoch = model.get("_trajectory_epoch");
    embeddedTrajectory = parseTrajectory();
    kernelFrames = openKernelFrames();
    currentFrame = embeddedTrajectory ? null : parseFrame();
    awaited.clear();
    movedAhead = model.get("_front_end_frame") === playhead();
    // Until it is moved, a viewer shows the structure itself, which may differ
    // from the trajectory's frame 0.
    if (embeddedTrajectory || movedAhead || (currentFrame?.frameId ?? 0) !== playhead()) {
      followPlayhead();
    }
    startsWithoutFrame = awaited.size > 0;
  }

  /** Show the frame at the playhead. The last one shown stays while it is not here. */
  function followPlayhead() {
    const index = playhead();
    if (embeddedTrajectory) {
      currentFrame = embeddedTrajectory.getFrame(index);
      return;
    }
    const frame = kernelFrames?.held(index) ?? parseFrame();
    if (frame?.frameId === index) {
      currentFrame = frame;
      awaited.clear();
    } else {
      awaited.delete(index);
      awaited.add(index);
    }
    // Python sends a frame it moved to by itself, in `_frame_data`.
    if (awaited.has(index) && model.get("_front_end_frame") === index) {
      kernelFrames?.getFrame(index);
    } else {
      kernelFrames?.playheadAt(index);
    }
  }

  /** Show a frame that has come, unless it was read ahead or a later one has been shown. */
  function showIfAwaited(frame: Frame) {
    if (!awaited.has(frame.frameId)) return;
    for (const index of awaited) {
      awaited.delete(index);
      if (index === frame.frameId) break;
    }
    currentFrame = frame;
    renderApp();
  }

  function handleSeek(frame: number) {
    const totalFrames = (model.get("total_frames") as number) || 0;
    // -1 is the "next frame" signal from playback.
    const index = frame === -1 ? (playhead() + 1) % totalFrames : frame;
    if (index === playhead()) return;
    if (kernelFrames) {
      // Set first: whoever hears of the new frame_index looks at it.
      movedAhead = kernelFrames.getFrame(index) !== null || kernelFrames.pending(index);
      model.set("_front_end_frame", movedAhead ? index : -1);
    }
    model.set("frame_index", index);
    saveChanges();
  }

  /** Have Python put the frame on screen into `_frame_data`, for a notebook saved from now on. */
  function handleRest() {
    if (!movedAhead) return;
    movedAhead = false;
    model.set("_front_end_frame", -1);
    saveChanges();
  }

  function handleMeasurementChange(measurement: Measurement | null) {
    const json = measurement ? JSON.stringify(measurement) : "";
    model.set("_measurement_json", json);
    saveChanges();
  }

  function handlePipelineChange(json: string) {
    model.set("_pipeline_json", json);
    saveChanges();
  }

  // The last camera state this widget wrote (or was given), as JSON: a
  // `change:camera_state` carrying it is our own write echoing back, not a
  // request from Python to move the camera.
  let syncedCameraJson = JSON.stringify(model.get("camera_state") ?? null);
  // A camera state Python set after mount, for WidgetViewer to apply.
  let pythonCameraState: MeganeCameraState | null = null;

  function handleCameraStateChange(state: MeganeCameraState) {
    syncedCameraJson = JSON.stringify(state);
    model.set("camera_state", state);
    saveChanges();
  }

  function getInitialCameraState(): MeganeCameraState | null {
    const saved = model.get("camera_state") as Record<string, unknown> | null;
    if (
      saved &&
      typeof saved.mode === "string" &&
      Array.isArray(saved.position) &&
      Array.isArray(saved.target) &&
      typeof saved.zoom === "number"
    ) {
      return saved as unknown as MeganeCameraState;
    }
    return null;
  }

  function renderApp() {
    if (!root || disposed) return;
    // The timeline names the frame that is drawn.
    const frameIndex = startsWithoutFrame ? (currentFrame?.frameId ?? 0) : playhead();
    const totalFrames = (model.get("total_frames") as number) || 0;
    const selectedAtoms = (model.get("selected_atoms") as number[]) || [];
    const pipelineJson = (model.get("_pipeline_json") as string) || "";
    const nodeSnapshotsData = (model.get("_node_snapshots_data") as Record<string, DataView>) || {};

    root.render(
      createElement(
        ErrorBoundary,
        { context: "widget" },
        createElement(WidgetViewer, {
          snapshot: currentSnapshot,
          frame: currentFrame,
          currentFrame: frameIndex,
          totalFrames: totalFrames,
          onSeek: handleSeek,
          frames: kernelFrames,
          onRest: handleRest,
          selectedAtoms: selectedAtoms,
          onMeasurementChange: handleMeasurementChange,
          pipelineJson: pipelineJson,
          nodeSnapshotsData: nodeSnapshotsData,
          onPipelineChange: handlePipelineChange,
          initialCameraState: getInitialCameraState(),
          onCameraStateChange: handleCameraStateChange,
          cameraState: pythonCameraState,
          quickStyle: model.get("quick_style") === true,
        }),
      ),
    );
  }

  function initApp(): boolean {
    if (root || disposed) return !!root;
    if (container.clientWidth === 0 || container.clientHeight === 0) return false;

    root = createRoot(container);
    currentSnapshot = parseSnapshot();
    startOver();
    renderApp();
    perfMark("megane:widget:end");
    perfMeasure("megane:widget-mount", "megane:widget:start", "megane:widget:end");
    return true;
  }

  // Defer initialization until the container has real dimensions.
  const ro = new ResizeObserver(() => {
    if (!root && !disposed) initApp();
  });
  ro.observe(container);
  initApp();

  // React to model changes
  const listeners: [event: string, callback: Listener][] = [];
  function onModel(event: string, callback: Listener) {
    listeners.push([event, callback]);
    model.on(event, callback);
  }

  onModel("change:_snapshot_data", () => {
    currentSnapshot = parseSnapshot();
    if (root) renderApp();
    else initApp();
  });

  // What changes together with the trajectory comes in one update, whose values
  // are all there when the first of them is announced. This listener takes them
  // in, whether it is called before or after the others.
  const isNewTrajectory = () => model.get("_trajectory_epoch") !== trajectoryEpoch;

  onModel("change:_trajectory_epoch", () => {
    startOver();
    renderApp();
  });

  onModel("change:_frame_data", () => {
    if (embeddedTrajectory || isNewTrajectory()) return;
    const frame = parseFrame();
    if (frame) showIfAwaited(frame);
  });

  onModel("change:frame_index", () => {
    startsWithoutFrame = false;
    if (!isNewTrajectory()) followPlayhead();
    renderApp();
  });

  onModel("msg:custom", (content, buffers) => {
    kernelFrames?.receive(content, (buffers ?? []) as MessageBuffer[]);
  });

  onModel("change:total_frames", () => {
    renderApp();
  });

  onModel("change:selected_atoms", () => {
    renderApp();
  });

  onModel("change:_node_snapshots_data", () => {
    renderApp();
  });

  onModel("change:_pipeline_json", () => {
    renderApp();
  });

  onModel("change:quick_style", () => {
    renderApp();
  });

  onModel("change:camera_state", () => {
    const state = getInitialCameraState();
    if (!state) return;
    const json = JSON.stringify(state);
    if (json === syncedCameraJson) return;
    syncedCameraJson = json;
    pythonCameraState = state;
    renderApp();
  });

  // Cleanup
  return () => {
    handleRest();
    disposed = true;
    ro.disconnect();
    uninstallThemeSync();
    root?.unmount();
    root = null;
    // The model outlives its views, and with it what listens to it: this view,
    // and every frame it holds.
    for (const [event, callback] of listeners) model.off(event, callback);
  };
}

export default { render };
