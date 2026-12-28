import { ReactWidget } from "@jupyterlab/ui-components";
import type { DocumentRegistry } from "@jupyterlab/docregistry";
import type { Contents } from "@jupyterlab/services";
import { useCallback, useEffect, useState } from "react";
import { MeganeViewer } from "@megane/components/MeganeViewer";
import { ErrorBoundary } from "@megane/components/ErrorBoundary";
import { useMeganeLocal } from "@megane/hooks/useMeganeLocal";
import { useTemplateData } from "@megane/hooks/useTemplateData";
import { useTour } from "@megane/tour/useTour";
import "@megane/styles/megane.css";
import { prewarmParseWorker } from "@megane/parsers/structure";
import { MeganeProvider, usePipelineStoreApi } from "@megane/stores/MeganeProvider";
import type { SelectionState, Measurement } from "@megane/types";
import { ensureWasmUrl } from "./wasmLoader";
import type { ServerRequest } from "./serverFileBytes";
import { createSubscription, createFrameSubscription } from "./frameSubscription";
import { TabStores } from "./tabStores";
import {
  basename,
  dirname,
  fetchPipelineCompanions,
  type MinimalSerializedPipeline,
} from "./pipelineCompanions";

interface DocBodyProps {
  context: DocumentRegistry.Context;
  contents: Contents.IManager;
  request: ServerRequest;
  onFrameChange?: (frame: number) => void;
  onSelectionChange?: (selection: SelectionState) => void;
  onMeasurementChange?: (measurement: Measurement | null) => void;
}

type LoadState = "loading" | "ready" | { error: string };

function DocBody({
  context,
  contents,
  request,
  onFrameChange,
  onSelectionChange,
  onMeasurementChange,
}: DocBodyProps): JSX.Element {
  const pipelineApi = usePipelineStoreApi();
  const [state, setState] = useState<LoadState>("loading");
  useTour({ host: "jupyterlab" });
  // The pipeline itself opens through `openFile`; the local loader is only
  // the structure path a template's demo files load through.
  useTemplateData(useMeganeLocal());

  const parseAndLoad = useCallback(
    async (token: { cancelled: boolean }) => {
      try {
        await ensureWasmUrl();
        // Compile the parser's WASM in its worker while the pipeline file and
        // its companions are still being fetched.
        prewarmParseWorker();
        await context.ready;
        if (token.cancelled) return;

        const pipelineText = context.model.toString();
        const pipeline = JSON.parse(pipelineText) as MinimalSerializedPipeline;
        const dir = dirname(context.path);

        // Resolve every file-bearing node's referenced file (structure,
        // trajectory, topology, grid, spectrum, vectors) under the pipeline
        // file's directory and pull them through the Jupyter Contents service.
        // We delegate the rest (deserialize, parse, setNodeSnapshot) to the
        // shared `openFile` entry point, which draws the structures and then
        // attaches each other file as it arrives.
        const meganeFile = new File([pipelineText], basename(context.path), {
          type: "application/json",
        });
        const showViewer = () => {
          if (!token.cancelled) setState("ready");
        };
        await pipelineApi.getState().openFile(meganeFile, {
          companions: fetchPipelineCompanions(contents, request, pipeline, dir),
          onStructuresShown: showViewer,
        });
        showViewer(); // a pipeline without a structure
      } catch (err) {
        if (token.cancelled) return;
        // The error takes the viewer's place: free what was loaded before it.
        pipelineApi.getState().reset();
        setState({ error: err instanceof Error ? err.message : String(err) });
      }
    },
    [context, contents, request, pipelineApi],
  );

  useEffect(() => {
    const activeToken = { cancelled: false };
    void parseAndLoad(activeToken);
    return () => {
      activeToken.cancelled = true;
    };
  }, [parseAndLoad]);

  const handleUploadStructure = useCallback(
    (file: File, preParsed?: unknown) => {
      // A file the Load Structure node has parsed itself is on screen already.
      if (!preParsed) void pipelineApi.getState().openFile(file, { mode: "merge" });
    },
    [pipelineApi],
  );

  if (typeof state === "object") {
    return (
      <div
        className="megane-jupyter-status error"
        data-testid="megane-pipeline-doc-root"
        data-state="error"
      >
        <div className="label">Error</div>
        <div>{state.error}</div>
      </div>
    );
  }

  if (state === "loading") {
    return (
      <div
        className="megane-jupyter-status"
        data-testid="megane-pipeline-doc-root"
        data-state="loading"
      >
        Loading pipeline...
      </div>
    );
  }

  return (
    <div
      data-testid="megane-pipeline-doc-root"
      data-state="ready"
      style={{ width: "100%", height: "100%" }}
    >
      <MeganeViewer
        testContext="jupyterlab-pipeline"
        onUploadStructure={handleUploadStructure}
        onFrameChange={onFrameChange}
        onSelectionChange={onSelectionChange}
        onMeasurementChange={onMeasurementChange}
      />
    </div>
  );
}

export class MeganePipelineReactView extends ReactWidget {
  private readonly tab = new TabStores();
  private readonly _frameSub = createFrameSubscription();
  private readonly _selectionSub = createSubscription<SelectionState>();
  private readonly _measurementSub = createSubscription<Measurement | null>();

  // The same event API as the structure viewer's `MeganeReactView`, so the
  // frame status bar and other extensions treat both tabs alike.
  /** Subscribe to trajectory frame-change events emitted by the viewer. */
  readonly subscribeFrameChange = this._frameSub.subscribe.bind(this._frameSub);
  /** Subscribe to atom selection-change events emitted by the viewer. */
  readonly subscribeSelectionChange = this._selectionSub.subscribe.bind(this._selectionSub);
  /** Subscribe to measurement-change events emitted by the viewer. */
  readonly subscribeMeasurementChange = this._measurementSub.subscribe.bind(this._measurementSub);

  /** Programmatically seek the viewer to a specific trajectory frame. */
  seekFrame(index: number): void {
    this.tab.stores.playback.getState().seekFrame(index);
  }

  private readonly _handleFrameChange = (frame: number): void => {
    this._frameSub.emit(frame);
  };

  private readonly _handleSelectionChange = (selection: SelectionState): void => {
    this._selectionSub.emit(selection);
  };

  private readonly _handleMeasurementChange = (measurement: Measurement | null): void => {
    this._measurementSub.emit(measurement);
  };

  constructor(
    private readonly context: DocumentRegistry.Context,
    private readonly contents: Contents.IManager,
    private readonly request: ServerRequest,
  ) {
    super();
    this.addClass("megane-jupyter-doc");
  }

  protected onAfterShow(msg: import("@lumino/messaging").Message): void {
    super.onAfterShow(msg);
    this.tab.show();
  }

  protected onBeforeHide(msg: import("@lumino/messaging").Message): void {
    this.tab.hide();
    super.onBeforeHide(msg);
  }

  dispose(): void {
    if (this.isDisposed) return;
    super.dispose();
    this.tab.close();
  }

  protected render(): JSX.Element {
    return (
      <ErrorBoundary context="jupyterlab-pipeline">
        <MeganeProvider stores={this.tab.stores}>
          <DocBody
            context={this.context}
            contents={this.contents}
            request={this.request}
            onFrameChange={this._handleFrameChange}
            onSelectionChange={this._handleSelectionChange}
            onMeasurementChange={this._handleMeasurementChange}
          />
        </MeganeProvider>
      </ErrorBoundary>
    );
  }
}
