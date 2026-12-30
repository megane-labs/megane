/**
 * Large files opened through `openFile`: the first frame is shown from the
 * file's first bytes, then the parse worker indexes the file and the other
 * frames are decoded when they are needed. `useMeganeLocal` goes through the
 * same loads; its tests cover them with the hook's own state.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const parsers = vi.hoisted(() => ({
  parseStructureFile: vi.fn(),
  parseStructurePrefix: vi.fn(),
  indexStructureLazy: vi.fn(),
  decodeTrajectoryFrame0: vi.fn(),
  decodeTrajectoryFrame: vi.fn(),
  indexTrajectoryLazy: vi.fn(),
  disposeTrajectoryLazy: vi.fn(),
  parseTrajectoryByName: vi.fn(),
  mayHaveMoreFrames: vi.fn(),
}));

/** Files at least this big take the two-phase path. */
const LARGE = 10;

vi.mock("@/parsers/structure", () => ({
  parseStructureFile: parsers.parseStructureFile,
  parseStructurePrefix: parsers.parseStructurePrefix,
  indexStructureLazy: parsers.indexStructureLazy,
  shouldUseLazyStructure: (_kind: string, size: number) => size >= LARGE,
}));
vi.mock("@/parsers/xtc", () => ({
  decodeTrajectoryFrame0: parsers.decodeTrajectoryFrame0,
  decodeTrajectoryFrame: parsers.decodeTrajectoryFrame,
  indexTrajectoryLazy: parsers.indexTrajectoryLazy,
  disposeTrajectoryLazy: parsers.disposeTrajectoryLazy,
  shouldUseLazyTrajectory: (_kind: string, size: number) => size >= LARGE,
}));
vi.mock("@/parsers/trajectoryDispatch", () => ({
  parseTrajectoryByName: parsers.parseTrajectoryByName,
}));
vi.mock("@/parsers/frameSniff", () => ({ mayHaveMoreFrames: parsers.mayHaveMoreFrames }));

import { createPipelineStore } from "@/pipeline/store";
import { bondSearch } from "@/pipeline/distanceBonds";
import { applyStructureToPipeline, loadStructure } from "@/pipeline/openFile";
import type { StructureParseResult } from "@/parsers/structure";
import type { SerializedPipeline } from "@/pipeline/types";
import type { Snapshot, VectorChannel } from "@/types";

const large = (name: string) => new File(["x".repeat(LARGE)], name);
const small = (name: string) => new File(["x"], name);

function structure(nAtoms: number, vectorChannels: VectorChannel[] = []): StructureParseResult {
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
    vectorChannels,
  };
}

function wholeStructure(nAtoms: number, nExtraFrames: number): StructureParseResult {
  return {
    ...structure(nAtoms),
    frames: Array.from({ length: nExtraFrames }, (_, i) => ({
      frameId: i + 1,
      nAtoms,
      positions: new Float32Array(nAtoms * 3),
    })),
    meta: { nFrames: nExtraFrames + 1, timestepPs: 1, nAtoms },
  };
}

const force = (value: number): VectorChannel => ({
  name: "force",
  frames: [{ frame: 0, vectors: new Float32Array(9).fill(value) }],
});

/** An index of `nFrames` frames after frame 0, as `indexStructureLazy` gives it. */
function structureIndex(trajectoryId: number, nFrames: number, extra: object = {}) {
  return {
    handle: { trajectoryId, kind: "xyz", index: { nAtoms: 3, nFrames, ...extra } },
    frame0: structure(3),
  };
}

