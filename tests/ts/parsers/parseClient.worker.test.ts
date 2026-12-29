/**
 * Unit tests for parseClient's Web Worker path.
 *
 * jsdom has no real Worker, so we install a fake Worker (both as the mocked
 * `?worker` import and as `globalThis.Worker`) that echoes a canned
 * response. This exercises getWorker / send / resolveWasmUrl / onmessage and
 * the error → tearDown → synchronous-fallback branch that the plain fallback
 * test cannot reach.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Frame0Request } from "@/parsers/parseMessages";

const { state, FakeWorker } = vi.hoisted(() => {
  const state = {
    mode: "ok" as "ok" | "err" | "fatal" | "crash" | "messageerror",
    lastReq: null as { id: number; op: string } | null,
    reqs: [] as { id: number; op: string; wasm?: unknown }[],
    created: 0,
    posted: 0,
    throwOnCreate: false,
    result: null as unknown,
    /** WASM heap size the fake worker stamps on ok responses, when set. */
    wasmBytes: undefined as number | undefined,
  };
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onmessageerror: (() => void) | null = null;
    constructor() {
      if (state.throwOnCreate) throw new Error("worker blocked");
      state.created++;
    }
    postMessage(req: { id: number; op: string }) {
      state.lastReq = req;
      state.reqs.push(req);
      state.posted++;
      queueMicrotask(() => {
        if (state.mode === "crash") {
          this.onerror?.();
        } else if (state.mode === "messageerror") {
          this.onmessageerror?.();
        } else if (state.mode === "fatal") {
          this.onmessage?.({
            data: { id: req.id, ok: false, op: req.op, error: "init failed", fatal: true },
          });
        } else if (state.mode === "ok") {
          this.onmessage?.({
            data: {
              id: req.id,
              ok: true,
              op: req.op,
              result: state.result ?? { tag: "worker" },
              wasmBytes: state.wasmBytes,
            },
          });
        } else {
          this.onmessage?.({ data: { id: req.id, ok: false, op: req.op, error: "boom" } });
        }
      });
    }
    terminate() {}
  }
  return { state, FakeWorker };
});

vi.mock("@/parsers/parse.worker?worker", () => ({ default: FakeWorker }));
vi.mock("@/parsers/parseClientSync", () => ({
  parseStructureFile: vi.fn(async () => ({ tag: "sync" })),
  parseStructureText: vi.fn(async () => ({ tag: "sync" })),
  parseXTCFile: vi.fn(async () => ({ tag: "sync" })),
  parseDCDFile: vi.fn(async () => ({ tag: "sync" })),
  parseLammpstrjFile: vi.fn(async () => ({ tag: "sync" })),
  parseNetCDFFile: vi.fn(async () => ({ tag: "sync" })),
  indexStructureLazy: vi.fn(async () => null),
}));

function fakeFile(name: string, size = 3): File {
  return {
    name,
    size,
    text: async () => "DATA\n",
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    slice: () => ({
      text: async () => "DATA\n",
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }),
  } as unknown as File;
}

// Fresh parseClient module (and its worker/workerBroken state) per test.
async function freshClient() {
  vi.resetModules();
  (globalThis as Record<string, unknown>).Worker = FakeWorker;
  return import("@/parsers/parseClient");
}

