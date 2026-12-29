// @vitest-environment node
/**
 * The file-backed lazy decoders for multi-frame text files
 * (`indexStructureFileCore` for XYZ / PDB, `indexDumpFileCore` and
 * `indexDumpStructureCore` for LAMMPS dumps) against the real WASM module: same
 * index, frame 0 and frames as the readers that hold the whole file, whatever
 * window the scan reads, while reading only the bytes each step needs.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  ensureInit,
  indexStructureCore,
  indexStructureFileCore,
  indexTrajectoryCore,
  indexDumpFileCore,
  indexDumpStructureCore,
  decodeLazyFrameCore,
  parseFrame0Core,
  parseStructureCore,
  parseTrajectoryCore,
  readAheadReader,
  type BlobRangeReader,
} from "@/parsers/parseCore";
import { TEXT_INDEX_WINDOW } from "@/parsers/frameIndex";

const ROOT = process.cwd();
const enc = new TextEncoder();

function recordingReader(bytes: Uint8Array) {
  const reads: [number, number][] = [];
  const read: BlobRangeReader = async (_blob, start, end) => {
    reads.push([start, end]);
    return bytes.slice(start, end).buffer;
  };
  return { read, reads };
}

/** A multi-frame XYZ of `nFrames` frames of a 3-atom water drifting along x. */
function xyzText(nFrames: number): string {
  let out = "";
  for (let f = 0; f < nFrames; f++) {
    out += `3\nframe ${f}\n`;
    out += `O ${(f * 0.1).toFixed(3)} 0.000 0.000\n`;
    out += `H ${(0.96 + f * 0.1).toFixed(3)} 0.000 0.000\n`;
    out += `H ${(f * 0.1).toFixed(3)} 0.960 0.000\n`;
  }
  return out;
}

/** A multi-MODEL PDB with shared CONECT records after the last model. */
function pdbText(nModels: number, between = ""): string {
  let out = "CRYST1   20.000   20.000   20.000  90.00  90.00  90.00 P 1           1\n";
  for (let m = 0; m < nModels; m++) {
    out += `MODEL     ${String(m + 1).padStart(4)}\n`;
    ["O", "H", "H"].forEach((el, a) => {
      const x = (a * 0.9 + m * 0.05).toFixed(3).padStart(8);
      out += `HETATM${String(a + 1).padStart(5)}  ${el.padEnd(3)} HOH A   1    ${x}   0.000   0.000  1.00  0.00           ${el.padStart(2)}  \n`;
    });
    out += "ENDMDL\n";
    if (m === 0) out += between;
  }
  return out + "CONECT    1    2    3\nEND\n";
}

/** A LAMMPS dump with velocities: `nFrames` frames of 4 atoms. */
function dumpText(nFrames: number): string {
  let out = "";
  for (let f = 0; f < nFrames; f++) {
    out += `ITEM: TIMESTEP\n${f * 10}\nITEM: NUMBER OF ATOMS\n4\n`;
    out += "ITEM: BOX BOUNDS pp pp pp\n-1.0 9.0\n0.0 10.0\n0.0 10.0\n";
    out += "ITEM: ATOMS id type x y z vx vy vz\n";
    for (let a = 4; a >= 1; a--) {
      out += `${a} 1 ${a + f * 0.01} ${a * 2} 0.5 ${f} ${a} -1\n`;
    }
  }
  return out;
}

/** What reading a file logs for the user to see, beside its result. */
async function withWarnings<T>(read: () => T | Promise<T>): Promise<[T, string[]]> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await read();
    return [result, warn.mock.calls.map(([line]) => String(line))];
  } finally {
    warn.mockRestore();
  }
}

/** `text` with one byte a letter, as old programs write it, after a UTF-8 byte-order mark. */
function latin1WithBom(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xef, 0xbb, 0xbf, ...Array.from(text, (c) => c.charCodeAt(0))]);
}

beforeAll(async () => {
  await ensureInit(
    new WebAssembly.Module(readFileSync(join(ROOT, "crates/megane-wasm/pkg/megane_wasm_bg.wasm"))),
  );
});