function trajectoryIndex(trajectoryId: number, nFrames: number, extra: object = {}) {
  return {
    trajectoryId,
    kind: "xtc",
    index: {
      nAtoms: 3,
      nFrames,
      timestepPs: 2,
      vectorChannelNames: [],
      heterogeneous: false,
      frameCells: false,
      box: null,
      ...extra,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

let store: ReturnType<typeof createPipelineStore>;
const state = () => store.getState();
const node = (type: string) => state().nodes.find((n) => n.type === type)!;
const params = (type: string) => node(type).data.params as Record<string, unknown>;
const shownStructure = () => state().nodeSnapshots[node("load_structure").id]?.snapshot;

/** A store whose graph holds a structure of 3 atoms from a small file. */
async function openSmallStructure() {
  const result = structure(3);
  parsers.parseStructureFile.mockResolvedValueOnce(result);
  await state().openFile(small("start.gro"));
  return result;
}

beforeEach(() => {
  for (const parser of Object.values(parsers)) parser.mockReset();
  parsers.mayHaveMoreFrames.mockResolvedValue(true);
  // Never answers: what these tests look at is which provider is attached.
  parsers.decodeTrajectoryFrame.mockReturnValue(new Promise<never>(() => {}));
  store = createPipelineStore();
});

describe("openFile with a large structure file", () => {
  it("shows frame 0, then streams the other frames, and resolves when they are in", async () => {
    const frame0 = structure(3);
    parsers.parseStructurePrefix.mockResolvedValue(frame0);
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const file = large("run.xyz");
    let opened = false;
    const opening = state()
      .openFile(file)
      .then(() => (opened = true));
    await settle();

    expect(shownStructure()).toBe(frame0.snapshot);
    expect(params("load_structure")).toMatchObject({ fileName: "run.xyz", hasTrajectory: false });
    expect(params("load_trajectory").source).toBe("file");
    expect(opened).toBe(false);

    index.resolve(structureIndex(1, 9));
    await opening;
    expect(parsers.indexStructureLazy).toHaveBeenCalledWith(file, "xyz");
    expect(state().structureProvider!.meta).toEqual({ nFrames: 10, timestepPs: 1, nAtoms: 3 });
    expect(params("load_structure").hasTrajectory).toBe(true);
    expect(params("load_trajectory")).toMatchObject({ source: "structure", fileName: "" });
    // Nothing holds the frames: frame 0 is the snapshot's own positions.
    expect(state().structureProvider!.getFrame(0)!.positions).toBe(frame0.snapshot.positions);
    expect(state().nodeSnapshots[node("load_structure").id].frames).toBeNull();
    expect(parsers.parseStructureFile).not.toHaveBeenCalled();
  });

  it("takes frame 0 from the index when the file's first bytes do not hold it", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(null);
    const indexed = structureIndex(1, 4);
    parsers.indexStructureLazy.mockResolvedValue(indexed);
    await state().openFile(large("run.xyz"));
    expect(shownStructure()).toBe(indexed.frame0.snapshot);
    expect(state().structureProvider!.meta.nFrames).toBe(5);
  });

  it("offers the vector channels of every frame", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const frame0 = structure(3, [force(1)]);
    parsers.indexStructureLazy.mockResolvedValue({
      ...structureIndex(1, 4, { vectorChannelNames: ["force"] }),
      frame0,
    });
    await state().openFile(large("run.traj"));
    const [channel] = state().embeddedVectorChannels!;
    expect(channel.name).toBe("force");
    expect(channel.frames).toHaveLength(5);
    expect(channel.frames[0]).toBe(frame0.vectorChannels[0].frames[0]);
  });

  it.each(["reaction.xyz", "deposition.lammpstrj", "poses.pdb"])(
    "parses a file whose frames differ in their atoms whole (%s)",
    async (name) => {
      const frame0 = structure(3);
      parsers.parseStructurePrefix.mockResolvedValue(frame0);
      parsers.indexStructureLazy.mockResolvedValue(structureIndex(4, 2, { heterogeneous: true }));
      const whole = wholeStructure(3, 2);
      parsers.parseStructureFile.mockResolvedValue(whole);
      await state().openFile(large(name));
      expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledWith(4);
      expect(state().structureFrames).toBe(whole.frames);
      expect(state().structureProvider).toBeNull();
      // The structure on screen stays, except a PDB's: it may have lacked bonds.
      expect(shownStructure()).toBe(name.endsWith(".pdb") ? whole.snapshot : frame0.snapshot);
    },
  );

  it("parses the file whole when the worker does not answer", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(null);
    parsers.indexStructureLazy.mockResolvedValue(null);
    const whole = wholeStructure(3, 2);
    parsers.parseStructureFile.mockResolvedValue(whole);
    await state().openFile(large("run.xyz"));
    expect(state().structureFrames).toBe(whole.frames);
  });

  it("parses a .traj that the index refuses whole, and reports any other refusal", async () => {
    const frame0 = structure(3);
    parsers.parseStructurePrefix.mockResolvedValue(frame0);
    parsers.indexStructureLazy.mockRejectedValue(new Error("cannot parse atom count at line 9"));
    const whole = wholeStructure(3, 2);
    parsers.parseStructureFile.mockResolvedValue(whole);
    await state().openFile(large("run.traj"));
    expect(state().structureFrames).toBe(whole.frames);
    expect(shownStructure()).toBe(frame0.snapshot);

    parsers.parseStructureFile.mockClear();
    await expect(state().openFile(large("run.xyz"))).rejects.toThrow(
      "cannot parse atom count at line 9",
    );
    expect(parsers.parseStructureFile).not.toHaveBeenCalled();
  });

  it("parses a file with one frame whole, without reading it in parts first", async () => {
    parsers.mayHaveMoreFrames.mockResolvedValue(false);
    parsers.parseStructureFile.mockResolvedValue(structure(3));
    const file = large("protein.pdb");
    await state().openFile(file);
    expect(parsers.mayHaveMoreFrames).toHaveBeenCalledWith(file, "pdb");
    expect(parsers.parseStructurePrefix).not.toHaveBeenCalled();
    expect(parsers.indexStructureLazy).not.toHaveBeenCalled();
    expect(shownStructure()!.nAtoms).toBe(3);

    // Not readable here: left to the parse worker, which reports it.
    parsers.mayHaveMoreFrames.mockRejectedValue(new Error("unreadable"));
    parsers.parseStructurePrefix.mockResolvedValue(null);
    parsers.indexStructureLazy.mockRejectedValue(new Error("the file could not be read"));
    await expect(state().openFile(file)).rejects.toThrow("the file could not be read");
  });

  it("leaves a file whose index finds no other frame at frame 0", async () => {
    // One frame after all: a PDB with a single MODEL.
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    parsers.indexStructureLazy.mockResolvedValue(structureIndex(6, 0));
    await state().openFile(large("one.pdb"));
    expect(shownStructure()!.nAtoms).toBe(3);
    expect(state().structureProvider).toBeNull();
    expect(params("load_structure").hasTrajectory).toBe(false);
    expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledWith(6);
  });

  it("streams only into the first loader", async () => {
    await openSmallStructure();
    const second = state().addNode("load_structure");
    const whole = wholeStructure(4, 6);
    parsers.parseStructureFile.mockResolvedValue(whole);
    await state().openFile(large("other.xyz"), { mode: "merge", targetNodeId: second });
    expect(parsers.parseStructurePrefix).not.toHaveBeenCalled();
    expect(state().nodeSnapshots[second].frames).toBe(whole.frames);
  });

  it("drops the attached trajectory once the file has frames of its own", async () => {
    await openSmallStructure();
    const frames = [{ frameId: 0, nAtoms: 3, positions: new Float32Array(9) }];
    state().setFileFrames(frames, { nFrames: 1, timestepPs: 1, nAtoms: 3 });
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const opening = state().openFile(large("run.xyz"));
    await settle();
    // With one frame on screen it still fits, as with a single-frame file.
    expect(state().fileFrames).toBe(frames);
    index.resolve(structureIndex(1, 4));
    await opening;
    expect(state().fileFrames).toBeNull();
  });

  it("keeps a trajectory attached while the frames were being indexed", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const opening = state().openFile(large("run.traj"));
    await settle();
    const frames = [{ frameId: 0, nAtoms: 3, positions: new Float32Array(9) }];
    parsers.parseTrajectoryByName.mockResolvedValue({
      frames,
      meta: { nFrames: 1, timestepPs: 1, nAtoms: 3 },
      vectorChannels: [force(2)],
    });
    await state().openFile(small("md.xtc"));

    index.resolve({
      ...structureIndex(1, 4, { vectorChannelNames: ["momenta"] }),
      frame0: structure(3),
    });
    await opening;
    expect(state().structureProvider).not.toBeNull(); // there to switch to
    expect(state().fileFrames).toBe(frames);
    expect(params("load_trajectory")).toMatchObject({
      source: "file",
      fileName: "md.xtc",
    });
    expect(state().embeddedVectorChannels!.map((c) => c.name)).toEqual(["force"]);
  });

  it("plays its own frames when an older trajectory's index comes in meanwhile", async () => {
    await openSmallStructure();
    parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
    const older = deferred<unknown>();
    parsers.indexTrajectoryLazy.mockReturnValue(older.promise);
    const openingOlder = state().openFile(large("old.xtc"));
    await settle();
    expect(state().fileFrames).toHaveLength(1); // its frame 0

    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const opening = state().openFile(large("run.xyz"));
    await settle();
    older.resolve(trajectoryIndex(1, 20));
    await openingOlder;
    // It fits the first frame, the only one there is of the new file so far.
    expect(state().fileProvider!.meta.nFrames).toBe(20);

    index.resolve(structureIndex(2, 4));
    await opening;
    expect(state().structureProvider!.meta.nFrames).toBe(5);
    expect(state().fileProvider).toBeNull();
    expect(params("load_trajectory").fileName).toBe("");
  });

  it("does not add the frames to what replaced the structure", async () => {
    const replacements: [string, () => void][] = [
      ["another document", () => state().reset()],
      ["another graph", () => state().deserialize({ version: 3, nodes: [], edges: [] })],
      ["a deleted loader", () => state().removeNode(node("load_structure").id)],
    ];
    for (const [what, replace] of replacements) {
      store = createPipelineStore();
      parsers.disposeTrajectoryLazy.mockClear();
      parsers.parseStructurePrefix.mockResolvedValue(structure(3));
      const index = deferred<unknown>();
      parsers.indexStructureLazy.mockReturnValue(index.promise);
      const opening = state().openFile(large("run.xyz"));
      await settle();
      replace();
      index.resolve(structureIndex(8, 4));
      await opening;
      expect(state().structureProvider, what).toBeNull();
      expect(parsers.disposeTrajectoryLazy, what).toHaveBeenCalledWith(8);
    }
  });

  it("follows the structure into the loader an edited graph moved it to", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const opening = state().openFile(large("run.xyz"));
    await settle();
    state().applyGeneratedPipeline({
      version: 3,
      nodes: [
        {
          id: "renamed",
          type: "load_structure",
          position: { x: 0, y: 0 },
          fileName: null,
          hasTrajectory: false,
          hasCell: false,
        },
      ],
      edges: [],
    } as unknown as SerializedPipeline);
    index.resolve(structureIndex(1, 4));
    await opening;
    expect(state().structureProvider!.meta.nFrames).toBe(5);
    expect(node("load_structure").id).toBe("renamed");
    expect(params("load_structure").hasTrajectory).toBe(true);
  });

  it("tells a host when the first frame is up, and the node of a failure after it", async () => {
    const seen: string[] = [];
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const load = loadStructure(store, large("run.xyz"), {
      onShown: (result, loaderId) => {
        seen.push(`shown ${result.snapshot.nAtoms} in ${loaderId === node("load_structure").id}`);
      },
      onStreaming: (meta) => seen.push(`streaming ${meta.nFrames}`),
    });
    await load.shown;
    expect(seen).toEqual(["shown 3 in true"]);
    index.reject(new Error("cannot parse atom count at line 9"));
    await expect(load.done).rejects.toThrow("line 9");
    expect(state().nodeParseErrors).toEqual({
      [node("load_structure").id]: "Failed to parse file: cannot parse atom count at line 9",
    });

    parsers.indexStructureLazy.mockResolvedValue(structureIndex(2, 4));
    await loadStructure(store, large("run.xyz"), {
      onStreaming: (meta) => seen.push(`streaming ${meta.nFrames}`),
    }).done;
    expect(seen.at(-1)).toBe("streaming 5");
    expect(state().nodeParseErrors).toEqual({});
  });
});

