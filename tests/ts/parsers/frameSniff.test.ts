import { describe, it, expect } from "vitest";
import { SNIFF_BYTES, mayHaveMoreFrames } from "@/parsers/frameSniff";
import { fileFromBytes } from "@/parsers/fileBytes";
import type { FileStructureKind } from "@/parsers/parseCore";

const ATOM = "ATOM      1  N   MET A   1      27.340  24.430   2.614  1.00  9.67           N";
const HETATM = "HETATM    1  O   HOH A   1      -0.125   0.451   0.232  1.00  0.00           O";

/** A File stand-in (jsdom's Blob has no `.text()`) that records what was read. */
function textFile(content: string) {
  const reads: [number, number][] = [];
  const file = {
    size: content.length,
    slice: (start = 0, end = content.length) => {
      reads.push([start, end]);
      return { text: async () => content.slice(start, end) };
    },
  } as unknown as Blob;
  return { file, reads };
}

const sniff = (content: string, kind: FileStructureKind) =>
  mayHaveMoreFrames(textFile(content).file, kind);

describe("mayHaveMoreFrames of a PDB", () => {
  it("is false for a single-model file (first coordinate record, no MODEL)", async () => {
    expect(await sniff(`CRYST1   10.000   10.000   10.000\n${ATOM}\n${ATOM}\n`, "pdb")).toBe(false);
    expect(await sniff(`${HETATM}\nEND\n`, "pdb")).toBe(false);
  });

  it("is true when a MODEL record precedes the first coordinate record", async () => {
    expect(await sniff(`REMARK x\nMODEL        1\n${ATOM}\nENDMDL\n`, "pdb")).toBe(true);
    // Bare "MODEL" and CRLF line endings, as the Rust parser accepts them.
    expect(await sniff(`MODEL\r\n${ATOM}\r\n`, "pdb")).toBe(true);
  });

  it("ignores MODEL records that only appear after the first model's atoms", async () => {
    // Not a valid multi-model layout; the first model is read without MODEL.
    expect(await sniff(`${ATOM}\nMODEL        2\n${ATOM}\n`, "pdb")).toBe(false);
  });

  it("does not mistake look-alike record names", async () => {
    expect(await sniff(`MODELS  bogus\n${ATOM}\n`, "pdb")).toBe(false);
    expect(await sniff(`REMARK MODEL 1\n${ATOM}\n`, "pdb")).toBe(false);
  });

  it("cannot rule models out when the head holds no coordinate record", async () => {
    expect(await sniff("HEADER    PROTEIN\nREMARK   2 RESOLUTION.\n", "pdb")).toBe(true);
    expect(await sniff("", "pdb")).toBe(true);
  });

  it("reads only the head of the file", async () => {
    const model = `MODEL        1\n${ATOM}\n`;
    const header = "REMARK\n".repeat(Math.ceil(SNIFF_BYTES / 7) + 1);
    const { file, reads } = textFile(`${ATOM}\n${header}${model}`);
    expect(await mayHaveMoreFrames(file, "pdb")).toBe(false);
    expect(reads).toEqual([[0, SNIFF_BYTES]]);
    // The MODEL record sits past the head, so it cannot be ruled out.
    expect(await sniff(`${header}${model}`, "pdb")).toBe(true);
  });
});

describe("mayHaveMoreFrames of an XYZ", () => {
  const lines = (n: number) =>
    Array.from({ length: n }, (_, i) => `O ${(i / 7).toFixed(5)} ${(i / 3).toFixed(5)} 0.00000\n`);
  const frame = (n: number) => `${n}\nLattice="9 0 0 0 9 0 0 0 9"\n${lines(n).join("")}`;

  it("is false when frame 0 takes up the whole file", async () => {
    expect(await sniff(frame(4), "xyz")).toBe(false);
    // Atom lines get longer along the file: longer than the ones in the head.
    expect(await sniff(frame(80_000), "xyz")).toBe(false);
    expect(await sniff(`\r\n${frame(50).replaceAll("\n", "\r\n")}\r\n\r\n`, "xyz")).toBe(false);
  });

  it("is true when there is room for another frame", async () => {
    expect(await sniff(frame(4) + frame(4), "xyz")).toBe(true);
    expect(await sniff(frame(80_000) + frame(80_000), "xyz")).toBe(true);
  });

  it("is true when the head does not tell the size of a frame", async () => {
    expect(await sniff("not an XYZ\n", "xyz")).toBe(true);
    expect(await sniff("5\na comment\nO 0 0", "xyz")).toBe(true);
  });
});

describe("mayHaveMoreFrames of a LAMMPS dump", () => {
  const atoms = Array.from({ length: 40 }, (_, i) => `${i + 1} 1 ${(i / 7).toFixed(5)} 0.5 0.5\n`);
  const header =
    "ITEM: TIMESTEP\n100\nITEM: NUMBER OF ATOMS\n40\n" +
    "ITEM: BOX BOUNDS pp pp pp\n0 9\n0 9\n0 9\nITEM: ATOMS id type x y z\n";
  const frame = header + atoms.join("");

  it("goes by the size of the first frame, whatever comes before its atoms", async () => {
    expect(await sniff(frame, "lammpstrj")).toBe(false);
    expect(await sniff(`ITEM: UNITS\nmetal\n${frame}`, "lammpstrj")).toBe(false);
    expect(await sniff(frame.replaceAll("\n", "\r\n"), "lammpstrj")).toBe(false);
    expect(await sniff(frame + frame, "lammpstrj")).toBe(true);
    expect(await sniff(header, "lammpstrj")).toBe(true);
  });
});

describe("mayHaveMoreFrames of a .traj", () => {
  const trajFile = (nItems: bigint, littleEndian: boolean) => {
    const bytes = new Uint8Array(48);
    new DataView(bytes.buffer).setBigInt64(32, nItems, littleEndian);
    return fileFromBytes(bytes, "run.traj");
  };

  it.each([true, false])("reads the header's frame count (little-endian: %s)", async (le) => {
    expect(await mayHaveMoreFrames(trajFile(1n, le), "traj")).toBe(false);
    expect(await mayHaveMoreFrames(trajFile(2n, le), "traj")).toBe(true);
    expect(await mayHaveMoreFrames(trajFile(256n, le), "traj")).toBe(true);
  });
});
