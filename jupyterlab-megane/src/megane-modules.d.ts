/**
 * Ambient declarations for the `@megane/*` aliases. The actual modules live
 * under `../src/*` (the shared megane frontend) and are resolved by webpack
 * at bundle time via the alias in webpack.config.js. We declare them here so
 * tsc does not try to follow the alias into the parent source tree (which
 * would force tsc to emit those files outside our rootDir).
 *
 * Because the real types cannot be imported, the declarations the host relies
 * on are mirrored here. `tests/types/jupyterlab-shim.ts` compares the mirrors
 * with the real modules under the root `tsc --noEmit`, so a renamed, removed
 * or retyped prop fails the root type check instead of slipping through.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

declare module "@megane/components/MeganeViewer" {
  import type { ComponentType } from "react";
  import type { SelectionState, Measurement } from "@megane/types";

  /** Mirror of `MeganeViewerUiOptions` (src/components/MeganeViewer.tsx). */
  export interface MeganeViewerUiOptions {
    pipelineEditor: boolean;
    aiAssistant: boolean;
    resetView: boolean;
    viewAxes: boolean;
    perfHud: boolean;
    timeline: boolean;
    tooltip: boolean;
    measurement: boolean;
  }

  /** Mirror of `MeganeCameraState` (src/renderer/MoleculeRenderer.ts). */
  export interface MeganeCameraState {
    mode: "perspective" | "orthographic";
    position: [number, number, number];
    target: [number, number, number];
    zoom: number;
    up?: [number, number, number];
  }

  /**
   * Mirror of `MeganeViewer`'s props, without the deprecated legacy
   * bond/label/vector source callbacks the viewer never calls — so passing
   * one from this host is a type error. `preParsed` is a
   * `StructureParseResult`, left opaque because this host only checks for it.
   */
  export interface MeganeViewerProps {
    playing?: boolean;
    fps?: number;
    onSeek?: (frame: number) => void;
    onPlayPause?: () => void;
    onFpsChange?: (fps: number) => void;
    onUploadStructure: (file: File, preParsed?: unknown) => void;
    onUploadTrajectory?: (file: File) => void;
    onFrameChange?: (frame: number) => void;
    onSelectionChange?: (selection: SelectionState) => void;
    onMeasurementChange?: (measurement: Measurement | null) => void;
    ui?: Partial<MeganeViewerUiOptions>;
    initialPipelineCollapsed?: boolean;
    onPipelineCollapsedChange?: (collapsed: boolean) => void;
    width?: string | number;
    height?: string | number;
    testContext?: string;
    initialCameraState?: MeganeCameraState | null;
    onCameraStateChange?: (state: MeganeCameraState) => void;
  }

  export const MeganeViewer: ComponentType<MeganeViewerProps>;
}

declare module "@megane/components/ErrorBoundary" {
  import type { ComponentType, ReactNode } from "react";
  export const ErrorBoundary: ComponentType<{ children?: ReactNode; context?: string }>;
}

declare module "@megane/hooks/useMeganeLocal" {
  /** The part of `MeganeLocalState` (src/hooks/useMeganeLocal.ts) this host uses. */
  export interface MeganeLocalState {
    loadFile: (pdb: File, topFile?: File) => Promise<void>;
    loadFileProgressive: (
      file: import("@megane/hosts/progressiveFile").ProgressiveFile,
      topFile?: File,
    ) => Promise<void>;
    loadXtc: (xtc: File) => Promise<void>;
    /** Resolves to a `StructureParseResult`, opaque here. */
    loadText: (text: string, fileName?: string) => Promise<unknown>;
  }
  export function useMeganeLocal(): MeganeLocalState;
}

declare module "@megane/hosts/progressiveFile" {
  export const PROGRESSIVE_HEAD_BYTES: number;
  export const PROGRESSIVE_TAIL_BYTES: number;
  export interface ProgressiveFile {
    name: string;
    size: number;
    head: Uint8Array;
    tail: Uint8Array;
    file: Promise<File>;
  }
  export function shouldDeliverProgressively(size: number): boolean;
  export function receiveProgressiveFile(
    name: string,
    size: number,
    head: Uint8Array,
    tail: Uint8Array,
    toFile: (bytes: Uint8Array<ArrayBuffer>, name: string) => File,
  ): {
    file: ProgressiveFile;
    deliverMiddle: (middle: Uint8Array) => void;
    fail: (reason: unknown) => void;
  };
}

declare module "@megane/hooks/useTemplateData" {
  import type { MeganeLocalState } from "@megane/hooks/useMeganeLocal";
  /** Mirror of `useTemplateData` (src/hooks/useTemplateData.ts). */
  export function useTemplateData(
    loader: Pick<MeganeLocalState, "loadText" | "loadXtc">,
    onApply?: (templateId: string) => void,
  ): void;
}

declare module "@megane/pipeline/companionFiles" {
  export function companionFileName(node: { type?: unknown }): string | null;
}

declare module "@megane/pipeline/openFile" {
  export interface PendingFile {
    name: string;
    file: Promise<File | null>;
  }
}

declare module "@megane/parsers/fileBytes" {
  export function fileFromBytes(bytes: Uint8Array, name: string, options?: FilePropertyBag): File;
}

declare module "@megane/parsers/structure" {
  export function prewarmParseWorker(): void;
}

declare module "@megane/perf" {
  export function perfMark(name: string): void;
}

declare module "@megane/utils/base64" {
  export function decodeBase64(b64: string): Uint8Array<ArrayBuffer>;
}

declare module "@megane/components/ThemeSync" {
  export function ThemeSync(): null;
}