describe("indexStructureFileCore", () => {
  it.each(["xyz", "pdb"] as const)(
    "matches the in-memory %s decoder's index, frame 0 and frames",
    async (kind) => {
      const bytes = enc.encode(kind === "xyz" ? xyzText(12) : pdbText(12));
      const whole = indexStructureCore(bytes, kind);
      for (const window of [TEXT_INDEX_WINDOW, 64, 7]) {
        const { read } = recordingReader(bytes);
        const got = await indexStructureFileCore(new Blob([bytes]), kind, read, window);
        expect(got.index).toEqual(whole.index);
        expect(got.frame0.snapshot.positions).toEqual(whole.frame0.snapshot.positions);
        expect(got.frame0.snapshot.elements).toEqual(whole.frame0.snapshot.elements);
        expect(got.frame0.snapshot.bonds).toEqual(whole.frame0.snapshot.bonds);
        expect(got.frame0.snapshot.nFileBonds).toBe(whole.frame0.snapshot.nFileBonds);
        expect(got.frame0.snapshot.box).toEqual(whole.frame0.snapshot.box);
        for (const frame of [0, 5, whole.index.nFrames - 1]) {
          const a = await decodeLazyFrameCore(got.decoder, frame);
          const b = await decodeLazyFrameCore(whole.decoder, frame);
          expect(a.positions).toEqual(b.positions);
        }
        got.decoder.free();
      }
      whole.decoder.free();
    },
  );

  it("reads frame 0 and each later frame from just their bytes", async () => {
    const text = xyzText(20);
    const bytes = enc.encode(text);
    const { read, reads } = recordingReader(bytes);
    const { decoder } = await indexStructureFileCore(new Blob([bytes]), "xyz", read, 50);
    // The scan read the file in order, each window where the last complete line ended.
    const scan = reads.filter(([s, e]) => e - s <= 50);
    expect(scan[0][0]).toBe(0);
    expect(scan[scan.length - 1][1]).toBe(bytes.length);
    // Frame 0 came from the bytes before the second frame, not the whole file.
    const frame1At = text.indexOf("3\nframe 1");
    expect(reads).toContainEqual([0, frame1At]);
    reads.length = 0;
    const { positions } = await decodeLazyFrameCore(decoder, 2); // frame 3 of the file
    // One read from frame 3 on brings in the frames after it too…
    expect(reads).toEqual([[text.indexOf("3\nframe 3"), bytes.length]]);
    expect(positions[0]).toBeCloseTo(0.3);
    // …so the next frames need no read of their own.
    const next = await decodeLazyFrameCore(decoder, 3);
    expect(next.positions[0]).toBeCloseTo(0.4);
    expect(reads).toHaveLength(1);
    await expect(decoder.decodeFrame(19)).rejects.toThrow(/out of range/);
  });

  it("takes a PDB's trailing records into model 0", async () => {
    const bytes = enc.encode(pdbText(3));
    const { frame0, index } = await indexStructureFileCore(new Blob([bytes]), "pdb");
    expect(index.nFrames).toBe(2);
    expect(frame0.snapshot.nFileBonds).toBe(2);
  });

  it("parses model 0 from the whole file when records sit between models", async () => {
    const bytes = enc.encode(pdbText(3, "CONECT    2    3\n"));
    const got = await indexStructureFileCore(new Blob([bytes]), "pdb");
    // The in-memory decoder (it decodes frames itself, synchronously).
    expect("decode_frame" in got.decoder).toBe(true);
    expect(got.index.nFrames).toBe(2);
    got.decoder.free();
  });

  it.each([
    ["for good", xyzText(1) + xyzText(2).replaceAll("O ", "S ")],
    ["for one frame", xyzText(1) + xyzText(1).replace("O ", "S ") + xyzText(1)],
    ["by trading places", xyzText(1) + xyzText(1).replace(/(O .*\n)(H .*\n)/, "$2$1")],
  ])("reports an XYZ whose atoms change their element %s", async (_, text) => {
    expect(parseStructureCore({ ext: ".xyz", text }).meta?.variesTopology).toBe(true);
    const { index } = await indexStructureFileCore(new Blob([text]), "xyz");
    expect(index).toMatchObject({ nAtoms: 3, heterogeneous: true });
  });

  it.each([
    ["none", /ENDMDL\n/g],
    ["all but the last", /ENDMDL\n(?!MODEL)/],
  ])("keeps the last model of a PDB with ENDMDL records after %s", async (_, missing) => {
    const text = pdbText(4)
      .replace(missing, "")
      .replace(/CONECT.*\n/, "");
    const eager = parseStructureCore({ ext: ".pdb", text });
    expect(eager.frames).toHaveLength(3);
    for (const window of [TEXT_INDEX_WINDOW, 64]) {
      const file = new Blob([text]);
      const { decoder, index } = await indexStructureFileCore(file, "pdb", undefined, window);
      expect(index).toEqual({ nAtoms: 3, nFrames: 3, heterogeneous: false });
      for (let f = 0; f < 3; f++) {
        const { positions } = await decodeLazyFrameCore(decoder, f);
        expect(positions).toEqual(eager.frames[f].positions);
      }
    }
  });

  it("streams an XYZ whose last line is cut off", async () => {
    const text = xyzText(4).slice(0, -8); // ends in "H 0.300 0."
    const { index } = await indexStructureFileCore(new Blob([text]), "xyz");
    expect(index).toEqual({ nAtoms: 3, nFrames: 3, heterogeneous: false });
  });

  it("grows the window for a line longer than it", async () => {
    const bytes = enc.encode(xyzText(3).replace("frame 1", "frame 1 " + "x".repeat(300)));
    const { index } = await indexStructureFileCore(new Blob([bytes]), "xyz", undefined, 16);
    expect(index.nFrames).toBe(2);
  });

  it.each(["xyz", "pdb"] as const)(
    "reads a %s with a byte-order mark and a Latin-1 letter like the whole parse",
    async (kind) => {
      const text =
        kind === "xyz"
          ? xyzText(4).replace("frame 0", "300 \u00b0C").replace("frame 2", "\u00c5ngstrom")
          : pdbText(4, "REMARK   1 Universit\u00e4t\n");
      const bytes = latin1WithBom(text);
      const eager = parseStructureCore({ ext: `.${kind}`, text: new TextDecoder().decode(bytes) });
      for (const window of [TEXT_INDEX_WINDOW, 64, 7]) {
        const { read } = recordingReader(bytes);
        const got = await indexStructureFileCore(new Blob([bytes]), kind, read, window);
        expect(got.index.nFrames).toBe(3);
        expect(got.frame0.snapshot.positions).toEqual(eager.snapshot.positions);
        for (let f = 0; f < 3; f++) {
          const { positions } = await decodeLazyFrameCore(got.decoder, f);
          expect(positions).toEqual(eager.frames[f].positions);
        }
        got.decoder.free();
      }
    },
  );
});

