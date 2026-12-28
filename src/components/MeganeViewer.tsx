/**
 * Main megane viewer React component.
 *
 * Combines Viewport, PipelineEditor, Timeline, Tooltip, and MeasurementPanel.
 * The pipeline store drives all rendering state — snapshot, frames, viewport
 * appearance — so the viewer is fully governed by the pipeline graph that the
 * user sees. Hosts (webapp / VSCode webview / JupyterLab DocWidget) supply
 * only the file-ingestion callbacks; viewer state is derived internally.
 *
 * Every tool except the Viewport can be switched off at construction time via
 * the `ui` prop — see {@link MeganeViewerUiOptions}.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Viewport } from "./Viewport";
import { PipelineEditor } from "./PipelineEditor";
import { Timeline } from "./Timeline";
import { Tooltip } from "./Tooltip";
import { OverlayRootContext } from "./TopLayerDialog";
import { MeasurementPanel } from "./MeasurementPanel";
import { MeasurementListPanel } from "./MeasurementListPanel";
import { PerfHud, type PerfHudStats } from "./PerfHud";
import { ViewAxisControls } from "./ViewAxisControls";
import { XRControls } from "./XRControls";
import { overlayButtonStyle } from "./toolbarStyles";
import { OVERLAY_INSET, PERF_HUD_LEFT_DEFAULT, MEASUREMENT_BOTTOM_DEFAULT } from "./overlayLayout";
import { MoleculeRenderer, isMeganeTestMode } from "../renderer/MoleculeRenderer";
import { latticeVectors, type ViewAxis } from "../renderer/cameraOrientation";
import { parserHeapBytes, type StructureParseResult } from "../parsers/structure";
import {
  useFrameDistanceBonds,
  hasDistanceBondNode,
  distanceBondParams,
} from "../hooks/useFrameDistanceBonds";
import {
  useMeganeStores,
  useScopedPipelineStore,
  useScopedPlaybackStore,
  useScopedPipelineUIStore,
  useScopedInspectorStore,
  usePipelineStoreApi,
  usePlaybackStoreApi,
  useViewStateStoreApi,
} from "../stores/MeganeProvider";
import { getElementSymbol } from "../constants";
import { parseResname, computeMoleculeIds } from "../pipeline/selection";
import { applyVectorsForFrame } from "../pipeline/apply";
import { useAtomSelection } from "../hooks/useAtomSelection";
import { useNodeLoadHandlers } from "../hooks/useNodeLoadHandlers";
import { useViewportStateSync } from "../hooks/useViewportStateSync";
import type {
  HoverInfo,
  BondSource,
  LabelSource,
  VectorSource,
  SelectionState,
  Measurement,
} from "../types";
import { applyThemeBackground, useRendererThemeBackground } from "../stores/useThemeStore";
import { ensureThemeTokens } from "../styles/themeTokens";

/**
 * Visibility switches for every piece of viewer UI that is *not* the 3D
 * Viewport. Supplied to {@link MeganeViewer} through its `ui` prop as a
 * partial object; omitted keys fall back to {@link DEFAULT_MEGANE_VIEWER_UI}
 * (everything visible), so embedders only list what they want to hide.
 *
 * Hiding a tool removes it from the DOM entirely — the pipeline still
 * executes and the renderer still receives every update, so a viewer with
 * `pipelineEditor: false` renders exactly the same scene, just without the
 * editing chrome.
 */
export interface MeganeViewerUiOptions {
  /** Pipeline editor panel on the right, with its toolbar and node graph. */
  pipelineEditor: boolean;
  /**
   * AI assistant docked in the pipeline editor's Editor tab: the prompt bar,
   * its conversation drawer, and the provider / API key settings. Hiding it
   * leaves the rest of the editor as is and no AI request can be made. It
   * lives inside the editor, so it has no effect while `pipelineEditor` is
   * `false`. Switching it off while a request is running cancels the request
   * and drops the conversation, as collapsing the panel does.
   */
  aiAssistant: boolean;
  /** "Reset View" button in the top-left corner. */
  resetView: boolean;
  /**
   * Axis-alignment buttons (±a/±b/±c while a cell is loaded, ±x/±y/±z always)
   * under the Reset View button.
   */
  viewAxes: boolean;
  /** Perf HUD readout — atom count, bond count, draw calls, FPS. */
  perfHud: boolean;
  /** Playback timeline (scrubber, play/pause, fps) along the bottom. */
  timeline: boolean;
  /** Hover tooltip that follows the cursor over atoms and bonds. */
  tooltip: boolean;
  /** Measurement readout panel plus the saved-measurement list. */
  measurement: boolean;
}

