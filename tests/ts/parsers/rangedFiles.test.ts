// @vitest-environment node
/**
 * Files whose bytes stay with the host (`rangedFile`) through the whole parse
 * client: the real client and the real worker module, joined by a channel that
 * clones every message as a worker boundary does, on the real WASM module. A
 * ranged file must give what its bytes give when they are parsed in full, while
 * only the ranges a step needs are read.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import * as wasm from "../../../crates/megane-wasm/pkg";
import type { FrameIndex, ScannedKind } from "@/parsers/frameIndex";

type Listener = ((e: { data: unknown }) => void) | null;

/** Everything the client posted to the worker. */
const posted: { op: string; file?: unknown }[] = [];

/** `parse.worker.ts` itself, run on this thread behind cloned messages. */
vi.mock("@/parsers/parse.worker?worker", () => ({
  default: class {
    onmessage: Listener = null;
    private readonly scope = {
      onmessage: null as Listener,
      postMessage: (message: unknown, transfer: Transferable[] = []) => {
        const data = structuredClone(message, { transfer });
        queueMicrotask(() => this.onmessage?.({ data }));
      },
    };
    private readonly ready: Promise<unknown>;
    constructor() {
      vi.stubGlobal("self", this.scope);
      this.ready = import("@/parsers/parse.worker");
    }
    postMessage(message: { op: string }, transfer: Transferable[] = []) {
      posted.push(message);
      const data = structuredClone(message, { transfer });
      void this.ready.then(() => this.scope.onmessage?.({ data }));
    }
    terminate() {}
  },
}));
vi.stubGlobal("Worker", class {});

const { ensureInit, parseStructureCore, parseTrajectoryCore } = await import("@/parsers/parseCore");
const { RANGE_BLOCK_BYTES, rangedFile, readBlobText } = await import("@/parsers/fileBytes");
const { scanFrames } = await import("@/parsers/frameIndex");
const client = await import("@/parsers/parseClient");
const mainThread = await import("@/parsers/parseClientSync");

const ROOT = process.cwd();
const fixture = (name: string) => new Uint8Array(readFileSync(join(ROOT, "tests/fixtures", name)));
const enc = new TextEncoder();

/** `nFrames` frames of `nAtoms` atoms in a row, the row moving along x. */
function xyzText(nFrames: number, nAtoms: number): string {
  let out = "";
  for (let f = 0; f < nFrames; f++) {
    out += `${nAtoms}\nframe ${f}\n`;
    for (let a = 0; a < nAtoms; a++) out += `O ${(3 * a + f * 0.1).toFixed(3)} 0.000 0.000\n`;
  }
  return out;
}

/** `nModels` models of a water moving along x, its CONECT records after the last. */
function pdbText(nModels: number): string {
  let out = "CRYST1   20.000   20.000   20.000  90.00  90.00  90.00 P 1           1\n";
  for (let m = 0; m < nModels; m++) {
    out += `MODEL     ${String(m + 1).padStart(4)}\n`;
    ["O", "H", "H"].forEach((el, a) => {
      const x = (a * 0.9 + m * 0.05).toFixed(3).padStart(8);
      out += `HETATM${String(a + 1).padStart(5)}  ${el.padEnd(3)} HOH A   1    ${x}   0.000   0.000  1.00  0.00           ${el.padStart(2)}  \n`;
    });
    out += "ENDMDL\n";
  }
  return out + "CONECT    1    2    3\nEND\n";
}

/** A LAMMPS dump of 4 atoms with velocities whose box grows from frame to frame. */
function dumpText(nFrames: number): string {
  let out = "";
  for (let f = 0; f < nFrames; f++) {
    out += `ITEM: TIMESTEP\n${f * 10}\nITEM: NUMBER OF ATOMS\n4\n`;
    out += `ITEM: BOX BOUNDS pp pp pp\n0.0 ${10 + f}\n0.0 10.0\n0.0 10.0\n`;
    out += "ITEM: ATOMS id type x y z vx vy vz\n";
    for (let a = 4; a >= 1; a--) out += `${a} 1 ${a + f * 0.01} ${a * 2} 0.5 ${f} ${a} -1\n`;
  }
  return out;
}

/**
 * A ranged file over `bytes` and the ranges read from it. `indexed` makes its
 * holder build the frame index, as the VS Code extension host does.
 */
function held(bytes: Uint8Array, name: string, indexed = false) {
  const reads: [number, number][] = [];
  const holder = {
    failure: null as string | null,
    read: async (start: number, end: number): Promise<ArrayBuffer> => {
      if (holder.failure) throw new Error(holder.failure);
      reads.push([start, end]);
      return bytes.slice(start, end).buffer;
    },
  };
  const frames = (kind: ScannedKind): Promise<FrameIndex | null> =>
    scanFrames(wasm, kind, bytes.length, async (s, e) => bytes.slice(s, e).buffer);
  const file = rangedFile(name, bytes.length, {
    read: (start, end) => holder.read(start, end),
    ...(indexed && { frames }),
  });
  const bytesRead = () => reads.reduce((sum, [start, end]) => sum + end - start, 0);
  return { file, reads, holder, bytesRead };
}