describe("openFile with a large file and bonds that depend on the frame", () => {
  const bondParams = { bondSource: "distance", bondScale: 1.5 } as const;

  /** Has the graph bond by distance, and gives the search in `snapshot`. */
  function bondByDistance(snapshot: Snapshot) {
    state().updateNodeParams(node("add_bond").id, bondParams);
    return bondSearch(snapshot, bondParams);
  }

  it("has them found where a structure's frames are decoded", async () => {
    const frame0 = structure(3);
    parsers.parseStructurePrefix.mockResolvedValue(frame0);
    parsers.indexStructureLazy.mockResolvedValue(structureIndex(1, 9));
    const search = bondByDistance(frame0.snapshot);
    await state().openFile(large("run.xyz"));
    expect(parsers.decodeTrajectoryFrame.mock.calls[0]).toEqual([1, 0, search]);
  });

  it("has them found where a trajectory's frames are decoded, frame 0 included", async () => {
    const { snapshot } = await openSmallStructure();
    const search = bondByDistance(snapshot);
    parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
    parsers.indexTrajectoryLazy.mockResolvedValue(trajectoryIndex(2, 200));
    const file = large("run.xtc");
    await state().openFile(file);
    expect(parsers.decodeTrajectoryFrame0).toHaveBeenCalledWith(file, "xtc", 3, search);
    expect(parsers.decodeTrajectoryFrame.mock.calls[0]).toEqual([2, 1, search]);
  });
});