/**
 * Every tool visible — the layout all bundled hosts ship today.
 *
 * Frozen because it is public API and is read on every render as the fallback
 * for each unset `ui` key: a consumer mutating it (easy to do by accident given
 * the `{ ...DEFAULT_MEGANE_VIEWER_UI, pipelineEditor: false }` idiom) would
 * otherwise change the default for every viewer in the process, including ones
 * that pass no `ui` prop at all.
 */
export const DEFAULT_MEGANE_VIEWER_UI: Readonly<MeganeViewerUiOptions> = Object.freeze({
  pipelineEditor: true,
  aiAssistant: true,
  resetView: true,
  viewAxes: true,
  perfHud: true,
  timeline: true,
  tooltip: true,
  measurement: true,
});

/** Bottom offset of the Pipeline panel (clear of the Timeline). */
const PANEL_BOTTOM = 60;

interface MeganeViewerProps {
  playing?: boolean;
  fps?: number;
  onSeek?: (frame: number) => void;
  onPlayPause?: () => void;
  onFpsChange?: (fps: number) => void;
  onUploadStructure: (file: File, preParsed?: StructureParseResult) => void;
  onUploadTrajectory?: (file: File) => void;
  /**
   * @deprecated Never called. Bonds are configured by the pipeline's Add Bond
   * node; still accepted so existing embedders keep compiling.
   */
  onBondSourceChange?: (source: BondSource) => void;
  /** @deprecated Never called. Labels are configured by the pipeline's Labels node. */
  onLabelSourceChange?: (source: LabelSource) => void;
  /** @deprecated Never called. Labels are configured by the pipeline's Labels node. */
  onLoadLabelFile?: (file: File) => void;
  /** @deprecated Never called. Vectors are loaded by the pipeline's Load Vector node. */
  onVectorSourceChange?: (source: VectorSource) => void;
  /** @deprecated Never called. Vectors are loaded by the pipeline's Load Vector node. */
  onLoadVectorFile?: (file: File) => void;
  /** @deprecated Never called. Vectors are loaded by the pipeline's Load Vector node. */
  onLoadDemoVectors?: () => void;
  /**
   * Fired whenever the active trajectory frame changes (user scrub, playback
   * tick, or programmatic seek). Mirrors the Jupyter widget's `frame_change`
   * event so a host React app can stay in sync — useful for Plotly traces
   * keyed on the same frame index.
   */
  onFrameChange?: (frame: number) => void;
  /**
   * Fired whenever the atom selection changes (right-click to toggle, clear).
   * Mirrors the Jupyter widget's `selection_change` event — useful for keeping
   * a host Plotly figure or table highlighted in sync with the 3D selection.
   * Data: `{ atoms: number[] }` — 0-based atom indices (max 4).
   */
  onSelectionChange?: (selection: SelectionState) => void;
  /**
   * Fired whenever the active measurement changes (distance, angle, dihedral)
   * or is cleared. Mirrors the Jupyter widget's `measurement` event.
   * Data: `{ atoms, type, value, label }` or `null` when selection is cleared.
   */
  onMeasurementChange?: (measurement: Measurement | null) => void;
  /**
   * Toggles for the non-Viewport tools. Omitted keys stay visible — see
   * {@link MeganeViewerUiOptions}. The Viewport itself is always rendered.
   *
   * @example
   * // 3D view only, no editing chrome
   * <MeganeViewer ui={{ pipelineEditor: false, resetView: false, perfHud: false }} … />
   */
  ui?: Partial<MeganeViewerUiOptions>;
  /**
   * Whether the pipeline editor panel starts collapsed (`true`) or open
   * (`false`). Read once on mount: later changes are ignored, because from
   * then on the panel's own toggle owns the state. Omitted, the panel starts
   * collapsed on viewports narrower than 768 px and open otherwise. Has no
   * effect while `ui.pipelineEditor` is `false`.
   *
   * @example
   * // Start with the 3D view unobstructed; the user can still open the editor.
   * <MeganeViewer initialPipelineCollapsed … />
   */
  initialPipelineCollapsed?: boolean;
  /**
   * Called with the new state each time the user collapses (`true`) or opens
   * (`false`) the pipeline editor panel. Not called for the initial state.
   * Pair it with `initialPipelineCollapsed` to restore the panel across
   * sessions from the host's own storage.
   */
  onPipelineCollapsedChange?: (collapsed: boolean) => void;
  width?: string | number;
  height?: string | number;
  /** Host context tag for E2E tests: "webapp" | "jupyterlab-doc" | "vscode". Defaults to "webapp". */
  testContext?: string;
  /**
   * Override the initial camera state to restore on first snapshot load.
   * When provided, takes precedence over localStorage. Used by hosts (VSCode,
   * JupyterLab) that manage their own persistent storage.
   */
  initialCameraState?: import("../renderer/MoleculeRenderer").MeganeCameraState | null;
  /**
   * Called whenever the camera state changes (after user interaction ends).
   * Allows hosts to persist camera state in their own storage backends.
   * When omitted, the built-in localStorage store is used.
   */
  onCameraStateChange?: (state: import("../renderer/MoleculeRenderer").MeganeCameraState) => void;
}

