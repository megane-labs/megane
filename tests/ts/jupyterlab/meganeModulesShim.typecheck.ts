/**
 * Compile-time guard for jupyterlab-megane/src/megane-modules.d.ts.
 *
 * The labextension cannot import the shared `src/` types (its tsc would pull
 * those files outside its rootDir), so the shim mirrors the declarations the
 * JupyterLab host uses. This file is part of the root `tsc --noEmit` program
 * (see tsconfig.json `include`) and fails it when a mirror drifts from the
 * real module. Nothing here runs; it is not a vitest file.
 */
import type { ComponentProps } from "react";
import type {
  MeganeViewer as RealMeganeViewer,
  MeganeViewerUiOptions as RealUiOptions,
} from "@/components/MeganeViewer";
import type { MeganeLocalState as RealLocalState } from "@/hooks/useMeganeLocal";
import type { MeganeCameraState as RealCameraState } from "@/renderer/MoleculeRenderer";
import type { SelectionState as RealSelection, Measurement as RealMeasurement } from "@/types";
import type {
  MeganeViewerProps as ShimProps,
  MeganeViewerUiOptions as ShimUiOptions,
  MeganeCameraState as ShimCameraState,
} from "@megane/components/MeganeViewer";
import type { MeganeLocalState as ShimLocalState } from "@megane/hooks/useMeganeLocal";
import type { useTemplateData as realUseTemplateData } from "@/hooks/useTemplateData";
import type { useTemplateData as shimUseTemplateData } from "@megane/hooks/useTemplateData";
import type {
  SelectionState as ShimSelection,
  Measurement as ShimMeasurement,
} from "@megane/types";
import type { decodeBase64 as realDecodeBase64 } from "@/utils/base64";
import type * as realProgressive from "@/hosts/progressiveFile";
import type * as shimProgressive from "@megane/hosts/progressiveFile";
import type { decodeBase64 as shimDecodeBase64 } from "@megane/utils/base64";
import type { fileFromBytes as realFileFromBytes } from "@/parsers/fileBytes";
import type { fileFromBytes as shimFileFromBytes } from "@megane/parsers/fileBytes";
import type { prewarmParseWorker as realPrewarm } from "@/parsers/structure";
import type { prewarmParseWorker as shimPrewarm } from "@megane/parsers/structure";
import type { perfMark as realPerfMark } from "@/perf";
import type { perfMark as shimPerfMark } from "@megane/perf";
import type { isForeignLammpsPrefixFile as realIsForeign } from "@/hosts/lammpsPrefixFiles";
import type { isForeignLammpsPrefixFile as shimIsForeign } from "@megane/hosts/lammpsPrefixFiles";
import type { PendingFile as RealPendingFile } from "@/pipeline/openFile";
import type { PendingFile as ShimPendingFile } from "@megane/pipeline/openFile";
import type * as realStores from "@/stores/meganeStores";
import type * as shimStores from "@megane/stores/meganeStores";
import type * as realProvider from "@/stores/MeganeProvider";
import type * as shimProvider from "@megane/stores/MeganeProvider";
import type { VIEW_STATE_STORAGE_KEY as realCameraKey } from "@/stores/useViewStateStore";
import type { VIEW_STATE_STORAGE_KEY as shimCameraKey } from "@megane/stores/useViewStateStore";
import type { PIPELINE_UI_STORAGE_KEY as realPanelKey } from "@/stores/usePipelineUIStore";
import type { PIPELINE_UI_STORAGE_KEY as shimPanelKey } from "@megane/stores/usePipelineUIStore";

type Assert<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assignable<From, To> = [From] extends [To] ? true : false;
type NoExtraKeys<Shim, Real> = [Exclude<keyof Shim, keyof Real>] extends [never] ? true : false;

type RealProps = ComponentProps<typeof RealMeganeViewer>;

/** Deprecated, never-called props the shim deliberately leaves out. */
type DeprecatedProps =
  | "onBondSourceChange"
  | "onLabelSourceChange"
  | "onLoadLabelFile"
  | "onVectorSourceChange"
  | "onLoadVectorFile"
  | "onLoadDemoVectors";

export type MeganeModulesShimChecks = [
  // Every prop the host may pass per the shim is accepted by the real viewer…
  Assert<Assignable<ShimProps, RealProps>>,
  // …the shim lists exactly the real, non-deprecated props…
  Assert<Equal<keyof ShimProps, Exclude<keyof RealProps, DeprecatedProps>>>,
  // …and the deprecated list names real props (drop it once they are removed).
  Assert<Assignable<DeprecatedProps, keyof RealProps>>,
  Assert<Equal<ShimUiOptions, RealUiOptions>>,
  Assert<Equal<ShimCameraState, RealCameraState>>,
  Assert<Equal<ShimSelection, RealSelection>>,
  Assert<Equal<ShimMeasurement, RealMeasurement>>,
  // The real hook provides everything the shim promises, and nothing the
  // shim lists is missing from it.
  Assert<Assignable<RealLocalState, ShimLocalState>>,
  Assert<NoExtraKeys<ShimLocalState, RealLocalState>>,
  // The template hook the DocWidgets mount: the real local loader they pass
  // satisfies it, and the rest of its signature matches the mirror.
  Assert<Assignable<RealLocalState, Parameters<typeof realUseTemplateData>[0]>>,
  Assert<
    Equal<Parameters<typeof shimUseTemplateData>[1], Parameters<typeof realUseTemplateData>[1]>
  >,
  Assert<Equal<ReturnType<typeof shimUseTemplateData>, ReturnType<typeof realUseTemplateData>>>,
  // Helpers the DocWidgets call to read and parse a document fast.
  Assert<Equal<typeof shimDecodeBase64, typeof realDecodeBase64>>,
  Assert<Equal<shimProgressive.ProgressiveFile, realProgressive.ProgressiveFile>>,
  Assert<
    Equal<
      typeof shimProgressive.receiveProgressiveFile,
      typeof realProgressive.receiveProgressiveFile
    >
  >,
  Assert<
    Equal<
      typeof shimProgressive.shouldDeliverProgressively,
      typeof realProgressive.shouldDeliverProgressively
    >
  >,
  Assert<Equal<typeof shimFileFromBytes, typeof realFileFromBytes>>,
  Assert<Equal<typeof shimPrewarm, typeof realPrewarm>>,
  Assert<Equal<typeof shimPerfMark, typeof realPerfMark>>,
  // The LAMMPS data.* / dump.* hand-off check.
  Assert<Equal<typeof shimIsForeign, typeof realIsForeign>>,
  // A pipeline's files, on their way from the server.
  Assert<Equal<ShimPendingFile, RealPendingFile>>,
  // Each tab's stores: what the host passes and reads, and what it hands on.
  Assert<Assignable<typeof realStores.createMeganeStores, typeof shimStores.createMeganeStores>>,
  Assert<Assignable<realStores.MeganeStores, shimStores.MeganeStores>>,
  Assert<
    Assignable<
      Omit<Parameters<typeof shimProvider.MeganeProvider>[0], "stores">,
      Parameters<typeof realProvider.MeganeProvider>[0]
    >
  >,
  Assert<
    Assignable<
      ReturnType<typeof realProvider.usePipelineStoreApi>,
      ReturnType<typeof shimProvider.usePipelineStoreApi>
    >
  >,
  Assert<Assignable<typeof realCameraKey, typeof shimCameraKey>>,
  Assert<Assignable<typeof realPanelKey, typeof shimPanelKey>>,
];
