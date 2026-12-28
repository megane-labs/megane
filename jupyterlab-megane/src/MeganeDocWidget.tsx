import { ReactWidget } from "@jupyterlab/ui-components";
import type { DocumentRegistry } from "@jupyterlab/docregistry";
import type { Contents } from "@jupyterlab/services";
import { useCallback, useEffect, useState } from "react";
import { MeganeViewer } from "@megane/components/MeganeViewer";
import { ErrorBoundary } from "@megane/components/ErrorBoundary";
import { useMeganeLocal } from "@megane/hooks/useMeganeLocal";
import { useTemplateData } from "@megane/hooks/useTemplateData";
import { useTour } from "@megane/tour/useTour";
import { ThemeSync } from "@megane/components/ThemeSync";
import { MeganeProvider, usePipelineStoreApi } from "@megane/stores/MeganeProvider";
import "@megane/styles/megane.css";
import { fileFromBytes } from "@megane/parsers/fileBytes";
import { perfMark } from "@megane/perf";
import { prewarmParseWorker } from "@megane/parsers/structure";
import { ensureWasmUrl } from "./wasmLoader";
import { readServerFile, type ServerRequest } from "./serverFileBytes";
import { classifyStandaloneFile, siblingTopologyName } from "@megane/hosts/classifyStandaloneFile";
import { isForeignLammpsPrefixFile } from "@megane/hosts/lammpsPrefixFiles";
import { createSubscription, createFrameSubscription } from "./frameSubscription";
import { TabStores } from "./tabStores";
import type { SelectionState, Measurement } from "@megane/types";

interface DocBodyProps {
  context: DocumentRegistry.Context;
  contents: Contents.IManager;
  request: ServerRequest;
  onFrameChange?: (frame: number) => void;
  onSelectionChange?: (selection: SelectionState) => void;
  onMeasurementChange?: (measurement: Measurement | null) => void;
  /**
   * The file was opened only for its LAMMPS-style name (`data.*` / `dump.*`)
   * and is not LAMMPS: the host reopens it in another editor.
   */
  onForeignFile?: () => void;
}

type LoadState = "loading" | "ready" | { error: string };