/** Where a program that stopped early leaves the last frame of a dump. */
const CUTS: [string, (dump: string) => string][] = [
  ["in its atom lines", (dump) => dump.split("\n").slice(0, -2).join("\n") + "\n"],
  ["in the names of its columns", (dump) => dump.slice(0, dump.lastIndexOf(" vx"))],
  ["in its box", (dump) => dump.slice(0, dump.lastIndexOf("0.0 10.0"))],
  ["after its first line", (dump) => dump.slice(0, dump.lastIndexOf("20\n"))],
];

describe("indexDumpFileCore", () => {
  it("matches the in-memory dump decoder's index, frames and vectors", async () => {
    const bytes = enc.encode(dumpText(15));
    const whole = indexTrajectoryCore(bytes, "lammpstrj", 4);
    for (const window of [TEXT_INDEX_WINDOW, 100]) {
      const { read } = recordingReader(bytes);
      const { decoder, index } = await indexDumpFileCore(new Blob([bytes]), 4, read, window);
      expect(index).toEqual(whole.index);
      expect(index.vectorChannelNames).toEqual(["velocity"]);
      for (const frame of [0, 7, 14]) {
        const a = await decodeLazyFrameCore(decoder, frame);
        const b = await decodeLazyFrameCore(whole.decoder, frame);
        expect(a.positions).toEqual(b.positions);
        expect(a.vectors).toEqual(b.vectors);
        expect(a.vectors.length).toBe(12);
      }
    }
    whole.decoder.free();
  });

  it("reads a dump with a byte-order mark and a Latin-1 letter like the whole parse", async () => {
    const bytes = latin1WithBom(dumpText(3).replaceAll("vz\n", "vz \u00c5\n"));
    const text = new TextDecoder().decode(bytes);
    const eager = parseTrajectoryCore({ kind: "lammpstrj", text, expectedNAtoms: 4 });
    expect(eager.frames).toHaveLength(3);
    for (const window of [TEXT_INDEX_WINDOW, 100, 7]) {
      const { read } = recordingReader(bytes);
      const { decoder, index } = await indexDumpFileCore(new Blob([bytes]), 4, read, window);
      expect(index.nFrames).toBe(3);
      for (let f = 0; f < 3; f++) {
        const { positions } = await decodeLazyFrameCore(decoder, f);
        expect(positions).toEqual(eager.frames[f].positions);
      }
      decoder.free();
    }
  });

  it("rejects a dump whose atom count does not match the structure", async () => {
    const file = new Blob([enc.encode(dumpText(2))]);
    await expect(indexDumpFileCore(file, 9)).rejects.toThrow(/atom count \(4\)/);
  });

  it.each(CUTS)(
    "drops a last frame cut off %s and says so, as the eager parse does",
    async (_, cut) => {
      const text = cut(dumpText(3));
      const [eager, warnings] = await withWarnings(() =>
        parseTrajectoryCore({ kind: "lammpstrj", text, expectedNAtoms: 4 }),
      );
      expect(eager.frames).toHaveLength(2);
      expect(warnings).toEqual([expect.stringMatching(/Dropped the last frame \(frame 2\)/)]);
      const file = new Blob([text]);
      const [{ decoder, index }, streamed] = await withWarnings(() => indexDumpFileCore(file, 4));
      expect(streamed).toEqual(warnings);
      expect(index.nFrames).toBe(2);
      for (let f = 0; f < 2; f++) {
        expect((await decoder.decodeFrame(f)).positions).toEqual(eager.frames[f].positions);
      }
      await expect(decoder.decodeFrame(2)).rejects.toThrow(/out of range/);
    },
  );

  it("gives every frame its own box when the box changes, as the eager parse does", async () => {
    // Box 10 → 12 → 12: a constant atom count, so the dump stays lazy.
    let text = "";
    [10, 12, 12].forEach((edge, f) => {
      text += `ITEM: TIMESTEP\n${f}\nITEM: NUMBER OF ATOMS\n1\n`;
      text += `ITEM: BOX BOUNDS pp pp pp\n0 ${edge}\n0 ${edge}\n0 ${edge}\n`;
      text += `ITEM: ATOMS id type x y z\n1 1 ${f} 1 1\n`;
    });
    const bytes = enc.encode(text);
    const eager = parseTrajectoryCore({ kind: "lammpstrj", text, expectedNAtoms: 1 });
    expect(eager.frames.map((f) => f.box?.[0])).toEqual([10, 12, 12]);
    const file = await indexDumpFileCore(new Blob([bytes]), 1, recordingReader(bytes).read, 64);
    const memory = indexTrajectoryCore(bytes, "lammpstrj", 1);
    for (const { decoder, index } of [file, memory]) {
      expect(index.heterogeneous).toBe(false);
      expect(index.frameCells).toBe(true);
      expect(index.box?.[0]).toBe(10);
      for (let f = 0; f < 3; f++) {
        const got = await decodeLazyFrameCore(decoder, f);
        expect(got.positions).toEqual(eager.frames[f].positions);
        expect(got.box).toEqual(eager.frames[f].box);
      }
    }
    memory.decoder.free();
    // A constant box rides on no frame, in either path.
    const uniform = await indexDumpFileCore(new Blob([enc.encode(dumpText(2))]), 4);
    expect(uniform.index.frameCells).toBe(false);
    expect((await uniform.decoder.decodeFrame(1)).box).toBeUndefined();
  });

  it("reports a jagged dump as heterogeneous", async () => {
    const file = new Blob([readFileSync(join(ROOT, "tests/fixtures/hetero_atoms.lammpstrj"))]);
    const { index } = await indexDumpFileCore(file, 2);
    expect(index.heterogeneous).toBe(true);
  });
});