/** Whether a lazy reader took a file. One it cannot read is for the full parse to report. */
const isTaken = (opening: Promise<unknown>): Promise<boolean> =>
  opening.then(
    (handle) => handle !== null,
    () => false,
  );

/** Longer than the first bytes read of a file, for the tests of what is read. */
const XTC = fixture("caffeine_water_vibration.xtc");
const XTC_ATOMS = 3024;

const TRAJECTORIES = {
  xtc: { name: "w.xtc", bytes: fixture("1crn_vibration.xtc"), nAtoms: 327 },
  dcd: { name: "w.dcd", bytes: fixture("water.dcd"), nAtoms: 3 },
  netcdf: { name: "w.nc", bytes: fixture("water.nc"), nAtoms: 3 },
  lammpstrj: { name: "w.lammpstrj", bytes: enc.encode(dumpText(12)), nAtoms: 4 },
} as const;

const STRUCTURES = {
  xyz: { name: "w.xyz", bytes: enc.encode(xyzText(12, 5)) },
  pdb: { name: "w.pdb", bytes: enc.encode(pdbText(12)) },
  traj: { name: "w.traj", bytes: fixture("cu_slab_opt.traj") },
} as const;

beforeAll(async () => {
  const file = join(ROOT, "crates/megane-wasm/pkg/megane_wasm_bg.wasm");
  await ensureInit(new WebAssembly.Module(readFileSync(file)));
});

afterEach(() => {
  // The bytes of a ranged file are not in it, so it must never be posted.
  for (const message of posted) expect(message.file).not.toBeInstanceOf(Blob);
  posted.length = 0;
});