describe("openFile with a large trajectory", () => {
  it("shows frame 0, then streams the frames, and resolves when they are in", async () => {
    await openSmallStructure();
    const positions = new Float32Array(9).fill(1);
    parsers.decodeTrajectoryFrame0.mockResolvedValue(positions);
    const index = deferred<unknown>();
    parsers.indexTrajectoryLazy.mockReturnValue(index.promise);
    const file = large("run.xtc");
    const opening = state().openFile(file);
    await settle();
    expect(state().fileFrames).toEqual([{ frameId: 0, nAtoms: 3, positions }]);
    expect(params("load_trajectory")).toMatchObject({ fileName: "run.xtc", source: "file" });

    index.resolve(trajectoryIndex(1, 200));
    await opening;
    expect(parsers.indexTrajectoryLazy).toHaveBeenCalledWith(file, "xtc", 3);
    expect(state().fileProvider!.meta).toEqual({ nFrames: 200, timestepPs: 2, nAtoms: 3 });
    expect(state().fileProvider!.getFrame(0)!.positions).toBe(positions);
    expect(state().fileFrames).toBeNull();
    expect(parsers.parseTrajectoryByName).not.toHaveBeenCalled();
  });

  it("offers the file's vector channels in place of the structure's", async () => {
    parsers.parseStructureFile.mockResolvedValueOnce(structure(3, [force(1)]));
    await state().openFile(small("start.gro"));
    expect(state().embeddedVectorChannels).toHaveLength(1);

    parsers.indexTrajectoryLazy.mockResolvedValue(
      trajectoryIndex(1, 5, { vectorChannelNames: ["velocity"] }),
    );
    await state().openFile(large("run.nc"));
    expect(parsers.decodeTrajectoryFrame0).not.toHaveBeenCalled(); // its index is one header
    expect(state().embeddedVectorChannels!.map((c) => c.name)).toEqual(["velocity"]);

    parsers.indexTrajectoryLazy.mockResolvedValue(trajectoryIndex(2, 5));
    await state().openFile(large("run.dcd"));
    expect(state().embeddedVectorChannels).toBeNull();
  });

  it.each([
    ["the atoms vary", () => trajectoryIndex(5, 3, { heterogeneous: true })],
    ["the worker does not answer", () => null],
  ])("parses the file whole when %s", async (_why, index) => {
    const loaded = await openSmallStructure();
    parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
    parsers.indexTrajectoryLazy.mockResolvedValue(index());
    const frames = [{ frameId: 0, nAtoms: 3, positions: new Float32Array(9) }];
    parsers.parseTrajectoryByName.mockResolvedValue({
      frames,
      meta: { nFrames: 1, timestepPs: 1, nAtoms: 3 },
      vectorChannels: [],
    });
    const file = large("run.xtc");
    await state().openFile(file);
    // The elements are what a dump's type ids are mapped to.
    expect(parsers.parseTrajectoryByName).toHaveBeenCalledWith(file, 3, loaded.snapshot.elements);
    expect(state().fileFrames).toBe(frames);
    expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledTimes(index() ? 1 : 0);
  });

  it("reports what the index says of a file it cannot read, without parsing it whole", async () => {
    await openSmallStructure();
    parsers.decodeTrajectoryFrame0.mockResolvedValue(null);
    parsers.indexTrajectoryLazy.mockRejectedValue(new Error("XTC atom count (5) does not match"));
    await expect(state().openFile(large("run.xtc"))).rejects.toThrow("XTC atom count (5)");
    expect(parsers.parseTrajectoryByName).not.toHaveBeenCalled();
    expect(state().nodeParseErrors).toEqual({
      [node("load_trajectory").id]: "Failed to parse file: XTC atom count (5) does not match",
    });
  });

  it("takes what was wrong with it along when another structure is opened", async () => {
    await openSmallStructure();
    parsers.decodeTrajectoryFrame0.mockResolvedValue(null);
    const refused = new Error("not an XTC file");
    const openBad = () => {
      parsers.indexTrajectoryLazy.mockRejectedValueOnce(refused);
      return expect(state().openFile(large("bad.xtc"))).rejects.toThrow(refused);
    };
    for (const openAnother of [
      openSmallStructure,
      // Parsed by the host, one frame or a file that plays its own.
      () => applyStructureToPipeline(store, node("load_structure").id, structure(3), "a.gro"),
      () => applyStructureToPipeline(store, node("load_structure").id, wholeStructure(3, 2), "a"),
    ]) {
      await openBad();
      expect(Object.keys(state().nodeParseErrors)).toEqual([node("load_trajectory").id]);
      await openAnother();
      expect(state().nodeParseErrors).toEqual({});
    }

    // Of the structure that is open, it stays while the other frames come in.
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const opening = state().openFile(large("run.traj"));
    await settle();
    await openBad();
    parsers.parseStructureFile.mockResolvedValueOnce(wholeStructure(3, 4));
    index.resolve(structureIndex(1, 4, { heterogeneous: true }));
    await opening;
    expect(state().structureFrames).toHaveLength(4);
    expect(Object.keys(state().nodeParseErrors)).toEqual([node("load_trajectory").id]);

    // And while the one before it goes on playing: the node names the refused one.
    parsers.indexTrajectoryLazy.mockResolvedValueOnce(trajectoryIndex(9, 20));
    await state().openFile(large("run.xtc"));
    await openBad();
    await openSmallStructure();
    expect(state().fileProvider!.meta.nFrames).toBe(20);
    expect(Object.keys(state().nodeParseErrors)).toEqual([node("load_trajectory").id]);
  });

  it("goes with the structure it does not fit, and stays with one it does", async () => {
    for (const nAtoms of [4, 3]) {
      store = createPipelineStore();
      parsers.disposeTrajectoryLazy.mockClear();
      await openSmallStructure();
      parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
      const index = deferred<unknown>();
      parsers.indexTrajectoryLazy.mockReturnValue(index.promise);
      const opening = state().openFile(large("run.xtc"));
      await settle();
      parsers.parseStructureFile.mockResolvedValueOnce(structure(nAtoms));
      await state().openFile(small("other.gro"));
      index.resolve(trajectoryIndex(9, 20));
      await opening;
      const fits = nAtoms === 3;
      expect(state().fileProvider?.meta.nFrames).toBe(fits ? 20 : undefined);
      expect(parsers.disposeTrajectoryLazy).toHaveBeenCalledTimes(fits ? 0 : 1);
      expect(params("load_trajectory").fileName).toBe(fits ? "run.xtc" : "");
    }
  });
});