describe("indexDumpStructureCore", () => {
  const eagerParse = (text: string) => parseStructureCore({ ext: ".lammpstrj", text });

  it("gives the structure and the frames of the whole parse", async () => {
    const text = dumpText(6);
    const eager = eagerParse(text);
    for (const window of [TEXT_INDEX_WINDOW, 100]) {
      const { decoder, index, frame0 } = await indexDumpStructureCore(
        new Blob([text]),
        undefined,
        window,
      );
      expect(index).toEqual({ nAtoms: 4, nFrames: 5, heterogeneous: false });
      expect(frame0).toEqual({ ...eager, frames: [], meta: null });
      expect(frame0.snapshot.boxOrigin).toEqual(new Float32Array([-1, 0, 0]));
      for (const frame of [0, 4]) {
        const { positions, vectors, box } = await decodeLazyFrameCore(decoder, frame);
        expect(positions).toEqual(eager.frames[frame].positions);
        // A dump opened as a structure offers no velocities, whole or streamed.
        expect(vectors).toHaveLength(0);
        expect(box).toBeUndefined();
      }
      await expect(decoder.decodeFrame(5)).rejects.toThrow(/out of range/);
      decoder.free();
    }
  });

  it("gives every frame its own box when the box changes, as the whole parse does", async () => {
    const text = dumpText(3).replace("-1.0 9.0", "-1.0 7.0");
    const eager = eagerParse(text);
    expect(eager.frames.map((f) => f.box?.[0])).toEqual([10, 10]);
    const { decoder, index } = await indexDumpStructureCore(new Blob([text]));
    expect(index.heterogeneous).toBe(false);
    for (let f = 0; f < 2; f++) {
      expect((await decodeLazyFrameCore(decoder, f)).box).toEqual(eager.frames[f].box);
    }
  });

  it("reports atoms that change their number or their type", async () => {
    const fewer = new Blob([readFileSync(join(ROOT, "tests/fixtures/hetero_atoms.lammpstrj"))]);
    expect((await indexDumpStructureCore(fewer)).index.heterogeneous).toBe(true);
    const other = dumpText(1).replaceAll(" 1 ", " 2 ");
    for (const text of [dumpText(2) + other, dumpText(1) + other + dumpText(1)]) {
      expect(eagerParse(text).meta?.variesTopology).toBe(true);
      expect((await indexDumpStructureCore(new Blob([text]))).index.heterogeneous).toBe(true);
      // The atoms of a trajectory are those of its structure, whatever it says of them.
      expect((await indexDumpFileCore(new Blob([text]), 4)).index.heterogeneous).toBe(false);
    }
  });

  it("streams a dump that lists its atoms in another order in every frame", async () => {
    const lines = dumpText(2).replaceAll("4 1 ", "4 2 ").split("\n");
    // Frame 1's atoms run from 1 to 4 rather than from 4 to 1.
    const atoms = lines.splice(9 + 4 + 9, 4).reverse();
    const text = [...lines.slice(0, -1), ...atoms, ""].join("\n");
    const eager = eagerParse(text);
    const { decoder, index } = await indexDumpStructureCore(new Blob([text]));
    expect(index).toEqual({ nAtoms: 4, nFrames: 1, heterogeneous: false });
    const { positions } = await decodeLazyFrameCore(decoder, 0);
    expect(positions).toEqual(eager.frames[0].positions);
  });

  it.each(CUTS)(
    "drops a last frame cut off %s and says so, as the whole parse does",
    async (_, cut) => {
      const text = cut(dumpText(3));
      const [eager, warnings] = await withWarnings(() => eagerParse(text));
      expect(eager.frames).toHaveLength(1);
      const file = new Blob([text]);
      const [{ index }, streamed] = await withWarnings(() => indexDumpStructureCore(file));
      expect(streamed).toEqual(warnings);
      expect(index).toEqual({ nAtoms: 4, nFrames: 1, heterogeneous: false });
    },
  );

  it("parses the only frame of a dump once", async () => {
    const bytes = enc.encode(dumpText(1));
    const { read, reads } = recordingReader(bytes);
    const { index } = await indexDumpStructureCore(new Blob([bytes]), read);
    expect(index).toEqual({ nAtoms: 4, nFrames: 0, heterogeneous: false });
    const whole = [0, bytes.length];
    expect(reads).toEqual([whole, whole]); // to find its frames, and to parse the one
  });
});

