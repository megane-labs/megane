import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { parseStructureFile } from "@megane/parsers/structure";
import type { StructureParseResult } from "@megane/parsers/structure";
import { parseTrajectoryByName } from "@megane/parsers/trajectoryDispatch";
import type { MeganeStores } from "@megane/stores/meganeStores";

// A pipeline document shows its viewer once the structures are drawn, while its
// other files are still being fetched. The stores and `openFile` are the real
// ones; the server answers a file when the test says so.

vi.mock("@megane/parsers/structure", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/parsers/structure")>()),
  parseStructureFile: vi.fn(),
  prewarmParseWorker: vi.fn(),
}));
vi.mock("@megane/parsers/trajectoryDispatch", () => ({ parseTrajectoryByName: vi.fn() }));

type OpenedInEditor = (file: File, preParsed?: unknown) => void;
const viewer = vi.hoisted(() => ({
  stores: null as MeganeStores | null,
  onUploadStructure: null as OpenedInEditor | null,
}));
vi.mock("@megane/components/MeganeViewer", async () => {
  const { useMeganeStores } = await import("@megane/stores/MeganeProvider");
  return {
    MeganeViewer: (props: { onUploadStructure: OpenedInEditor }) => {
      viewer.stores = useMeganeStores();
      viewer.onUploadStructure = props.onUploadStructure;
      return null;
    },
  };
});
vi.mock("@megane/hooks/useTemplateData", () => ({ useTemplateData: vi.fn() }));
vi.mock("@megane/tour/useTour", () => ({ useTour: vi.fn() }));
vi.mock("@megane/styles/megane.css", () => ({}));
vi.mock("../../../jupyterlab-megane/src/wasmLoader", () => ({ ensureWasmUrl: vi.fn() }));

import { MeganePipelineReactView } from "../../../jupyterlab-megane/src/MeganePipelineDocWidget";

const node = (id: string, type: string, params = {}) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  ...params,
});
const viewport = node("viewport-1", "viewport");
const structureNode = node("s", "load_structure", { fileName: "water.gro" });
const trajectoryNode = node("t", "load_trajectory", { fileName: "run.xtc" });

/** Open a pipeline of `nodes`; `arrive(name)` lets the server answer that file. */
function mount(nodes: object[]) {
  const text = JSON.stringify({ version: 3, nodes, edges: [] });
  const arrivals = new Map<string, () => void>();
  const request = (url: string) =>
    new Promise((resolve) => {
      const response = { ok: true, arrayBuffer: async () => new ArrayBuffer(4) };
      arrivals.set(url, () => resolve(response));
    });
  const view = new MeganePipelineReactView(
    { path: "p.megane.json", ready: Promise.resolve(), model: { toString: () => text } } as never,
    { getDownloadUrl: async (path: string) => path } as never,
    request as never,
  );
  render((view as unknown as { render(): JSX.Element }).render());
  return {
    view,
    arrive: async (name: string) => {
      await waitFor(() => expect(arrivals.has(name)).toBe(true));
      arrivals.get(name)!();
    },
  };
}

const root = () => screen.getByTestId("megane-pipeline-doc-root");
const expectState = (state: string) =>
  waitFor(() => expect(root().getAttribute("data-state")).toBe(state));

beforeEach(() => {
  cleanup();
  viewer.stores = null;
  vi.mocked(parseStructureFile)
    .mockReset()
    .mockResolvedValue({
      snapshot: {
        nAtoms: 3,
        nBonds: 0,
        nFileBonds: 0,
        positions: new Float32Array(9),
        elements: new Uint8Array([8, 1, 1]),
        bonds: new Uint32Array(0),
        bondOrders: null,
        box: null,
      },
      frames: [],
      meta: null,
      labels: null,
      vectorChannels: [],
    } as unknown as StructureParseResult);
  vi.mocked(parseTrajectoryByName)
    .mockReset()
    .mockResolvedValue({
      frames: [{ frameId: 0, nAtoms: 3, positions: new Float32Array(9) }],
      meta: { nFrames: 1, timestepPs: 1, nAtoms: 3 },
      vectorChannels: [],
    } as never);
});

describe("MeganePipelineDocWidget opening a pipeline", () => {
  it("shows the structure while the trajectory is still on its way", async () => {
    const { arrive } = mount([structureNode, trajectoryNode, viewport]);
    expect(root().textContent).toBe("Loading pipeline...");
    await arrive("water.gro");
    await expectState("ready");
    const { pipeline } = viewer.stores!;
    expect(pipeline.getState().nodeSnapshots.s.snapshot.nAtoms).toBe(3);
    expect(pipeline.getState().fileFrames).toBeNull();

    await arrive("run.xtc");
    await waitFor(() => expect(pipeline.getState().fileFrames).toHaveLength(1));
    expect(root().getAttribute("data-state")).toBe("ready");
  });

  it("reports a file that fails after the structure is up as it does an earlier one", async () => {
    vi.mocked(parseTrajectoryByName).mockRejectedValue(new Error("not an XTC file"));
    const { arrive } = mount([structureNode, trajectoryNode, viewport]);
    await arrive("water.gro");
    await expectState("ready");
    await arrive("run.xtc");
    await expectState("error");
    expect(root().textContent).toContain("not an XTC file");
    expect(viewer.stores!.pipeline.getState().nodeSnapshots).toEqual({});
  });

  it("shows a pipeline without a structure once it is open", async () => {
    mount([viewport]);
    await expectState("ready");
  });

  it("loads a file opened in the editor unless its node has parsed it", async () => {
    const { arrive } = mount([structureNode, viewport]);
    await arrive("water.gro");
    await expectState("ready");
    const file = new File(["x"], "opened.xyz");
    viewer.onUploadStructure!(file, { snapshot: {} });
    expect(parseStructureFile).toHaveBeenCalledTimes(1); // the document's own
    viewer.onUploadStructure!(file);
    await waitFor(() => expect(parseStructureFile).toHaveBeenLastCalledWith(file));
    const params = () => viewer.stores!.pipeline.getState().nodes[0].data.params;
    await waitFor(() => expect(params()).toMatchObject({ fileName: "opened.xyz" }));
  });

  it("leaves a tab alone that was closed before its files arrived", async () => {
    const { view, arrive } = mount([structureNode, trajectoryNode, viewport]);
    await arrive("water.gro");
    await expectState("ready");
    const { pipeline } = viewer.stores!;
    cleanup(); // Lumino unmounts the view before it disposes it
    view.dispose();
    await arrive("run.xtc");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(parseTrajectoryByName).not.toHaveBeenCalled();
    expect(pipeline.getState().fileFrames).toBeNull();
  });
});