function DocBody({
  context,
  contents,
  request,
  onFrameChange,
  onSelectionChange,
  onMeasurementChange,
  onForeignFile,
}: DocBodyProps): JSX.Element {
  const local = useMeganeLocal();
  const pipeline = usePipelineStoreApi();
  const [state, setState] = useState<LoadState>("loading");
  useTour({ host: "jupyterlab" });
  // Applying a template from the editor loads its demo files over this file.
  useTemplateData(local);

  const parseAndLoad = useCallback(
    async (token: { cancelled: boolean }) => {
      try {
        perfMark("megane:open:start");
        await ensureWasmUrl();
        // Compile the parser's WASM in its worker while the file is still
        // being downloaded.
        prewarmParseWorker();
        // The document model holds no content (rawModel.ts): download the
        // file's raw bytes ourselves, alongside the context's metadata fetch.
        // A large file comes head and tail first (readServerFile), so frame 0
        // is drawn before the rest has crossed the network.
        const filename = context.path.split("/").pop() ?? "structure";
        const served = readServerFile(contents, request, context.path, filename, fileFromBytes);
        served.catch(() => {}); // surfaced by the await below
        await context.ready;
        perfMark("megane:open:contextReady");
        if (token.cancelled) return;
        const serverFile = await served;
        if (token.cancelled) return;
        // A `data.notes` or `results.data.1` the LAMMPS file type pattern
        // caught, or a `log.lammps` the `.lammps` extension did, goes back to JupyterLab's
        // own editor. Its first bytes decide, and the head holds them.
        const head = serverFile.kind === "whole" ? serverFile.bytes : serverFile.file.head;
        if (isForeignLammpsPrefixFile(filename, head)) {
          onForeignFile?.();
          return;
        }
        // A tab that is moved to another place in the window mounts again and
        // loads its file once more, into the default graph.
        pipeline.getState().reset();
        // Raw bytes for every format: the shared parser dispatches by
        // extension to text or binary (e.g. ASE .traj) decoding. A file that
        // came in pieces becomes whole only once its middle has arrived.
        const wholeFile = (): Promise<File> =>
          serverFile.kind === "whole"
            ? Promise.resolve(fileFromBytes(serverFile.bytes, filename))
            : serverFile.file.file;
        perfMark("megane:open:decoded");
        // Spectra and volumetric grids have nothing to render standalone, and
        // trajectory-only formats (XTC, DCD, NetCDF) need a topology loaded
        // first; the shared classifier (also used by the VSCode webview)
        // decides which, and words the actionable error. The always-mounted
        // pipeline editor lets the user wire the right node to recover.
        const classification = classifyStandaloneFile(filename);
        if (classification.errorMessage) {
          throw new Error(classification.errorMessage);
        }
        if (classification.kind === "trajectory-only") {
          try {
            await local.loadXtc(await wholeFile());
          } catch (err) {
            const base = err instanceof Error ? err.message : String(err);
            throw new Error(`${base} ${classification.loadFailureHint}`);
          }
        } else {
          // For .gro files, probe for a sibling .top file with the same stem.
          let topFile: File | undefined;
          const topName = siblingTopologyName(filename);
          if (topName) {
            const dir = context.path.includes("/")
              ? context.path.slice(0, context.path.lastIndexOf("/"))
              : "";
            const topPath = dir ? `${dir}/${topName}` : topName;
            try {
              const model = await contents.get(topPath, {
                content: true,
                format: "text",
              });
              if (model.content) {
                topFile = new File([String(model.content)], topName);
              }
            } catch {
              // .top file not present — proceed without topology bonds
            }
          }
          if (serverFile.kind === "pieces") {
            await local.loadFileProgressive(serverFile.file, topFile);
          } else {
            await local.loadFile(await wholeFile(), topFile);
          }
        }
        perfMark("megane:open:loaded");
        if (token.cancelled) return;
        setState("ready");
      } catch (err) {
        if (!token.cancelled) {
          setState({ error: err instanceof Error ? err.message : String(err) });
        }
      }
    },
    // `local` is intentionally omitted: useMeganeLocal returns a fresh
    // object on every render, so including it would re-fire this effect
    // on every state update and re-parse the file in a loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [context, contents, request, pipeline, onForeignFile],
  );

  useEffect(() => {
    let activeToken = { cancelled: false };
    void parseAndLoad(activeToken);
    return () => {
      activeToken.cancelled = true;
    };
  }, [parseAndLoad]);

  const handleUploadStructure = useCallback(
    (file: File, preParsed?: unknown) => {
      // A file the Load Structure node has parsed itself is on screen already.
      if (!preParsed) local.loadFile(file);
    },
    [local],
  );

  if (typeof state === "object") {
    return (
      <div className="megane-jupyter-status error" data-testid="megane-doc-root" data-state="error">
        <div className="label">Error</div>
        <div>{state.error}</div>
      </div>
    );
  }

  if (state === "loading") {
    return (
      <div className="megane-jupyter-status" data-testid="megane-doc-root" data-state="loading">
        Loading structure...
      </div>
    );
  }

  return (
    <div data-testid="megane-doc-root" data-state="ready" style={{ width: "100%", height: "100%" }}>
      <ThemeSync />
      <MeganeViewer
        testContext="jupyterlab-doc"
        onUploadStructure={handleUploadStructure}
        onFrameChange={onFrameChange}
        onSelectionChange={onSelectionChange}
        onMeasurementChange={onMeasurementChange}
      />
    </div>
  );
}

export class MeganeReactView extends ReactWidget {
  private readonly tab = new TabStores();
  private readonly _frameSub = createFrameSubscription();
  private readonly _selectionSub = createSubscription<SelectionState>();
  private readonly _measurementSub = createSubscription<Measurement | null>();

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

  /**
   * @param onForeignFile Called when the file was opened only for its
   *   LAMMPS-style name and is not LAMMPS (see `DocBodyProps.onForeignFile`).
   */
  constructor(
    private readonly context: DocumentRegistry.Context,
    private readonly contents: Contents.IManager,
    private readonly request: ServerRequest,
    private readonly onForeignFile?: () => void,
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
      <ErrorBoundary context="jupyterlab-doc">
        <MeganeProvider stores={this.tab.stores}>
          <DocBody
            context={this.context}
            contents={this.contents}
            request={this.request}
            onFrameChange={this._handleFrameChange}
            onSelectionChange={this._handleSelectionChange}
            onMeasurementChange={this._handleMeasurementChange}
            onForeignFile={this.onForeignFile}
          />
        </MeganeProvider>
      </ErrorBoundary>
    );
  }
}