describe("parseFrame0Core", () => {
  it.each([
    { kind: "xyz", text: xyzText(3), second: "3\nframe 1" },
    { kind: "pdb", text: pdbText(3), second: "MODEL        2" },
    { kind: "lammpstrj", text: dumpText(3), second: "ITEM: TIMESTEP\n10" },
  ] as const)("finds frame 0 in the first bytes of a file ($kind)", ({ kind, text, second }) => {
    const whole = parseStructureCore({ ext: `.${kind}`, text });
    const bytes = enc.encode(text);
    // The first bytes end inside a line of the second frame, the last begin inside one.
    const headLength = text.indexOf(second) + second.length - 1;
    const tailStart = kind === "pdb" ? bytes.length - 40 : bytes.length;
    const ends = Uint8Array.from([...bytes.slice(0, headLength), ...bytes.slice(tailStart)]);
    const frame0 = parseFrame0Core(ends, kind, headLength, bytes.length);
    expect(frame0).toEqual({ ...whole, frames: [], meta: null });
    // Bytes that end inside the first frame may not pass for a shorter one.
    const cut = bytes.slice(0, text.indexOf(second) - 10);
    expect(() => parseFrame0Core(cut, kind, cut.length, bytes.length)).toThrow();
  });

  it("takes the bytes of a whole file as they are", () => {
    const text = xyzText(1).trimEnd(); // its last line has no line break
    const frame0 = parseFrame0Core(enc.encode(text), "xyz");
    expect(frame0).toEqual(parseStructureCore({ ext: ".xyz", text }));
  });
});

