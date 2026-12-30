import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

// Exercises DocBody's standalone-file load path: the shared classifier decides
// whether a file is refused (spectrum / volumetric), loaded as a trajectory
// (with the topology hint on failure) or as a structure (with the sibling
// `.top` lookup for `.gro`).

const loadFile = vi.fn(async (_file: File, _top?: File) => {});
const loadXtc = vi.fn(async (_file: File) => {});
const loadFileProgressive = vi.fn(async (_file: unknown, _top?: File) => {});
const local = { loadFile, loadXtc, loadFileProgressive };

// Byte-sized progressive pieces: a payload over 96 bytes comes in pieces.
vi.mock("@megane/hosts/progressiveFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hosts/progressiveFile")>();
  return {
    ...actual,
    PROGRESSIVE_HEAD_BYTES: 64,
    PROGRESSIVE_TAIL_BYTES: 32,
  };
});

const { MeganeViewer } = vi.hoisted(() => ({
  MeganeViewer: vi.fn(
    (_props: { onUploadStructure: (f: File, preParsed?: unknown) => void }) => null,
  ),
}));
vi.mock("@megane/components/MeganeViewer", () => ({ MeganeViewer }));
vi.mock("@megane/hooks/useMeganeLocal", () => ({ useMeganeLocal: () => local }));
const { useTemplateData } = vi.hoisted(() => ({ useTemplateData: vi.fn() }));
vi.mock("@megane/hooks/useTemplateData", () => ({ useTemplateData }));
vi.mock("@megane/tour/useTour", () => ({ useTour: vi.fn() }));
vi.mock("@megane/components/ThemeSync", () => ({ ThemeSync: vi.fn(() => null) }));
vi.mock("@megane/styles/megane.css", () => ({}));
vi.mock("../../../jupyterlab-megane/src/wasmLoader", () => ({ ensureWasmUrl: vi.fn() }));
vi.mock("../../../jupyterlab-megane/src/filetypes", () => ({
  STRUCTURE_FILETYPES_BINARY: [],
}));

import { MeganeReactView } from "../../../jupyterlab-megane/src/MeganeDocWidget";

type ViewArgs = ConstructorParameters<typeof MeganeReactView>;

/** The text of `file` (jsdom's File has no text()). */
function textOf(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(file);
  });
}

function mount(
  path: string,
  contentsGet = vi.fn(async () => ({ content: "" })),
  { payload = "payload", onForeignFile }: { payload?: string; onForeignFile?: () => void } = {},
) {
  const context = {
    path,
    // The raw model holds no content; reading it would be a bug.
    model: {
      toString: () => {
        throw new Error("the document model must not be read");
      },
    },
    ready: Promise.resolve(),
    contentsModel: null,
  } as unknown as ViewArgs[0];
  const contents = {
    get: contentsGet,
    getDownloadUrl: vi.fn(async (p: string) => `/files/${p}`),
  } as unknown as ViewArgs[1];
  // The document's own bytes come raw from the server's /files/ endpoint,
  // which answers byte ranges like Jupyter's (206 + Content-Range; 200 when a
  // range covers the whole file).
  const data = new TextEncoder().encode(payload);
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string> | undefined)?.Range;
    const [first, lastReq] = range
      ? range.replace("bytes=", "").split("-").map(Number)
      : [0, Infinity];
    const last = Math.min(lastReq, data.length - 1);
    const whole = first === 0 && last === data.length - 1;
    const body = data.slice(first, last + 1);
    const arrayBuffer = async () => body.buffer;
    return {
      ok: true,
      status: whole ? 200 : 206,
      headers: new Headers(
        whole ? {} : { "Content-Range": `bytes ${first}-${last}/${data.length}` },
      ),
      arrayBuffer,
      blob: async () => Object.assign(new Blob([body]), { arrayBuffer }), // jsdom's has none
    };
  }) as unknown as ViewArgs[2];
  const view = new MeganeReactView(context, contents, request, onForeignFile) as unknown as {
    render: () => JSX.Element;
  };
  render(view.render());
  return { contentsGet, request };
}