export function MeganeViewer({
  playing = false,
  fps = 30,
  onSeek,
  onPlayPause,
  onFpsChange,
  onUploadStructure,
  onUploadTrajectory,
  onFrameChange,
  onSelectionChange,
  onMeasurementChange,
  ui,
  initialPipelineCollapsed,
  onPipelineCollapsedChange,
  width = "100%",
  height = "100%",
  testContext = "webapp",
  initialCameraState,
  onCameraStateChange,
}: MeganeViewerProps) {
  const stores = useMeganeStores();
  const pipelineApi = usePipelineStoreApi();
  const viewStateApi = useViewStateStoreApi();

  const rendererRef = useRef<MoleculeRenderer | null>(null);
  const [hoverInfo, setHoverInfo] = useState<HoverInfo>(null);
  const [bondCount, setBondCount] = useState<number>(0);
  const isNarrow = typeof window !== "undefined" && window.innerWidth < 768;
  // The ref is seeded with the same value as the state, not left to the sync
  // effect below: the Viewport's mount effect runs before this component's
  // effects and reads it through `rightInset()` to size the first frame.
  const initialCollapsed = initialPipelineCollapsed ?? isNarrow;
  const [pipelineCollapsed, setPipelineCollapsed] = useState(initialCollapsed);
  const pipelineCollapsedRef = useRef(initialCollapsed);
  const pipelineWidthRef = useRef(480);

  // Resolve the `ui` prop down to plain booleans so a fresh object literal
  // from the caller never destabilises hook deps.
  //
  // Resolved key by key with `??` rather than `{ ...DEFAULT, ...ui }`: the
  // prop is `Partial<…>` and the project does not enable
  // `exactOptionalPropertyTypes`, so `ui={{ timeline: maybeUndefined }}`
  // typechecks. A spread would copy that `undefined` over the `true` default
  // and hide a tool the documented contract keeps visible.
  const showPipelineEditor = ui?.pipelineEditor ?? DEFAULT_MEGANE_VIEWER_UI.pipelineEditor;
  const showAiAssistant = ui?.aiAssistant ?? DEFAULT_MEGANE_VIEWER_UI.aiAssistant;
  const showResetView = ui?.resetView ?? DEFAULT_MEGANE_VIEWER_UI.resetView;
  const showViewAxes = ui?.viewAxes ?? DEFAULT_MEGANE_VIEWER_UI.viewAxes;
  const showPerfHud = ui?.perfHud ?? DEFAULT_MEGANE_VIEWER_UI.perfHud;
  const showTimeline = ui?.timeline ?? DEFAULT_MEGANE_VIEWER_UI.timeline;
  const showTooltip = ui?.tooltip ?? DEFAULT_MEGANE_VIEWER_UI.tooltip;
  const showMeasurement = ui?.measurement ?? DEFAULT_MEGANE_VIEWER_UI.measurement;

  // Right-edge inset the orthographic frustum leaves free for the Pipeline
  // panel: zero when it is collapsed or switched off entirely.
  //
  // Depends on the `show*` flag for real rather than reading it through a
  // ref: with a ref the callback never changes identity, which makes every dep
  // array listing it decorative and leaves correctness resting on hand-added
  // deps that exhaustive-deps cannot defend. Consumers only re-run on a
  // visibility change, and Viewport's mount effect ignores prop identity.
  const rightInset = useCallback(
    () => (showPipelineEditor && !pipelineCollapsedRef.current ? pipelineWidthRef.current + 12 : 0),
    [showPipelineEditor],
  );

  // Shared atom selection & measurement
  const { selection, measurement, handleAtomRightClick, handleClearSelection, handleFrameUpdated } =
    useAtomSelection(rendererRef, onMeasurementChange, onSelectionChange);

  const viewerRootRef = useRef<HTMLDivElement | null>(null);
  // The same element as state, for the dialogs that portal into it (see
  // `TopLayerDialog`): a ref would not re-render them once it is attached.
  const [overlayRoot, setOverlayRoot] = useState<HTMLDivElement | null>(null);
  const setViewerRoot = useCallback((el: HTMLDivElement | null) => {
    viewerRootRef.current = el;
    setOverlayRoot(el);
  }, []);

  // Selecting an atom takes keyboard focus, which is what lets the Escape
  // handler below tell whether an Escape was aimed at this viewer: a page can
  // host several, and the host's own dialogs also answer to the key.
  const handleAtomRightClickFocused = useCallback(
    (atomIndex: number) => {
      viewerRootRef.current?.focus({ preventScroll: true });
      handleAtomRightClick(atomIndex);
    },
    [handleAtomRightClick],
  );

  // Selection Inspector ⇄ 3D view bridge.
  // The Inspector lives inside the pipeline panel, and `mode` is restored from
  // sessionStorage — so without the panel a previously-saved "inspector" mode
  // would leave the Viewport in pick mode with no UI to leave it.
  const inspectorMode = useScopedPipelineUIStore((s) => s.mode === "inspector");
  const inspectorActive = showPipelineEditor && inspectorMode;
  const previewIndices = useScopedInspectorStore((s) => s.previewIndices);
  const boxSelectActive = useScopedInspectorStore((s) => s.boxSelectActive);
  const publishBoxResult = useScopedInspectorStore((s) => s.publishBoxResult);
  const publishPickedAtom = useScopedInspectorStore((s) => s.publishPickedAtom);

  // Every change to a loader's edit list bumps this; the Viewport keeps the
  // camera in place for the snapshot that follows (see
  // `Viewport.preserveCameraKey`).
  const editRevision = useScopedPipelineStore((s) => s.editRevision);

  const handleInspectorPick = useCallback(
    (atomIndex: number) => {
      // The picked index is into the rendered snapshot, whose residue labels
      // ride on it (the legacy top-level snapshot is for hosts that set it).
      const state = pipelineApi.getState();
      const snap = state.viewportState.particles[0]?.source ?? state.snapshot;
      if (!snap) return;
      const atomLabels = snap.atomLabels;
      const chainCode = snap.atomChainIds?.[atomIndex] ?? 0;
      const molIds = snap.bonds.length > 0 ? computeMoleculeIds(snap.bonds, snap.nAtoms) : null;
      publishPickedAtom({
        index: atomIndex,
        element: getElementSymbol(snap.elements[atomIndex]),
        resname: atomLabels?.[atomIndex] ? parseResname(atomLabels[atomIndex]) : null,
        chain: chainCode === 0 ? null : String.fromCharCode(chainCode),
        moleculeId: molIds ? molIds[atomIndex] : null,
      });
    },
    [publishPickedAtom, pipelineApi],
  );

  useEffect(() => {
    pipelineCollapsedRef.current = pipelineCollapsed;
  }, [pipelineCollapsed]);

  // Subscribe to pipeline store: viewportState drives the renderer, and the
  // primary particle's source carries the canonical snapshot (set by
  // setNodeSnapshot in usePipelineStore.openFile).
  //
  // We deliberately do NOT subscribe to `viewportState` itself in the React
  // render path — every node-param change (e.g. AddBond bondSource flip)
  // produces a new viewportState reference, and a render-path subscription
  // would cascade into a re-render of every child (PipelineEditor, Timeline,
  // Sidebar, …). Instead, useViewportStateSync below subscribes through the
  // store's vanilla `subscribe`, which only fires the callback without
  // triggering a render. The `snapshot` selector still drives the React
  // tree because it changes identity only on file load (snapshots are
  // pinned to the LoadStructure's NodeSnapshotData).
  const snapshot = useScopedPipelineStore((s) => s.viewportState.particles[0]?.source ?? null);

  // Wire up node load handlers (structure, trajectory, vector) and track primary node
  const primaryNodeIdRef = useNodeLoadHandlers({
    snapshot,
    onUploadStructure,
    onUploadTrajectory,
  });

  // Renderer ⇄ pipeline viewportState sync (shared with WidgetViewer and
  // PipelineViewer): full apply on renderer attach and on every snapshot
  // identity change, diffs via a non-rendering store subscription, the
  // first-load camera restore, bond count and trajectory provider hand-off.
  // The primary node is the first load_structure (the node the lazy
  // streaming path above loads into).
  //
  // A snapshot change publishes that snapshot's own bond count; later
  // bond-stream changes (bondSource flips, file-mode bonds) publish the
  // pipeline total through `onBondCount`.
  useEffect(() => {
    setBondCount(snapshot?.nBonds ?? 0);
  }, [snapshot]);
  const setPlaybackProvider = useScopedPlaybackStore((s) => s.setProvider);
  const playbackApi = usePlaybackStoreApi();
  const { attachRenderer } = useViewportStateSync(rendererRef, pipelineApi, {
    snapshot,
    getPrimaryNodeId: () => primaryNodeIdRef.current,
    getCurrentFrame: () => playbackApi.getState().currentFrame,
    // Hosts supply initialCameraState for their own storage; otherwise fall
    // back to the localStorage-backed view-state store.
    getInitialCameraState: () =>
      initialCameraState !== undefined ? initialCameraState : viewStateApi.getState().camera,
    onBondCount: setBondCount,
    onTrajectoryProvider: setPlaybackProvider,
  });

  // Frame, currentFrame, and totalFrames come straight from the playback store.
  const frame = useScopedPlaybackStore((s) => s.currentFrameData);
  const currentFrame = useScopedPlaybackStore((s) => s.currentFrame);
  const totalFrames = useScopedPlaybackStore((s) => s.totalFrames);

  // Surface frame changes to host React apps (e.g. Plotly integration). We
  // skip the synthetic 0-on-mount value so consumers only receive transitions
  // they caused, matching the Jupyter widget's `frame_change` semantics.
  const lastFrameRef = useRef<number | null>(null);
  useEffect(() => {
    if (!onFrameChange) return;
    if (lastFrameRef.current === currentFrame) return;
    if (lastFrameRef.current !== null) {
      onFrameChange(currentFrame);
    }
    lastFrameRef.current = currentFrame;
  }, [currentFrame, onFrameChange]);

  const storePlaying = useScopedPlaybackStore((s) => s.playing);
  const storeFps = useScopedPlaybackStore((s) => s.fps);
  const storeSpeedMultiplier = useScopedPlaybackStore((s) => s.speedMultiplier);
  const storeLoopStart = useScopedPlaybackStore((s) => s.loopStart);
  const storeLoopEnd = useScopedPlaybackStore((s) => s.loopEnd);
  const storeSeek = useScopedPlaybackStore((s) => s.seekFrame);
  const storeTogglePlayPause = useScopedPlaybackStore((s) => s.togglePlayPause);
  const storeSetFps = useScopedPlaybackStore((s) => s.setFps);
  const storeSetSpeedMultiplier = useScopedPlaybackStore((s) => s.setSpeedMultiplier);
  const storeSetLoopRange = useScopedPlaybackStore((s) => s.setLoopRange);
  const storeStepForward = useScopedPlaybackStore((s) => s.stepForward);
  const storeStepBackward = useScopedPlaybackStore((s) => s.stepBackward);

  // Hosts may forward custom playback callbacks (the webapp wraps them to
  // pause on file uploads). When omitted (VSCode webview, JupyterLab
  // DocWidget), wire Timeline directly to the playback store so the user
  // always gets playback controls for multi-frame structures.
  const effectivePlaying = onPlayPause ? playing : storePlaying;
  const effectiveFps = onFpsChange ? fps : storeFps;
  const effectiveOnSeek = onSeek ?? storeSeek;
  const effectiveOnPlayPause = onPlayPause ?? storeTogglePlayPause;
  const effectiveOnFpsChange = onFpsChange ?? storeSetFps;

  // Per-frame bond recalculation for distance mode
  const hasDistanceBond = useScopedPipelineStore((s) => hasDistanceBondNode(s.nodes));
  const distanceBond = useScopedPipelineStore((s) => distanceBondParams(s.nodes));
  useFrameDistanceBonds({
    rendererRef,
    snapshot,
    frame,
    enabled: hasDistanceBond,
    bondParams: distanceBond,
    onBondCount: setBondCount,
  });

  // Per-frame vector update. While a frame is being decoded, the last one stays
  // on screen, arrows included.
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (!frame && playbackApi.getState().provider) return;
    const vs = pipelineApi.getState().viewportState;
    if (vs.vectors.length > 0) {
      applyVectorsForFrame(renderer, vs.vectors, currentFrame);
    }
  }, [frame, currentFrame, pipelineApi, playbackApi]);

  // The UI chrome paints with --megane-* tokens. Host entry points inject them
  // via installThemeSync(); an npm-library embedder may not, so make sure they
  // exist (light by default, dark under html[data-theme="dark"]).
  useLayoutEffect(() => {
    ensureThemeTokens();
  }, []);

  // Update Three.js background color when theme changes
  useRendererThemeBackground(rendererRef);

  const onCameraStateChangeRef = useRef(onCameraStateChange);
  onCameraStateChangeRef.current = onCameraStateChange;

  const handleRendererReady = useCallback(
    (renderer: MoleculeRenderer) => {
      applyThemeBackground(renderer);
      renderer.setViewInsets(0, rightInset());
      attachRenderer(renderer);

      // Register camera change callback for persistence
      renderer.setCameraChangeCallback(() => {
        const state = renderer.getCameraState();
        if (!state) return;
        if (onCameraStateChangeRef.current) {
          onCameraStateChangeRef.current(state);
        } else {
          viewStateApi.getState().updateCamera(state);
        }
      });
    },
    [rightInset, attachRenderer, viewStateApi],
  );

  // Escape clears the atom selection. Right-click selection stays wired
  // regardless of `ui.measurement` (hosts consume onSelectionChange /
  // onMeasurementChange without necessarily showing the panel), and
  // MeasurementPanel's Clear button is otherwise the only way to drop a
  // selection — so with `measurement: false` the highlights would be stuck.
  //
  // Guarded on a non-empty selection so Escape keeps its usual meaning
  // (closing a dialog, cancelling a rename) when nothing is selected.
  const selectionCountRef = useRef(0);
  selectionCountRef.current = selection.atoms.length;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (selectionCountRef.current === 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.isContentEditable) return;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      // Something outside this viewer holds keyboard focus — a host dialog, a
      // dropdown, or a sibling viewer. That Escape was aimed at it, not at us.
      // `body` means nothing is focused, which we still answer to so a
      // programmatic selection remains clearable.
      const active = document.activeElement;
      const root = viewerRootRef.current;
      if (active && active !== document.body && root && !root.contains(active)) return;
      handleClearSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleClearSelection]);

  // With `tooltip: false` the Viewport stops reporting hover, so `hoverInfo`
  // would stay frozen at whatever was last under the cursor and reappear the
  // moment the tooltip is switched back on — at coordinates the cursor left
  // long ago.
  useEffect(() => {
    if (!showTooltip) setHoverInfo(null);
  }, [showTooltip]);

  // Held in a ref so an inline callback from the host does not give the
  // toggle handler a new identity (and re-render the PipelineEditor) each
  // render.
  const onPipelineCollapsedChangeRef = useRef(onPipelineCollapsedChange);
  onPipelineCollapsedChangeRef.current = onPipelineCollapsedChange;

  // The change is reported from the toggle handler, not from an effect on
  // `pipelineCollapsed`, so the host hears exactly the user's toggles and
  // never the initial state. The ref is advanced here too, so two toggles in
  // one batch each see the state the previous one left.
  const handleTogglePipeline = useCallback(() => {
    const next = !pipelineCollapsedRef.current;
    pipelineCollapsedRef.current = next;
    setPipelineCollapsed(next);
    onPipelineCollapsedChangeRef.current?.(next);
  }, []);

  // Tour anchor — invisible rectangle the guide tour highlights when it
  // points to the Viewport. Sized to fill the visible 3D canvas region,
  // staying clear of the Pipeline panel on the right and the Timeline at
  // the bottom. Updated imperatively (no re-render) when the panel resizes.
  const tourAnchorRef = useRef<HTMLDivElement | null>(null);
  const updateTourAnchor = useCallback(() => {
    const el = tourAnchorRef.current;
    if (!el) return;
    const right = !showPipelineEditor
      ? 24
      : pipelineCollapsedRef.current
        ? 60
        : pipelineWidthRef.current + 24;
    el.style.right = `${right}px`;
  }, [showPipelineEditor]);

  const handlePipelineWidthChange = useCallback(
    (w: number) => {
      pipelineWidthRef.current = w;
      rendererRef.current?.setViewInsets(0, rightInset());
      updateTourAnchor();
    },
    [rightInset, updateTourAnchor],
  );

  useEffect(() => {
    rendererRef.current?.setViewInsets(0, rightInset());
    updateTourAnchor();
  }, [pipelineCollapsed, rightInset, updateTourAnchor]);

  const handleResetView = useCallback(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.resetCamera();
    viewStateApi.getState().clearViewState();
  }, [viewStateApi]);

  // Alignment is a camera move like a drag: the renderer fires its
  // camera-change callback, which persists the new pose the usual way.
  const handleAlignView = useCallback((axis: ViewAxis) => {
    rendererRef.current?.alignCameraToAxis(axis);
  }, []);

  // The a/b/c row only makes sense with a real cell; without one the crystal
  // axes would just duplicate x/y/z.
  const hasCell = latticeVectors(snapshot?.box) !== null;

  // Timeline renders nothing for a single-frame structure (its own
  // `totalFrames <= 1` guard), so the overlays below it must key on whether the
  // strip is actually on screen — not just on the `ui.timeline` switch, which
  // would leave them hovering above an empty band for every static structure.
  const timelineVisible = showTimeline && totalFrames > 1;

  // Measurement panels clear the Timeline strip; with no strip they drop to the
  // same corner inset every other overlay uses.
  const measurementBottom = timelineVisible ? MEASUREMENT_BOTTOM_DEFAULT : OVERLAY_INSET;

  const getRenderStats = useCallback((): PerfHudStats | null => {
    const stats = rendererRef.current?.getStats();
    if (!stats) return null;
    // Megane's data: what the renderer draws from, the trajectory frames
    // playback keeps, and the parsers' WASM heap.
    const frameBytes = playbackApi.getState().provider?.heldBytes?.() ?? 0;
    return {
      fps: stats.fps,
      drawCalls: stats.drawCalls,
      memoryBytes: stats.bufferBytes + frameBytes + parserHeapBytes(),
    };
  }, [playbackApi]);
  const getXRTarget = useCallback(() => rendererRef.current, []);
  // Freeze the live FPS digits under E2E so screenshot baselines stay
  // deterministic; the feature is fully live in production.
  const hudStable = isMeganeTestMode();

  return (
    <div
      ref={setViewerRoot}
      // Focusable (programmatically only) so the Escape handler above can scope
      // itself to the viewer the user last interacted with.
      tabIndex={-1}
      data-testid="megane-viewer"
      data-megane-context={testContext}
      data-megane-instance={stores.id}
      data-atom-count={snapshot?.nAtoms ?? 0}
      // Atom count of the currently displayed frame. Differs from
      // data-atom-count only for heterogeneous trajectories whose per-frame
      // atom count changes; falls back to the snapshot for uniform ones.
      data-frame-atoms={frame?.nAtoms ?? snapshot?.nAtoms ?? 0}
      data-bond-count={bondCount}
      data-total-frames={totalFrames}
      data-current-frame={currentFrame}
      style={{
        width,
        height,
        position: "relative",
        overflow: "hidden",
        outline: "none",
        // Its own stacking context: the overlays' z-indices (10–100) rank
        // only among themselves, so they never paint over a host page's
        // dropdown or header that sits above the viewer at a lower z-index.
        isolation: "isolate",
      }}
    >
      <OverlayRootContext.Provider value={overlayRoot}>
        <Viewport
          snapshot={snapshot}
          frame={frame}
          atomLabels={null}
          atomVectors={null}
          onRendererReady={handleRendererReady}
          // Skipping the callback entirely (rather than rendering no Tooltip)
          // avoids a viewer-wide re-render on every mousemove for a component
          // that is not in the tree.
          onHover={showTooltip ? setHoverInfo : undefined}
          onAtomRightClick={handleAtomRightClickFocused}
          onFrameUpdated={handleFrameUpdated}
          // Gated on the panel, not on `inspectorActive`, so the default
          // configuration behaves exactly as before: these carry Inspector
          // state that only the panel can produce or clear.
          previewIndices={showPipelineEditor ? previewIndices : null}
          boxSelectActive={showPipelineEditor && boxSelectActive}
          onBoxSelect={publishBoxResult}
          onInspectorPick={handleInspectorPick}
          inspectorActive={inspectorActive}
          preserveCameraKey={editRevision}
        />
        <div
          ref={tourAnchorRef}
          data-tour-anchor="viewport"
          aria-hidden="true"
          style={{
            position: "absolute",
            top: 24,
            left: 24,
            right: !showPipelineEditor
              ? 24
              : pipelineCollapsed
                ? 60
                : pipelineWidthRef.current + 24,
            bottom: timelineVisible ? 80 : 24,
            pointerEvents: "none",
            opacity: 0,
          }}
        />
        {(showResetView || showViewAxes) && (
          // Reset View and the axis buttons stack in the top-left corner; the
          // column keeps the button exactly where it always was (the perf HUD's
          // default `left` is tuned to clear it) and hangs the axis rows below.
          <div
            data-testid="view-controls"
            style={{
              position: "absolute",
              top: OVERLAY_INSET,
              left: OVERLAY_INSET,
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 4,
              zIndex: 10,
            }}
          >
            {showResetView && (
              <button
                data-testid="reset-view-btn"
                title="Reset view (fit to structure, standard orientation)"
                onClick={handleResetView}
                style={overlayButtonStyle}
              >
                Reset View
              </button>
            )}
            {showViewAxes && <ViewAxisControls hasCell={hasCell} onAlign={handleAlignView} />}
            <XRControls
              getTarget={getXRTarget}
              playback={{
                currentFrame,
                totalFrames,
                playing: effectivePlaying,
                onSeek: effectiveOnSeek,
                onPlayPause: effectiveOnPlayPause,
              }}
              onToggleMeasureAtom={handleAtomRightClick}
              onClearMeasurement={handleClearSelection}
            />
          </div>
        )}
        {showPerfHud && (
          <PerfHud
            atomCount={snapshot?.nAtoms ?? 0}
            bondCount={bondCount}
            getStats={getRenderStats}
            stable={hudStable}
            // Slide into the Reset View slot when that button is hidden so the
            // HUD never floats with a gap on its left.
            left={showResetView ? PERF_HUD_LEFT_DEFAULT : OVERLAY_INSET}
          />
        )}
        {showPipelineEditor && (
          <PipelineEditor
            showAssistant={showAiAssistant}
            collapsed={pipelineCollapsed}
            onToggleCollapse={handleTogglePipeline}
            onWidthChange={handlePipelineWidthChange}
            bottom={PANEL_BOTTOM}
            rendererRef={rendererRef}
            totalFrames={totalFrames}
            onSeek={effectiveOnSeek}
          />
        )}
        {timelineVisible && (
          <Timeline
            currentFrame={currentFrame}
            totalFrames={totalFrames}
            playing={effectivePlaying}
            fps={effectiveFps}
            speedMultiplier={storeSpeedMultiplier}
            loopStart={storeLoopStart}
            loopEnd={storeLoopEnd}
            onSeek={effectiveOnSeek}
            onPlayPause={effectiveOnPlayPause}
            onFpsChange={effectiveOnFpsChange}
            onSpeedChange={storeSetSpeedMultiplier}
            onLoopRangeChange={storeSetLoopRange}
            onStepBackward={storeStepBackward}
            onStepForward={storeStepForward}
          />
        )}
        {showTooltip && <Tooltip info={hoverInfo} />}
        {showMeasurement && (
          <>
            <MeasurementPanel
              selection={selection}
              measurement={measurement}
              elements={snapshot?.elements ?? null}
              onClear={handleClearSelection}
              bottom={measurementBottom}
            />
            <MeasurementListPanel
              elements={snapshot?.elements ?? null}
              bottom={measurementBottom}
            />
          </>
        )}
      </OverlayRootContext.Provider>
    </div>
  );
}