describe("a ranged trajectory", () => {
  const kinds = Object.keys(TRAJECTORIES) as (keyof typeof TRAJECTORIES)[];

  it.each(kinds.flatMap((kind) => [false, true].map((indexed) => ({ kind, indexed }))))(
    "plays like the parsed file ($kind, indexed by its holder: $indexed)",
    async ({ kind, indexed }) => {
      const { name, bytes, nAtoms } = TRAJECTORIES[kind];
      const { file } = held(bytes, name, indexed);
      const text = kind === "lammpstrj" ? new TextDecoder().decode(bytes) : undefined;
      const eager = parseTrajectoryCore({ kind, bytes, text, expectedNAtoms: nAtoms });
      const { trajectoryId, index } = (await client.indexTrajectoryLazy(file, kind, nAtoms))!;
      expect(index.nFrames).toBe(eager.frames.length);
      expect(index.timestepPs).toBe(eager.meta.timestepPs);
      for (let f = 0; f < index.nFrames; f++) {
        const { positions, box, vectors } = await client.decodeTrajectoryFrame(trajectoryId, f);
        expect(positions).toEqual(eager.frames[f].positions);
        if (eager.frames[f].box) expect(box).toEqual(eager.frames[f].box);
        eager.vectorChannels.forEach((channel, c) => {
          const from = c * nAtoms * 3;
          expect(vectors.slice(from, from + nAtoms * 3)).toEqual(channel.frames[f].vectors);
        });
      }
      client.disposeTrajectoryLazy(trajectoryId);
    },
  );

  it("is not read to be indexed when its holder has the index", async () => {
    const { file, reads, bytesRead } = held(XTC, "w.xtc", true);
    const { trajectoryId, index } = (await client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS))!;
    expect(reads).toEqual([]);
    await client.decodeTrajectoryFrame(trajectoryId, 7);
    expect(bytesRead()).toBeLessThan(XTC.length / 2);
    client.disposeTrajectoryLazy(trajectoryId);
    expect(index.nFrames).toBeGreaterThan(10);
  });

  it("is read once, however often it plays", async () => {
    const { file, bytesRead } = held(XTC, "w.xtc", true);
    const { trajectoryId, index } = (await client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS))!;
    for (let pass = 0; pass < 2; pass++) {
      const frames = Array.from({ length: index.nFrames }, (_, f) => f);
      await Promise.all(frames.map((f) => client.decodeTrajectoryFrame(trajectoryId, f)));
      expect(bytesRead()).toBe(XTC.length);
    }
    client.disposeTrajectoryLazy(trajectoryId);
  });

  it("gives its first frame from its first bytes", async () => {
    const { file, bytesRead } = held(XTC, "w.xtc");
    const eager = parseTrajectoryCore({ kind: "xtc", bytes: XTC, expectedNAtoms: XTC_ATOMS });
    const frame0 = await client.decodeTrajectoryFrame0(file, "xtc", XTC_ATOMS);
    expect(frame0).toEqual(eager.frames[0].positions);
    expect(bytesRead()).toBe(RANGE_BLOCK_BYTES);
    expect(bytesRead()).toBeLessThan(XTC.length);
  });

  it("is parsed in full on request", async () => {
    const { bytes, nAtoms } = TRAJECTORIES.xtc;
    const { file, reads } = held(bytes, "w.xtc");
    const eager = parseTrajectoryCore({ kind: "xtc", bytes, expectedNAtoms: nAtoms });
    expect(await client.parseXTCFile(file, nAtoms)).toEqual(eager);
    expect(reads).toEqual([[0, bytes.length]]);
  });

  it("fails a frame it cannot read with its holder's reason, and only that one", async () => {
    const { file, holder } = held(XTC, "w.xtc", true);
    const { trajectoryId } = (await client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS))!;
    holder.failure = "w.xtc has changed on disk";
    await expect(client.decodeTrajectoryFrame(trajectoryId, 3)).rejects.toThrow(holder.failure);
    holder.failure = null;
    const { positions } = await client.decodeTrajectoryFrame(trajectoryId, 3);
    expect(positions).toHaveLength(XTC_ATOMS * 3);
    client.disposeTrajectoryLazy(trajectoryId);
  });

  it("fails the frames being read when it is closed", async () => {
    const { file, reads } = held(XTC, "w.xtc", true);
    const { trajectoryId } = (await client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS))!;
    const frame = client.decodeTrajectoryFrame(trajectoryId, 3);
    client.disposeTrajectoryLazy(trajectoryId);
    await expect(frame).rejects.toThrow("the file is no longer open");
    expect(reads).toEqual([]);
  });

  describe("from a slow holder", () => {
    /** The handle, and how many seconds it took to get it, when a range takes `delayS`. */
    async function openSlowly(delayS: number) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { file, holder } = held(XTC, "w.xtc");
        const { read } = holder;
        holder.read = async (start, end) => {
          await new Promise((resolve) => setTimeout(resolve, delayS * 1000));
          return read(start, end);
        };
        let handle: Awaited<ReturnType<typeof client.indexTrajectoryLazy>> | undefined;
        void client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS).then((got) => (handle = got));
        let seconds = 0;
        for (; handle === undefined; seconds += 15) await vi.advanceTimersByTimeAsync(15_000);
        return { handle, seconds };
      } finally {
        vi.useRealTimers();
      }
    }

    it("may take longer to open than a parse may take", async () => {
      const { handle, seconds } = await openSlowly(90);
      expect(seconds).toBeGreaterThan(120);
      expect(handle?.index.nFrames).toBeGreaterThan(10);
      client.disposeTrajectoryLazy(handle!.trajectoryId);
    });

    it("is given up when one range takes that long", async () => {
      expect(await openSlowly(150)).toEqual({ handle: null, seconds: 120 });
    });
  });

  it("is not opened when it cannot be read or belongs to another structure", async () => {
    const { file, holder } = held(XTC, "w.xtc");
    expect(await isTaken(client.indexTrajectoryLazy(file, "xtc", 5))).toBe(false);
    holder.failure = "gone";
    expect(await isTaken(client.indexTrajectoryLazy(file, "xtc", XTC_ATOMS))).toBe(false);
    const unindexed = rangedFile("w.xtc", XTC.length, {
      read: holder.read,
      frames: () => Promise.reject(new Error("gone")),
    });
    expect(await isTaken(client.indexTrajectoryLazy(unindexed, "xtc", XTC_ATOMS))).toBe(false);
  });
});

