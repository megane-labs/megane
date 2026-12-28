import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, waitFor, within, cleanup } from "@testing-library/react";
import type { MeganeStores } from "@megane/stores/meganeStores";
import type { StructureParseResult } from "@megane/parsers/structure";

// Every Megane tab in JupyterLab keeps its viewer mounted while another tab is
// in front, and each has its own stores: what was opened in one, its edits and
// the frames it streams are untouched by the others. They used to take turns
// in one shared store, which lost the frames of a large file on the way.

const parsers = vi.hoisted(() => ({
  parseStructureFile: vi.fn(),
  parseStructurePrefix: vi.fn(),
  indexStructureLazy: vi.fn(),
  prewarmParseWorker: vi.fn(),
  disposeTrajectoryLazy: vi.fn(),
}));
vi.mock("@megane/parsers/structure", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/parsers/structure")>()),
  ...parsers,
  // The files named "large" stream their frames.
  shouldUseLazyStructure: (_kind: string, size: number) => size > 100,
}));
vi.mock("@megane/parsers/xtc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/parsers/xtc")>()),
  disposeTrajectoryLazy: parsers.disposeTrajectoryLazy,
  decodeTrajectoryFrame: vi.fn(() => new Promise<never>(() => {})),
}));
vi.mock("@megane/parsers/frameSniff", () => ({ mayHaveMoreFrames: async () => true }));

/** The stores each mounted viewer reads, by the tab's test id and file. */
vi.mock("@megane/components/MeganeViewer", async () => {
  const { useMeganeStores } = await import("@megane/stores/MeganeProvider");
  return {
    MeganeViewer: () => {
      viewers.add(useMeganeStores());
      return null;
    },
  };
});
const viewers = vi.hoisted(() => new Set<MeganeStores>());

vi.mock("@megane/hooks/useTemplateData", () => ({ useTemplateData: vi.fn() }));
vi.mock("@megane/tour/useTour", () => ({ useTour: vi.fn() }));
vi.mock("@megane/components/ThemeSync", () => ({ ThemeSync: vi.fn(() => null) }));
vi.mock("@megane/styles/megane.css", () => ({}));
vi.mock("../../../jupyterlab-megane/src/wasmLoader", () => ({ ensureWasmUrl: vi.fn() }));

import { usePipelineStore } from "@megane/pipeline/store";
import { ensureWasmUrl } from "../../../jupyterlab-megane/src/wasmLoader";
import { MeganeReactView } from "../../../jupyterlab-megane/src/MeganeDocWidget";
import { MeganePipelineReactView } from "../../../jupyterlab-megane/src/MeganePipelineDocWidget";

interface Tab {
  render(): JSX.Element;
  onAfterShow(msg: unknown): void;
  onBeforeHide(msg: unknown): void;
  seekFrame(index: number): void;
  dispose(): void;
}

const contents = {
  get: vi.fn(async () => ({ content: "" })),
  getDownloadUrl: vi.fn(async (p: string) => `/files/${p}`),
};
const request = vi.fn(async (url: string) => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => new ArrayBuffer(url.includes("large") ? 200 : 10),
}));

function structureTab(path: string): Tab {
  const context = { path, ready: Promise.resolve(), model: { toString: () => "" } };
  return new MeganeReactView(context as never, contents as never, request as never) as never;
}

function pipelineTab(path: string, json: unknown): Tab {
  const text = JSON.stringify(json);
  const context = { path, ready: Promise.resolve(), model: { toString: () => text } };
  return new MeganePipelineReactView(
    context as never,
    contents as never,
    request as never,
  ) as never;
}

function structure(nAtoms: number): StructureParseResult {
  return {
    snapshot: {
      nAtoms,
      nBonds: 0,
      nFileBonds: 0,
      positions: new Float32Array(nAtoms * 3),
      elements: new Uint8Array(nAtoms).fill(6),
      bonds: new Uint32Array(0),
      bondOrders: null,
      box: null,
      boxOrigin: null,
      atomChainIds: null,
      atomBFactors: null,
    },
    frames: [],
    meta: null,
    labels: null,
    vectorChannels: [],
  };
}

/** The file named `n5.pdb` has 5 atoms. */
const atomsOf = (file: { name: string }) => Number(/n(\d+)/.exec(file.name)![1]);

/** Mount `tab`, wait until it is in `state`, and return its viewer's stores. */
async function open(tab: Tab, state = "ready"): Promise<MeganeStores> {
  viewers.clear();
  const { container } = render(tab.render());
  const root = () => within(container).getByTestId(/megane(-pipeline)?-doc-root/);
  await waitFor(() => expect(root().getAttribute("data-state")).toBe(state));
  return [...viewers][0];
}