describe("parseClient worker path", () => {
  beforeEach(() => {
    state.mode = "ok";
    state.lastReq = null;
    state.reqs = [];
    state.created = 0;
    state.posted = 0;
    state.throwOnCreate = false;
    state.result = null;
    vi.clearAllMocks();
  });

  it("splits the labels a structure result carries as text", async () => {
    const client = await freshClient();
    state.result = { snapshot: {}, labels: null, labelsText: "HOH1\nHOH1\nNA2" };
    const out = (await client.parseStructureFile(fakeFile("x.pdb"))) as unknown as {
      labels: string[];
      labelsText?: string;
    };
    expect(out.labels).toEqual(["HOH1", "HOH1", "NA2"]);
    expect(out.labelsText).toBeUndefined();
  });

  it("splits the labels of an indexed structure's frame 0", async () => {
    const client = await freshClient();
    state.result = {
      index: { nFrames: 1 },
      frame0: { snapshot: {}, labels: null, labelsText: "A\nB" },
    };
    const out = (await client.parseStructureText("ATOM", "x.pdb")) as unknown as {
      frame0: { labels: string[] };
    };
    expect(out.frame0.labels).toEqual(["A", "B"]);
  });

  describe("bonds the worker found", () => {
    const pairs = new Uint32Array([0, 1]);
    const box = new Float32Array([9, 0, 0, 0, 9, 0, 0, 0, 9]);
    const elements = new Uint8Array([8, 1]);

    /** The client, and the bond module it keeps them in. */
    async function withBonds() {
      const client = await freshClient();
      return { client, ...(await import("@/pipeline/distanceBonds")) };
    }

    it("keeps those of a structure with its positions", async () => {
      const { client, bondSearch, findBonds } = await withBonds();
      const bonds = { pairs, shifts: null };
      const snapshot = { nAtoms: 2, elements, positions: new Float32Array(6), box };
      state.result = { snapshot, labels: null, bonds };
      const out = await client.parseStructureFile(fakeFile("x.gro"));
      expect("bonds" in out).toBe(false);
      expect(findBonds(snapshot.positions, bondSearch(snapshot))).toBe(bonds);

      const frame0 = { ...snapshot, positions: new Float32Array(6) };
      state.result = { index: { nFrames: 1 }, frame0: { snapshot: frame0, labels: null, bonds } };
      await client.indexStructureLazy(fakeFile("m.xyz"), "xyz");
      expect(findBonds(frame0.positions, bondSearch(frame0))).toBe(bonds);
    });

    it("asks for those of a decoded frame, and keeps them for the cell they were found in", async () => {
      const { client, bondSearch, findBonds } = await withBonds();
      const search = bondSearch({ elements, nAtoms: 2, box });
      const bonds = { pairs, shifts: new Int8Array(3) };
      const decode = async (own?: Float32Array, wanted = search) => {
        const positions = new Float32Array(6);
        state.result = { positions, vectors: new Float32Array(0), box: own, bonds };
        await client.decodeTrajectoryFrame(3, 5, wanted);
        return positions;
      };
      expect(findBonds(await decode(), search)).toBe(bonds);
      expect(state.lastReq).toMatchObject({ op: "decodeFrame", frame: 5, bondSearch: search });

      const own = box.slice();
      const positions = await decode(own);
      expect(findBonds(positions, { ...search, box: own })).toBe(bonds);
      expect(findBonds(positions, search)).not.toBe(bonds);

      // The worker keeps the search, so only another one is sent again.
      expect(state.lastReq).toMatchObject({ bondSearch: "same" });
      const other = { ...search, scale: 1.1 };
      expect(findBonds(await decode(undefined, other), other)).toBe(bonds);
      expect(state.lastReq).toMatchObject({ bondSearch: other });
    });

    it("asks for those of a trajectory's frame 0", async () => {
      const { client, bondSearch, findBonds } = await withBonds();
      const search = bondSearch({ elements, nAtoms: 2, box });
      const bonds = { pairs, shifts: null };
      state.result = { positions: new Float32Array(6), bonds };
      const positions = await client.decodeTrajectoryFrame0(fakeFile("t.xtc"), "xtc", 2, search);
      expect(state.lastReq).toMatchObject({ op: "trajectoryFrame0", bondSearch: search });
      expect(findBonds(positions!, search)).toBe(bonds);
    });

    it("asks for none without a search", async () => {
      const client = await freshClient();
      state.result = { positions: new Float32Array(6), vectors: new Float32Array(0) };
      await client.decodeTrajectoryFrame(3, 5);
      expect(state.lastReq).not.toHaveProperty("bondSearch");
      await client.decodeTrajectoryFrame0(fakeFile("t.xtc"), "xtc", 2);
      expect(state.lastReq).not.toHaveProperty("bondSearch");
    });
  });

  it("resolves a structure parse via the worker", async () => {
    const client = await freshClient();
    const out = await client.parseStructureFile(fakeFile("x.pdb"));
    expect(out).toEqual({ tag: "worker" });
    expect(state.lastReq?.op).toBe("structure");
  });

  it("posts a picked file as itself and a host-held file's bytes", async () => {
    const client = await freshClient();
    const { fileFromBytes } = await import("@/parsers/fileBytes");
    const picked = fakeFile("x.gro");
    await client.parseStructureFile(picked);
    const req1 = state.lastReq as unknown as { ext: string; file?: unknown; text?: unknown };
    expect(req1.ext).toBe(".gro");
    expect(req1.file).toBe(picked);
    expect(req1.text).toBeUndefined();

    await client.parseStructureFile(fileFromBytes(new Uint8Array([1, 2, 3]), "y.pdb"));
    const req2 = state.lastReq as unknown as { bytes?: ArrayBuffer; file?: unknown };
    expect(new Uint8Array(req2.bytes!)).toEqual(new Uint8Array([1, 2, 3]));
    expect(req2.file).toBeUndefined();
  });

  it("sends .traj bytes through the worker", async () => {
    const client = await freshClient();
    await client.parseStructureFile(fakeFile("m.traj"));
    expect(state.lastReq?.op).toBe("structure");
  });

  it("resolves each trajectory format via the worker", async () => {
    const client = await freshClient();
    expect(await client.parseXTCFile(fakeFile("t.xtc"), 4)).toEqual({ tag: "worker" });
    expect(await client.parseDCDFile(fakeFile("t.dcd"), 4)).toEqual({ tag: "worker" });
    expect(await client.parseNetCDFFile(fakeFile("t.nc"), 4)).toEqual({ tag: "worker" });
    expect(await client.parseLammpstrjFile(fakeFile("t.lammpstrj"), 4)).toEqual({ tag: "worker" });
  });

  it("parseStructureText resolves via the worker", async () => {
    const client = await freshClient();
    expect(await client.parseStructureText("ATOM", "x.pdb")).toEqual({ tag: "worker" });
  });

  it("falls back to sync when the worker returns an error", async () => {
    const client = await freshClient();
    const sync = await import("@/parsers/parseClientSync");
    state.mode = "err";
    const out = await client.parseStructureFile(fakeFile("x.pdb"));
    expect(out).toEqual({ tag: "sync" });
    expect(sync.parseStructureFile).toHaveBeenCalled();
  });

  it("falls back to sync for trajectories when the worker errors", async () => {
    const client = await freshClient();
    const sync = await import("@/parsers/parseClientSync");
    state.mode = "err";
    const out = await client.parseXTCFile(fakeFile("t.xtc"), 4);
    expect(out).toEqual({ tag: "sync" });
    expect(sync.parseXTCFile).toHaveBeenCalled();
  });

  describe("a request the worker rejects (a malformed file)", () => {
    it("rejects with a WorkerReplyError carrying the parser's message", async () => {
      const client = await freshClient();
      state.mode = "err";
      const err = await client.decodeTrajectoryFrame(0, 0).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(client.WorkerReplyError);
      expect((err as Error).message).toBe("boom");
    });

    it("keeps the worker for the next structure parse", async () => {
      const client = await freshClient();
      const sync = await import("@/parsers/parseClientSync");
      state.mode = "err";
      expect(await client.parseStructureFile(fakeFile("broken.pdb"))).toEqual({ tag: "sync" });
      expect(sync.parseStructureFile).toHaveBeenCalledTimes(1);

      state.mode = "ok";
      expect(await client.parseStructureFile(fakeFile("good.pdb"))).toEqual({ tag: "worker" });
      expect(sync.parseStructureFile).toHaveBeenCalledTimes(1);
      expect(state.created).toBe(1);
    });

    it("keeps the worker after a structure text or trajectory parse error", async () => {
      const client = await freshClient();
      state.mode = "err";
      expect(await client.parseStructureText("ATOM", "broken.pdb")).toEqual({ tag: "sync" });
      expect(await client.parseXTCFile(fakeFile("broken.xtc"), 4)).toEqual({ tag: "sync" });

      state.mode = "ok";
      expect(await client.parseStructureText("ATOM", "good.pdb")).toEqual({ tag: "worker" });
      expect(await client.parseXTCFile(fakeFile("good.xtc"), 4)).toEqual({ tag: "worker" });
      expect(state.created).toBe(1);
    });

    it("keeps lazily streamed trajectories decoding", async () => {
      const client = await freshClient();
      const handle = await client.indexTrajectoryLazy(fakeFile("t.xtc"), "xtc", 4);
      expect(handle).not.toBeNull();

      state.mode = "err";
      await client.parseStructureFile(fakeFile("broken.pdb"));

      state.mode = "ok";
      state.result = { positions: new Float32Array(12), vectors: new Float32Array(0) };
      const frame = await client.decodeTrajectoryFrame(handle!.trajectoryId, 1);
      expect(frame.positions).toHaveLength(12);
      expect(state.lastReq?.op).toBe("decodeFrame");
      expect(client.shouldUseLazyTrajectory("xtc", 64 * 1024 * 1024)).toBe(true);
    });
  });

  it("drops the worker after a fatal reply (its WASM module would not start)", async () => {
    const client = await freshClient();
    const sync = await import("@/parsers/parseClientSync");
    state.mode = "fatal";
    expect(await client.parseStructureFile(fakeFile("a.pdb"))).toEqual({ tag: "sync" });

    state.mode = "ok";
    expect(await client.parseStructureFile(fakeFile("b.pdb"))).toEqual({ tag: "sync" });
    expect(sync.parseStructureFile).toHaveBeenCalledTimes(2);
    expect(state.posted).toBe(1);
    expect(client.shouldUseLazyTrajectory("xtc", 64 * 1024 * 1024)).toBe(false);
  });

  it("drops the worker when a response cannot be read", async () => {
    const client = await freshClient();
    state.mode = "messageerror";
    expect(await client.parseStructureFile(fakeFile("a.pdb"))).toEqual({ tag: "sync" });

    state.mode = "ok";
    expect(await client.parseStructureFile(fakeFile("b.pdb"))).toEqual({ tag: "sync" });
    expect(state.posted).toBe(1);
  });

  it("builds a lazy XTC handle from the File, without reading it on the main thread", async () => {
    const client = await freshClient();
    const file = fakeFile("t.xtc");
    const res = await client.indexTrajectoryLazy(file, "xtc", 4);
    expect(state.lastReq?.op).toBe("indexTrajectoryFile");
    expect((state.lastReq as { file?: unknown }).file).toBe(file);
    expect(res?.kind).toBe("xtc");
    expect(typeof res?.trajectoryId).toBe("number");
  });

  it("builds a lazy LAMMPS-dump handle from the File itself", async () => {
    const client = await freshClient();
    const file = fakeFile("t.lammpstrj");
    const res = await client.indexTrajectoryLazy(file, "lammpstrj", 4);
    expect(state.lastReq).toMatchObject({ op: "indexTrajectoryFile", kind: "lammpstrj" });
    expect((state.lastReq as { file?: unknown }).file).toBe(file);
    expect(res?.kind).toBe("lammpstrj");
  });

  it("passes on what the worker says of a trajectory it cannot index", async () => {
    const client = await freshClient();
    state.mode = "err";
    await expect(client.indexTrajectoryLazy(fakeFile("t.xtc"), "xtc", 4)).rejects.toThrow("boom");
  });

  it("returns null (eager fallback) when the worker crashes while it indexes", async () => {
    state.mode = "crash";
    const client = await freshClient();
    expect(await client.indexTrajectoryLazy(fakeFile("t.xtc"), "xtc", 4)).toBeNull();
    const other = await freshClient();
    expect(await other.indexStructureLazy(fakeFile("m.xyz"), "xyz")).toBeNull();
  });

  it("decodes frame 0 from a bounded prefix via the worker", async () => {
    const client = await freshClient();
    await client.decodeTrajectoryFrame0(fakeFile("t.xtc"), "xtc", 4);
    expect(state.lastReq?.op).toBe("trajectoryFrame0");
  });

  it("reads no more of an XTC for frame 0 than a frame of its atoms can take", async () => {
    const client = await freshClient();
    const MiB = 1024 * 1024;
    const slice = vi.fn((_start: number, _end: number) => ({
      arrayBuffer: async () => new ArrayBuffer(8),
    }));
    const read = () => slice.mock.calls.splice(0).map(([, end]) => end);
    const file = { name: "t.xtc", size: 64 * MiB, slice } as unknown as File;
    await client.decodeTrajectoryFrame0(file, "xtc", 1000);
    expect(read()).toEqual([17024]);
    await client.decodeTrajectoryFrame0(file, "lammpstrj", 1000);
    expect(read()).toEqual([8 * MiB]);

    // What such a prefix does not hold is not there, so there is nothing to grow it for.
    state.mode = "err";
    expect(await client.decodeTrajectoryFrame0(file, "xtc", 1000)).toBeNull();
    expect(read()).toEqual([17024]);
    expect(await client.decodeTrajectoryFrame0(file, "xtc", 1_000_000)).toBeNull();
    expect(read()).toEqual([8 * MiB, 16_001_024]);
    expect(await client.decodeTrajectoryFrame0(file, "lammpstrj", 1000)).toBeNull();
    expect(read()).toEqual([8 * MiB, 16 * MiB, 32 * MiB, 64 * MiB]);
  });

  it("returns null when the frame-0 prefix decode errors and can't grow", async () => {
    const client = await freshClient();
    state.mode = "err";
    // size <= prefix so the read is already whole-file → no retry, straight to null.
    expect(await client.decodeTrajectoryFrame0(fakeFile("t.xtc", 3), "xtc", 4)).toBeNull();
  });

  it("builds a lazy structure handle (with frame 0) via the worker in one round-trip", async () => {
    const client = await freshClient();
    const file = fakeFile("m.xyz");
    const res = await client.indexStructureLazy(file, "xyz");
    expect(state.lastReq?.op).toBe("indexStructure");
    expect((state.lastReq as { file?: unknown; bytes?: unknown }).file).toBe(file);
    expect((state.lastReq as { bytes?: unknown }).bytes).toBeUndefined();
    expect(res?.handle.kind).toBe("xyz");
    expect(typeof res?.handle.trajectoryId).toBe("number");
  });

  it("passes on what the worker says of a structure file it cannot index", async () => {
    const client = await freshClient();
    state.mode = "err";
    await expect(client.indexStructureLazy(fakeFile("m.xyz"), "xyz")).rejects.toThrow("boom");
  });

  it("parses frame 0 from a prefix via the worker", async () => {
    const client = await freshClient();
    const out = await client.parseStructurePrefix(fakeFile("m.xyz", 3), "xyz");
    expect(out).toEqual({ tag: "worker" });
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const request = { op: "frame0", kind: "xyz", bytes, headLength: 3, totalSize: 3 };
    expect(state.lastReq).toMatchObject(request);
  });

  it("returns null when the prefix parse errors and the prefix can't grow", async () => {
    const client = await freshClient();
    state.mode = "err";
    // size <= prefix so isWholeFile is true → no retry, straight to null.
    expect(await client.parseStructurePrefix(fakeFile("m.xyz", 3), "xyz")).toBeNull();
  });

  it("reads the end of a large file too, for a PDB (CONECT) and a .traj (offset table)", async () => {
    const client = await freshClient();
    const MiB = 1024 * 1024;
    const slice = vi.fn((start: number, _end?: number) => ({
      arrayBuffer: async () => new Uint8Array(start === 0 ? [1, 1] : [2]).buffer,
    }));
    const file = { name: "big", size: 32 * MiB, slice } as unknown as File;
    const read = async (kind: "pdb" | "traj" | "xyz" | "lammpstrj") => {
      expect(await client.parseStructurePrefix(file, kind)).toEqual({ tag: "worker" });
      const { op, kind: sent, bytes, headLength, totalSize } = state.lastReq as Frame0Request;
      expect({ op, sent, headLength, totalSize }).toEqual({
        op: "frame0",
        sent: kind,
        headLength: 8 * MiB,
        totalSize: 32 * MiB,
      });
      return [slice.mock.calls.splice(0), Array.from(new Uint8Array(bytes))];
    };
    const head = [0, 8 * MiB];
    expect(await read("pdb")).toEqual([
      [head, [28 * MiB, undefined]],
      [1, 1, 2],
    ]);
    expect(await read("traj")).toEqual([
      [head, [31 * MiB, undefined]],
      [1, 1, 2],
    ]);
    expect(await read("xyz")).toEqual([[head], [1, 1]]);
    expect(await read("lammpstrj")).toEqual([[head], [1, 1]]);
  });

  it("parses frame 0 from the chunks of a host, which keeps them", async () => {
    const client = await freshClient();
    const head = new Uint8Array([1, 2, 3]);
    const tail = new Uint8Array([8, 9]).subarray(1);
    const parse = async (kind: "pdb" | "traj" | "xyz") => {
      expect(await client.parseStructureHead(head, tail, 100, kind)).toEqual({ tag: "worker" });
      const { op, bytes, headLength, totalSize } = state.lastReq as Frame0Request;
      expect({ op, headLength, totalSize }).toEqual({
        op: "frame0",
        headLength: 3,
        totalSize: 100,
      });
      expect(bytes).not.toBe(head.buffer);
      return Array.from(new Uint8Array(bytes));
    };
    expect(await parse("traj")).toEqual([1, 2, 3, 9]);
    expect(await parse("pdb")).toEqual([1, 2, 3, 9]);
    expect(await parse("xyz")).toEqual([1, 2, 3]);
    expect(head).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("indexes a .traj in the worker from the File itself", async () => {
    const client = await freshClient();
    state.result = { index: { nAtoms: 3, nFrames: 4, heterogeneous: false }, frame0: {} };
    const file = fakeFile("run.traj", 100);
    const res = await client.indexStructureLazy(file, "traj");
    expect(state.lastReq).toMatchObject({ op: "indexStructure", kind: "traj", file });
    expect(res?.handle).toMatchObject({ kind: "traj", index: { nFrames: 4 } });
  });

  it("parseStructureHead returns null when the chunks do not hold frame 0", async () => {
    const client = await freshClient();
    state.mode = "err";
    expect(
      await client.parseStructureHead(new Uint8Array(1), new Uint8Array(1), 50, "traj"),
    ).toBeNull();
  });

  it("prewarmParseWorker starts the worker with an init request carrying the WASM URL", async () => {
    const client = await freshClient();
    const url = `${location.origin}/assets/megane.wasm`;
    (globalThis as Record<string, unknown>).__MEGANE_WASM_URL__ = url;
    try {
      client.prewarmParseWorker();
      expect(state.created).toBe(1);
      // Same-origin: the worker fetches the URL itself, posted at once.
      expect(state.lastReq).toMatchObject({ op: "init", wasm: url });
      // The worker that compiled the module is the one the next parse uses.
      await client.parseStructureFile(fakeFile("a.pdb"));
      expect(state.created).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>).__MEGANE_WASM_URL__;
    }
  });

  it("prewarmParseWorker swallows a failed init", async () => {
    const client = await freshClient();
    state.mode = "err";
    expect(() => client.prewarmParseWorker()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(state.posted).toBe(1);
  });

  it("prewarmParseWorker leaves a worker that cannot be constructed to the next parse", async () => {
    const client = await freshClient();
    state.throwOnCreate = true;
    expect(() => client.prewarmParseWorker()).not.toThrow();
    expect(state.posted).toBe(0);
  });

  it("parserHeapBytes reports the heap size the worker last stamped", async () => {
    const client = await freshClient();
    expect(client.parserHeapBytes()).toBe(0);
    state.wasmBytes = 3 * 65536;
    await client.parseStructureFile(fakeFile("a.pdb"));
    expect(client.parserHeapBytes()).toBe(3 * 65536);
    // A response without a stamp leaves the last figure in place.
    state.wasmBytes = undefined;
    await client.parseStructureFile(fakeFile("b.pdb"));
    expect(client.parserHeapBytes()).toBe(3 * 65536);
  });

  it("parserHeapBytes drops the worker's heap once it crashes", async () => {
    const client = await freshClient();
    state.wasmBytes = 65536;
    await client.parseStructureFile(fakeFile("a.pdb"));
    state.mode = "crash";
    await client.parseStructureFile(fakeFile("b.pdb"));
    expect(client.parserHeapBytes()).toBe(0);
  });

  it("prewarmParseWorker does nothing once the worker has crashed", async () => {
    const client = await freshClient();
    state.mode = "crash";
    await client.parseStructureFile(fakeFile("a.pdb"));
    const posted = state.posted;
    client.prewarmParseWorker();
    expect(state.posted).toBe(posted);
  });

  it("gives up growing a prefix once the worker crashes, without starting another", async () => {
    const client = await freshClient();
    state.mode = "crash";
    // Large enough that the prefix could double several times.
    const big = fakeFile("big.xtc", 64 * 1024 * 1024);
    expect(await client.decodeTrajectoryFrame0(big, "xtc", 3)).toBeNull();
    expect(
      await client.parseStructurePrefix(fakeFile("big.xyz", 64 * 1024 * 1024), "xyz"),
    ).toBeNull();
    expect(state.created).toBe(1);
    expect(state.posted).toBe(1);
  });

  describe("a WASM URL on another origin (VS Code webview)", () => {
    const url = "https://res.example/media/megane_wasm_bg.wasm";
    const module = { tag: "compiled" } as unknown as WebAssembly.Module;

    function stubWasm(fetchImpl: () => Promise<unknown>, compile = vi.fn(async () => module)) {
      vi.stubGlobal("fetch", vi.fn(fetchImpl));
      vi.spyOn(WebAssembly, "compile").mockImplementation(compile);
      (globalThis as Record<string, unknown>).__MEGANE_WASM_URL__ = url;
      return compile;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      delete (globalThis as Record<string, unknown>).__MEGANE_WASM_URL__;
    });

    it("compiles the module on the page once and hands it to the worker, in order", async () => {
      const compile = stubWasm(async () => ({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      }));
      const client = await freshClient();
      client.prewarmParseWorker();
      // Nothing reaches the worker before the module is ready.
      expect(state.posted).toBe(0);
      const out = await client.parseStructureFile(fakeFile("a.pdb"));
      expect(out).toEqual({ tag: "worker" });
      await client.parseStructureFile(fakeFile("b.pdb"));
      expect(state.reqs.map((r) => r.op)).toEqual(["init", "structure", "structure"]);
      expect(state.reqs.every((r) => r.wasm === module)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(url);
      expect(compile).toHaveBeenCalledTimes(1);
    });

    it("queues requests without a WASM field behind the module too", async () => {
      stubWasm(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
      const client = await freshClient();
      client.prewarmParseWorker();
      client.disposeTrajectoryLazy(5);
      expect(state.posted).toBe(0);
      await new Promise((r) => setTimeout(r, 0));
      expect(state.reqs.map((r) => r.op)).toEqual(["init", "disposeTrajectory"]);
      expect(state.reqs[1].wasm).toBeUndefined();
    });

    it("falls back to the main thread when the module cannot be fetched", async () => {
      stubWasm(async () => ({
        ok: false,
        status: 404,
        arrayBuffer: async () => new ArrayBuffer(0),
      }));
      const client = await freshClient();
      expect(await client.parseStructureFile(fakeFile("a.pdb"))).toEqual({ tag: "sync" });
      expect(state.posted).toBe(0);
    });

    it("falls back to the main thread when the module does not compile", async () => {
      stubWasm(
        async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
        vi.fn(async () => {
          throw new Error("bad wasm");
        }),
      );
      const client = await freshClient();
      expect(await client.parseStructureFile(fakeFile("a.pdb"))).toEqual({ tag: "sync" });
      expect(state.posted).toBe(0);
    });
  });
});