async function settledState(): Promise<HTMLElement> {
  const root = await screen.findByTestId("megane-doc-root");
  await waitFor(() => expect(root.getAttribute("data-state")).not.toBe("loading"));
  return screen.getByTestId("megane-doc-root");
}

describe("MeganeDocWidget standalone load path", () => {
  beforeEach(() => {
    loadFile.mockReset().mockResolvedValue(undefined);
    loadXtc.mockReset().mockResolvedValue(undefined);
    loadFileProgressive.mockReset().mockResolvedValue(undefined);
  });

  it("refuses a JCAMP-DX spectrum with the shared message and loads nothing", async () => {
    mount("data/ir.jdx");
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("error");
    expect(root.textContent).toContain("ir.jdx is a spectrum, which has no atoms");
    expect(loadFile).not.toHaveBeenCalled();
    expect(loadXtc).not.toHaveBeenCalled();
  });

  it("refuses a volumetric grid with the shared message", async () => {
    mount("density.cube");
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("error");
    expect(root.textContent).toContain("density.cube is a volumetric grid");
    expect(loadFile).not.toHaveBeenCalled();
  });

  it("hands a data.* file that is not LAMMPS back to the host, loading nothing", async () => {
    const onForeignFile = vi.fn();
    mount("tables/data.csv", undefined, { payload: "a,b\n1,2\n", onForeignFile });
    await waitFor(() => expect(onForeignFile).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("megane-doc-root").getAttribute("data-state")).toBe("loading");
    expect(loadFile).not.toHaveBeenCalled();
    expect(loadXtc).not.toHaveBeenCalled();
  });

  it("hands LAMMPS's own log, log.lammps, back to the host (#958)", async () => {
    const onForeignFile = vi.fn();
    const log = "LAMMPS (2 Aug 2023)\nunits real\nread_data data.peptide\n  2004 atoms\n";
    mount("sims/log.lammps", undefined, { payload: log, onForeignFile });
    await waitFor(() => expect(onForeignFile).toHaveBeenCalledTimes(1));
    expect(loadFile).not.toHaveBeenCalled();
  });

  it.each([
    ["sims/data.peptide", "LAMMPS data\n\n3 atoms\n0 10 xlo xhi\n"],
    ["sims/dump.melt", "ITEM: TIMESTEP\n0\n"],
    ["sims/structure.lammps", "LAMMPS data\n\n3 atoms\n0 10 xlo xhi\n"],
  ])("opens the LAMMPS file %s as a structure", async (path, payload) => {
    const onForeignFile = vi.fn();
    mount(path, undefined, { payload, onForeignFile });
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(onForeignFile).not.toHaveBeenCalled();
    expect(loadFile).toHaveBeenCalledTimes(1);
    expect(loadFile.mock.calls[0][0].name).toBe(path.split("/").pop());
  });

  it("loads applied templates through the same local loader the file opened with", async () => {
    mount("data/1crn.pdb");
    await settledState();
    expect(useTemplateData).toHaveBeenCalledWith(local);
  });

  it("loads a file opened in the editor unless its node has parsed it", async () => {
    mount("data/1crn.pdb");
    await settledState();
    const { onUploadStructure } = MeganeViewer.mock.lastCall![0];
    const file = new File(["x"], "opened.xyz");
    onUploadStructure(file, { snapshot: {} });
    expect(loadFile).toHaveBeenCalledTimes(1); // the document's own
    onUploadStructure(file);
    expect(loadFile).toHaveBeenLastCalledWith(file);
  });

  it("loads a trajectory-only file through loadXtc", async () => {
    mount("run.xtc");
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(loadXtc).toHaveBeenCalledTimes(1);
    expect(loadXtc.mock.calls[0][0].name).toBe("run.xtc");
    expect(loadFile).not.toHaveBeenCalled();
  });

  it("appends the topology hint when a trajectory-only load fails", async () => {
    loadXtc.mockRejectedValue(new Error("No structure loaded."));
    mount("run.dcd");
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("error");
    expect(root.textContent).toContain(
      "No structure loaded. Open a structure file (PDB, GRO, etc.) first, or use the pipeline editor to wire a Load Structure node.",
    );
  });

  it("stringifies a non-Error trajectory failure before appending the hint", async () => {
    loadXtc.mockRejectedValue("boom");
    mount("traj.nc");
    const root = await settledState();
    expect(root.textContent).toContain("boom Open a structure file");
  });

  it("loads a .gro with its sibling .top from the same directory", async () => {
    const contentsGet = vi.fn(async () => ({ content: "[ system ]" }));
    mount("sims/water.gro", contentsGet);
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(contentsGet).toHaveBeenCalledWith("sims/water.top", { content: true, format: "text" });
    expect(loadFile).toHaveBeenCalledTimes(1);
    const [file, top] = loadFile.mock.calls[0];
    expect(file.name).toBe("water.gro");
    expect(top?.name).toBe("water.top");
    expect(top?.size).toBe("[ system ]".length);
  });

  it("looks up the sibling .top at the root when the .gro has no directory", async () => {
    const contentsGet = vi.fn(async () => ({ content: "" }));
    mount("water.gro", contentsGet);
    await settledState();
    expect(contentsGet).toHaveBeenCalledWith("water.top", { content: true, format: "text" });
    // Empty content → no topology file passed.
    expect(loadFile.mock.calls[0][1]).toBeUndefined();
  });

  it("proceeds without topology when the sibling .top is missing", async () => {
    const contentsGet = vi.fn(async () => {
      throw new Error("404");
    });
    mount("box.gro", contentsGet);
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(loadFile.mock.calls[0][1]).toBeUndefined();
  });

  it("reads the document's raw bytes from the server, not from the document model", async () => {
    const { request } = mount("sims/1crn.pdb");
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(request.mock.calls[0][0]).toBe("/files/sims/1crn.pdb");
    const [file] = loadFile.mock.calls[0];
    expect(file.name).toBe("1crn.pdb");
    expect(await textOf(file)).toBe("payload");
  });

  it("does not probe for a .top next to non-.gro structures", async () => {
    const contentsGet = vi.fn(async () => ({ content: "x" }));
    mount("1crn.pdb", contentsGet);
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(contentsGet).not.toHaveBeenCalled();
    expect(loadFile.mock.calls[0][1]).toBeUndefined();
  });

  it("hands a large file to the viewer head and tail first, then whole", async () => {
    const big = "A".repeat(80) + "B".repeat(40) + "C".repeat(40);
    // A multi-frame XYZ takes the shared (here byte-sized) pieces.
    mount("runs/movie.xyz", undefined, { payload: big });
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(loadFile).not.toHaveBeenCalled();
    expect(loadFileProgressive).toHaveBeenCalledTimes(1);
    const [pf] = loadFileProgressive.mock.calls[0] as unknown as [
      { name: string; size: number; head: Uint8Array; tail: Uint8Array; file: Promise<File> },
    ];
    expect(pf.name).toBe("movie.xyz");
    expect(pf.size).toBe(big.length);
    expect(new TextDecoder().decode(pf.head)).toBe("A".repeat(64));
    expect(new TextDecoder().decode(pf.tail)).toBe("C".repeat(32));
    expect(await textOf(await pf.file)).toBe(big);
  });

  it("waits for the whole of a large trajectory-only file before loadXtc", async () => {
    const big = "x".repeat(200);
    mount("long.xtc", undefined, { payload: big });
    const root = await settledState();
    expect(root.getAttribute("data-state")).toBe("ready");
    expect(loadFileProgressive).not.toHaveBeenCalled();
    expect(await textOf(loadXtc.mock.calls[0][0])).toBe(big);
  });

  it("checks a large file's head for a foreign LAMMPS-prefixed name", async () => {
    const onForeignFile = vi.fn();
    mount("data.big.json", undefined, { payload: '{"a": ' + "1".repeat(200) + "}", onForeignFile });
    await waitFor(() => expect(onForeignFile).toHaveBeenCalledTimes(1));
    expect(loadFileProgressive).not.toHaveBeenCalled();
  });
});