declare module "@megane/stores/meganeStores" {
  /** The part of `MeganeStores` (src/stores/meganeStores.ts) this host uses. */
  export interface MeganeStores {
    readonly pipeline: {
      getState(): {
        openFile(
          file: File,
          opts?: {
            mode?: "replace" | "merge";
            companions?: import("@megane/pipeline/openFile").PendingFile[];
            onStructuresShown?: () => void;
          },
        ): Promise<void>;
        reset(): void;
      };
    };
    readonly playback: {
      getState(): {
        playing: boolean;
        play(): void;
        pause(): void;
        seekFrame(index: number): void;
      };
    };
    destroy(): void;
  }
  export function createMeganeStores(options?: {
    persist?: { camera?: string | false; pipelineUI?: string | false };
  }): MeganeStores;
}

declare module "@megane/stores/MeganeProvider" {
  import type { ReactNode } from "react";
  import type { MeganeStores } from "@megane/stores/meganeStores";
  export function MeganeProvider(props: {
    stores?: MeganeStores;
    children: ReactNode;
  }): JSX.Element;
  export function usePipelineStoreApi(): MeganeStores["pipeline"];
}

declare module "@megane/stores/useViewStateStore" {
  export const VIEW_STATE_STORAGE_KEY: string;
}

declare module "@megane/stores/usePipelineUIStore" {
  export const PIPELINE_UI_STORAGE_KEY: string;
}

declare module "@megane/hosts/classifyStandaloneFile" {
  export interface StandaloneFileClassification {
    kind: "structure" | "trajectory-only" | "spectrum" | "volumetric";
    errorMessage?: string;
    loadFailureHint?: string;
  }
  export function classifyStandaloneFile(fileName: string): StandaloneFileClassification;
  export function siblingTopologyName(fileName: string): string | null;
}

declare module "@megane/hosts/lammpsPrefixFiles" {
  export function isForeignLammpsPrefixFile(fileName: string, head: Uint8Array): boolean;
}

declare module "@megane/styles/megane.css";

declare module "@megane/tour/useTour" {
  export function useTour(opts: {
    host: "webapp" | "vscode" | "jupyterlab" | "ipywidget";
    autoStartDelayMs?: number;
  }): { startTour: () => void };
}

declare module "@megane/types" {
  export interface SelectionState {
    atoms: number[];
  }
  export interface Measurement {
    atoms: number[];
    type: "distance" | "angle" | "dihedral";
    value: number;
    label: string;
  }
}

declare module "@megane/builder/host" {
  export interface BuilderSaveRequest {
    name: string;
    text: string;
    format: "xyz" | "pdb" | "mol" | "flow";
  }
  export interface BuilderHost {
    save?: (file: BuilderSaveRequest) => Promise<string | null | void>;
    tools?: boolean;
    toolBridge?: import("@megane/builder/tools/bridge").ToolBridge;
    scopeShortcuts?: boolean;
  }
}

declare module "@megane/builder/tools/bridgeProtocol" {
  export interface BridgeServer {
    id: string;
    kind: "stdio" | "http";
    description: string;
    fingerprint?: string;
  }
  export type BridgeRequest =
    | { type: "tools:servers"; requestId: number }
    | { type: "tools:connect"; requestId: number; server: string }
    | {
        type: "tools:call";
        requestId: number;
        server: string;
        name: string;
        arguments: Record<string, unknown>;
        timeoutMs: number;
      }
    | { type: "tools:cancel"; requestId: number }
    | { type: "tools:disconnect"; server: string }
    | { type: "tools:openSettings" };
}

declare module "@megane/builder/tools/bridge" {
  import type { BridgeRequest, BridgeServer } from "@megane/builder/tools/bridgeProtocol";
  export interface BridgePort {
    post: (message: BridgeRequest) => void;
    listen: (handler: (message: unknown) => void) => () => void;
  }
  /** Opaque here: the labextension only passes connections through to the Builder. */
  export type ToolConnection = unknown;
  export interface ToolBridge {
    configHint: string;
    listServers: () => Promise<BridgeServer[]>;
    connect: (serverId: string) => Promise<ToolConnection>;
    openSettings?: () => void;
  }
  export function createMessageBridge(
    port: BridgePort,
    options: { configHint: string; openSettings?: boolean },
  ): ToolBridge;
}

declare module "@megane/builder/BuilderStores" {
  export interface BuilderStores {
    id: string;
    builder: { getState(): { closeDocument(): void; [key: string]: any } };
    libraryUi: unknown;
    tools: unknown;
  }
  export function createBuilderStores(): BuilderStores;
}

declare module "@megane/builder/mount" {
  import type { BuilderHost } from "@megane/builder/host";
  import type { BuilderStores } from "@megane/builder/BuilderStores";
  export interface MountedBuilder {
    open(file: File): Promise<boolean>;
    dispose(): void;
  }
  export function mountBuilder(
    el: HTMLElement,
    host?: BuilderHost,
    stores?: BuilderStores,
  ): MountedBuilder;
}

declare module "@megane/builder/open" {
  import type { BuilderStores } from "@megane/builder/BuilderStores";
  export function openStructureFile(file: File, api?: BuilderStores["builder"]): Promise<boolean>;
}

declare module "@megane/remote/fileSource" {
  export interface RemoteFileEntry {
    name: string;
    path: string;
    isDir: boolean;
    size?: number | null;
  }
  export interface RemoteDirListing {
    path: string;
    parent: string | null;
    entries: RemoteFileEntry[];
  }
  export interface BrowsableRemoteFileSource {
    mode: "browse";
    label: string;
    initialPath?: () => string;
    list(path: string): Promise<RemoteDirListing>;
    read(path: string): Promise<File>;
  }
  export type RemoteFileSource = BrowsableRemoteFileSource | { mode: "native"; [key: string]: any };
  export function setRemoteFileSource(source: RemoteFileSource | null): void;
}