const nodeTypes = (stores: MeganeStores) => stores.pipeline.getState().nodes.map((n) => n.type);
const loadedAtoms = (stores: MeganeStores) =>
  Object.values(stores.pipeline.getState().nodeSnapshots).map((s) => s.snapshot.nAtoms);

const emptyPipeline = {
  version: 3,
  nodes: [{ id: "viewport-1", type: "viewport", position: { x: 0, y: 0 } }],
  edges: [],
};

beforeEach(() => {
  cleanup();
  for (const parser of Object.values(parsers)) parser.mockReset();
  parsers.parseStructureFile.mockImplementation(async (file: File) => structure(atomsOf(file)));
  parsers.parseStructurePrefix.mockImplementation(async (file: File) => structure(atomsOf(file)));
  parsers.indexStructureLazy.mockImplementation(async (file: File) => ({
    handle: { trajectoryId: 7, kind: "xyz", index: { nAtoms: atomsOf(file), nFrames: 9 } },
    frame0: structure(atomsOf(file)),
  }));
});

describe("JupyterLab document tabs", () => {
  it("keep their own file and edits, whatever is opened beside them", async () => {
    const a = await open(structureTab("n3.pdb"));
    a.pipeline.getState().addNode("filter"); // an edit made in A
    const b = await open(structureTab("n5.pdb"));
    b.pipeline.getState().addNode("color");
    const p = await open(pipelineTab("p.megane.json", emptyPipeline));

    expect(loadedAtoms(a)).toEqual([3]);
    expect(nodeTypes(a)).toContain("filter");
    expect(nodeTypes(a)).not.toContain("color");
    expect(loadedAtoms(b)).toEqual([5]);
    expect(nodeTypes(b)).not.toContain("filter");
    expect(nodeTypes(p)).not.toContain("filter");
    // Nothing goes through the store of a page with a single viewer.
    expect(usePipelineStore.getState().nodeSnapshots).toEqual({});
  });

  it("are not touched by one beside them that fails to open", async () => {
    const a = await open(structureTab("n3.pdb"));
    a.pipeline.getState().addNode("filter");
    vi.mocked(ensureWasmUrl).mockRejectedValueOnce(new Error("no wasm"));
    await open(pipelineTab("broken.megane.json", {}), "error");
    expect(loadedAtoms(a)).toEqual([3]);
    expect(nodeTypes(a)).toContain("filter");
  });

  it("go on streaming their frames after another tab, until they are closed", async () => {
    const tab = structureTab("n3-large.xyz");
    const a = await open(tab);
    await waitFor(() => expect(a.pipeline.getState().structureProvider).not.toBeNull());
    tab.onBeforeHide({});
    await open(structureTab("n5.pdb"));
    tab.onAfterShow({});
    expect(a.pipeline.getState().structureProvider!.meta.nFrames).toBe(10);
    expect(parsers.disposeTrajectoryLazy).not.toHaveBeenCalled();

    tab.dispose();
    expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledWith(7);
    expect(loadedAtoms(a)).toEqual([]);
    tab.dispose();
    expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledTimes(1);
  });

  it("drop a file that is still loading when they are closed", async () => {
    let answer!: (index: unknown) => void;
    parsers.indexStructureLazy.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const tab = structureTab("n3-large.xyz");
    const a = await open(tab); // frame 0 is up
    tab.dispose();
    answer({
      handle: { trajectoryId: 8, kind: "xyz", index: { nAtoms: 3, nFrames: 9 } },
      frame0: structure(3),
    });
    await waitFor(() => expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledWith(8));
    expect(a.pipeline.getState().structureProvider).toBeNull();
  });

  it.each([
    ["structure", () => structureTab("n3.pdb")],
    ["pipeline", () => pipelineTab("p.megane.json", emptyPipeline)],
  ])("rest their player while hidden, and seek only their own (%s)", async (_kind, makeTab) => {
    const tab = makeTab();
    const { playback } = await open(tab);
    const other = await open(structureTab("n5.pdb"));
    const provider = {
      kind: "memory",
      meta: { nFrames: 20, timestepPs: 1, nAtoms: 3 },
      getFrame: () => null,
    } as never;
    playback.getState().setProvider(provider);
    other.playback.getState().setProvider(provider);

    tab.seekFrame(12);
    expect(playback.getState().currentFrame).toBe(12);
    expect(other.playback.getState().currentFrame).toBe(0);

    // One that was paused stays paused.
    tab.onBeforeHide({});
    tab.onAfterShow({});
    expect(playback.getState().playing).toBe(false);

    playback.getState().play();
    tab.onBeforeHide({});
    expect(playback.getState().playing).toBe(false);
    tab.onAfterShow({});
    expect(playback.getState().playing).toBe(true);

    tab.dispose();
    expect(playback.getState()._intervalId).toBeNull();
  });
});