describe("openFile with a .megane.json whose files are large", () => {
  const position = { x: 0, y: 0 };
  const pipeline = {
    version: 3,
    nodes: [
      {
        id: "s1",
        type: "load_structure",
        position,
        fileName: "data/run.xyz",
        hasTrajectory: true,
        hasCell: false,
      },
      { id: "t1", type: "load_trajectory", position, fileName: "md.xtc", source: "structure" },
      { id: "b1", type: "add_bond", position, bondSource: "structure" },
    ],
    edges: [
      { source: "s1", target: "b1", sourceHandle: "particle", targetHandle: "particle" },
      { source: "s1", target: "t1", sourceHandle: "particle", targetHandle: "particle" },
    ],
  } as unknown as SerializedPipeline;

  it("streams both files and keeps the settings the graph was saved with", async () => {
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    parsers.indexStructureLazy.mockResolvedValue(structureIndex(1, 4));
    parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
    parsers.indexTrajectoryLazy.mockResolvedValue(trajectoryIndex(2, 200));
    await state().openFile(new File([JSON.stringify(pipeline)], "saved.megane.json"), {
      companions: [large("run.xyz"), large("md.xtc")],
    });
    expect(state().structureProvider!.meta.nFrames).toBe(5);
    expect(state().fileProvider!.meta.nFrames).toBe(200);
    expect(params("load_structure")).toMatchObject({ fileName: "run.xyz", hasTrajectory: true });
    // An XYZ opened on its own gets distance bonds, and plays its own frames.
    expect(params("add_bond").bondSource).toBe("structure");
    expect(params("load_trajectory")).toMatchObject({ fileName: "md.xtc", source: "structure" });
  });

  it("reads the trajectory against the structure as it ends up", async () => {
    // The atoms vary, so the frame 0 that was shown gives way to the file
    // parsed whole.
    parsers.parseStructurePrefix.mockResolvedValue(structure(3));
    const index = deferred<unknown>();
    parsers.indexStructureLazy.mockReturnValue(index.promise);
    const whole = wholeStructure(3, 2);
    parsers.parseStructureFile.mockResolvedValue(whole);
    parsers.decodeTrajectoryFrame0.mockResolvedValue(new Float32Array(9));
    parsers.indexTrajectoryLazy.mockResolvedValue(trajectoryIndex(2, 200));
    const pdb = { ...pipeline.nodes[0], fileName: "run.pdb" };
    const saved = { ...pipeline, nodes: [pdb, ...pipeline.nodes.slice(1)] };
    const onStructuresShown = vi.fn();
    const opening = state().openFile(new File([JSON.stringify(saved)], "saved.megane.json"), {
      companions: [large("run.pdb"), large("md.xtc")],
      onStructuresShown,
    });
    await vi.waitFor(() => expect(onStructuresShown).toHaveBeenCalled());
    expect(parsers.decodeTrajectoryFrame0).not.toHaveBeenCalled();

    index.resolve(structureIndex(1, 4, { heterogeneous: true }));
    await opening;
    expect(shownStructure()).toBe(whole.snapshot);
    expect(state().fileProvider!.meta.nFrames).toBe(200);
  });
});