describe("a ranged structure file", () => {
  const kinds = Object.keys(STRUCTURES) as (keyof typeof STRUCTURES)[];

  it.each(kinds.flatMap((kind) => [false, true].map((indexed) => ({ kind, indexed }))))(
    "plays like the parsed file ($kind, indexed by its holder: $indexed)",
    async ({ kind, indexed }) => {
      const { name, bytes } = STRUCTURES[kind];
      const { file } = held(bytes, name, indexed);
      const eager = parseStructureCore({ ext: `.${kind}`, bytes });
      const { handle, frame0 } = (await client.indexStructureLazy(file, kind))!;
      expect(frame0.snapshot).toEqual(eager.snapshot);
      expect(frame0.labels).toEqual(eager.labels);
      // Both count the frames after the structure itself.
      expect(handle.index.nFrames).toBe(eager.frames.length);
      for (let f = 0; f < handle.index.nFrames; f++) {
        const { positions } = await client.decodeTrajectoryFrame(handle.trajectoryId, f);
        expect(positions).toEqual(eager.frames[f].positions);
      }
      client.disposeTrajectoryLazy(handle.trajectoryId);
    },
  );

  it.each(["xyz", "pdb"] as const)(
    "is read only for its first frame when its holder has the index (%s)",
    async (kind) => {
      const text = kind === "xyz" ? xyzText(400, 200) : pdbText(8000);
      const { file, bytesRead } = held(enc.encode(text), `w.${kind}`, true);
      expect(file.size).toBeGreaterThan(1024 * 1024);
      const { handle } = (await client.indexStructureLazy(file, kind))!;
      expect(bytesRead()).toBeLessThan(file.size / 2);
      client.disposeTrajectoryLazy(handle.trajectoryId);
    },
  );

  it.each(kinds)("gives its first frame from its first bytes (%s)", async (kind) => {
    const { name, bytes } = STRUCTURES[kind];
    const { file } = held(bytes, name);
    const eager = parseStructureCore({ ext: `.${kind}`, bytes });
    const frame0 = await client.parseStructurePrefix(file, kind);
    expect(frame0!.snapshot).toEqual(eager.snapshot);
  });

  it("reads on where the first bytes end inside its first frame, not from the start again", async () => {
    // 60,000 atoms: about 1.4 MB per frame, so the first MiB does not hold one.
    const { file, bytesRead, reads } = held(enc.encode(xyzText(3, 60000)), "big.xyz");
    const frame0 = await client.parseStructurePrefix(file, "xyz");
    expect(frame0!.snapshot.nAtoms).toBe(60000);
    expect(reads.length).toBeGreaterThan(1);
    expect(bytesRead()).toBe(2 * 1024 * 1024);
    expect(bytesRead()).toBeLessThan(file.size);
  });

  it("is not opened when it cannot be read", async () => {
    const { file, holder } = held(STRUCTURES.xyz.bytes, "w.xyz");
    holder.failure = "gone";
    expect(await isTaken(client.indexStructureLazy(file, "xyz"))).toBe(false);
    expect(await isTaken(client.parseStructurePrefix(file, "xyz"))).toBe(false);
    await expect(client.parseStructureFile(file)).rejects.toThrow("gone");
  });

  it("leaves the frames of others alone when it cannot be read", async () => {
    const other = (await client.indexTrajectoryLazy(held(XTC, "w.xtc").file, "xtc", XTC_ATOMS))!;
    const { file, holder } = held(STRUCTURES.xyz.bytes, "w.xyz");
    holder.failure = "gone";
    await expect(client.parseStructureFile(file)).rejects.toThrow("gone");
    await expect(client.parseXTCFile(file, XTC_ATOMS)).rejects.toThrow("gone");
    await expect(client.parseLammpstrjFile(file, XTC_ATOMS)).rejects.toThrow("gone");
    const { positions } = await client.decodeTrajectoryFrame(other.trajectoryId, 1);
    expect(positions).toHaveLength(3 * XTC_ATOMS);
    client.disposeTrajectoryLazy(other.trajectoryId);
  });

  it("is parsed in full, as bytes, on request", async () => {
    const bytes = fixture("1crn.pdb");
    const { file, reads } = held(bytes, "1crn.pdb");
    const eager = parseStructureCore({ ext: ".pdb", bytes });
    expect(await client.parseStructureFile(file)).toEqual(eager);
    expect(reads).toEqual([[0, bytes.length]]);
    expect(posted.map((message) => Object.keys(message)).flat()).not.toContain("file");
  });

  it("is read as text by range", async () => {
    const { file, reads } = held(enc.encode("HEADER\nATOM\nEND\n"), "a.pdb");
    expect(await readBlobText(file, 7, 11)).toBe("ATOM");
    expect(reads).toEqual([[7, 11]]);
    expect(await readBlobText(file)).toBe("HEADER\nATOM\nEND\n");
  });
});

describe("without a worker", () => {
  it("ranged files are parsed in full", async () => {
    const { xtc } = TRAJECTORIES;
    const trajectory = held(xtc.bytes, xtc.name);
    expect(await mainThread.parseXTCFile(trajectory.file, xtc.nAtoms)).toEqual(
      parseTrajectoryCore({ kind: "xtc", bytes: xtc.bytes, expectedNAtoms: xtc.nAtoms }),
    );
    for (const kind of ["xyz", "traj"] as const) {
      const { name, bytes } = STRUCTURES[kind];
      const structure = held(bytes, name);
      expect(await mainThread.parseStructureFile(structure.file)).toEqual(
        parseStructureCore({ ext: `.${kind}`, bytes }),
      );
      expect(structure.reads).toEqual([[0, bytes.length]]);
    }
  });
});