/** What a read brought: how long it still is. */
const lengths = (buffers: ArrayBuffer[]) => buffers.map((buffer) => buffer.byteLength);

describe("readAheadReader", () => {
  const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
  const file = new Blob([bytes]);

  /** A reader of `file` with spans of 30 bytes, and what it read from it. */
  function reader() {
    const reads: [number, number][] = [];
    const buffers: ArrayBuffer[] = [];
    const read: BlobRangeReader = async (_blob, start, end) => {
      reads.push([start, end]);
      buffers.push(bytes.slice(start, end).buffer);
      return buffers.at(-1)!;
    };
    const r = readAheadReader(file, read, 30);
    const get = (start: number, end: number) => r(start, end, (got) => Array.from(got));
    return { get, reads, buffers };
  }

  it("serves ranges inside the last spans it read without reading again", async () => {
    const { get, reads, buffers } = reader();
    expect(await get(10, 12)).toEqual([10, 11]);
    expect(await get(20, 22)).toEqual([20, 21]);
    expect(reads).toEqual([[10, 40]]);
    await get(50, 52); // a second span…
    expect(await get(12, 14)).toEqual([12, 13]); // …the first is still held
    expect(reads).toEqual([
      [10, 40],
      [50, 80],
    ]);
    expect(lengths(buffers)).toEqual([30, 30]);
    await get(90, 95); // a third drops the oldest, and frees it
    expect(lengths(buffers)).toEqual([0, 30, 10]);
    expect(await get(10, 12)).toEqual([10, 11]);
    expect(reads).toHaveLength(4);
  });

  it("shares one read between requests made at once", async () => {
    const { get, reads } = reader();
    const got = await Promise.all([get(0, 5), get(5, 10), get(25, 30)]);
    expect(got.map((g) => g[0])).toEqual([0, 5, 25]);
    expect(reads).toEqual([[0, 30]]);
  });

  it("frees a span it drops once nobody waits for it any more", async () => {
    const { get, buffers } = reader();
    const got = await Promise.all([get(0, 2), get(3, 5), get(40, 42), get(70, 72), get(1, 3)]);
    expect(got).toEqual([
      [0, 1],
      [3, 4],
      [40, 41],
      [70, 71],
      [1, 2],
    ]);
    expect(lengths(buffers)).toEqual([0, 0, 30, 30]);
  });

  it("reads a range larger than a span on its own, and stops at the end", async () => {
    const { get, reads, buffers } = reader();
    expect(await get(0, 60)).toHaveLength(60);
    expect(await get(90, 100)).toHaveLength(10);
    expect(reads).toEqual([
      [0, 60],
      [90, 100],
    ]);
    expect(lengths(buffers)).toEqual([0, 10]);
  });

  it("forgets a span whose read failed", async () => {
    let fail = true;
    const read: BlobRangeReader = async (_b, s, e) => {
      if (fail) throw new Error("gone");
      return bytes.slice(s, e).buffer;
    };
    const r = readAheadReader(file, read, 30);
    const get = (start: number, end: number) => r(start, end, (got) => Array.from(got));
    await expect(Promise.all([get(0, 4), get(50, 54), get(80, 84)])).rejects.toThrow("gone");
    fail = false;
    expect(await get(0, 2)).toEqual([0, 1]);
  });
});
