/**
 * Distance bonds are searched for twice: the parse worker finds a structure's
 * with the Rust search and a frame's with the JavaScript one. Both must find the
 * same bonds in the same order, or the picture and the bond numbers would change
 * when playback starts.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { dirname, extname, join } from "path";
import { fileURLToPath } from "url";
import { defaultBondsCore, ensureInit, parseStructureCore } from "@/parsers/parseCore";
import { bondSearch, packBonds, searchBonds } from "@/pipeline/distanceBonds";
import type { Snapshot } from "@/types";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const FIXTURES = join(ROOT, "tests/fixtures");

beforeAll(async () => {
  await ensureInit(
    new WebAssembly.Module(readFileSync(join(ROOT, "crates/megane-wasm/pkg/megane_wasm_bg.wasm"))),
  );
});

/** Compare what the two searches find in `snapshot`, and return how many bonds that is. */
function expectSameBonds(snapshot: Snapshot): number {
  const search = bondSearch(snapshot);
  const frame = packBonds(searchBonds(snapshot.positions, search));
  // `defaultBondsCore` searches only where the parser found bonds of its own accord.
  const structure = defaultBondsCore({ ...snapshot, nBonds: 1, nFileBonds: 0 })!;
  expect(Array.from(structure.pairs)).toEqual(Array.from(frame.pairs));
  expect(structure.shifts && Array.from(structure.shifts)).toEqual(
    frame.shifts && Array.from(frame.shifts),
  );
  return frame.pairs.length / 2;
}

describe("the Rust and the JavaScript bond search", () => {
  const files = readdirSync(FIXTURES).filter((name) => /\.(gro|xyz|cif|vasp)$/.test(name));

  it.each(files)("find the same bonds in %s", (name) => {
    const text = readFileSync(join(FIXTURES, name), "utf8");
    const { snapshot } = parseStructureCore({ ext: extname(name), text });
    expectSameBonds(snapshot);
  });

  const cells: [string, number[] | null][] = [
    ["no cell", null],
    ["a cube", [16, 0, 0, 0, 16, 0, 0, 0, 16]],
    ["a cell thinner than a bond", [1.1, 0, 0, 0, 11, 0, 0, 0, 12]],
    ["a triclinic cell", [9, 0, 0, 3.8, 8.5, 0, -3.1, 2.7, 9.5]],
    ["a small, skewed cell", [3.9, 0, 0, 1.95, 3.4, 0, 1.95, 1.1, 3.2]],
    ["a left-handed cell", [0, 9, 0, 8, 0, 0, 0, 0, 10]],
  ];
  /** 300 atoms of seven elements, every fifth of them outside the cell. */
  function scattered(cell: number[] | null): Snapshot {
    const box = cell && Float32Array.from(cell);
    const spread = cell ?? [16, 0, 0, 0, 16, 0, 0, 0, 16];
    let state = 7;
    const next = () => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state / 0x80000000;
    };
    const nAtoms = 300;
    const positions = new Float32Array(nAtoms * 3);
    for (let i = 0; i < nAtoms; i++) {
      const f = [0, 1, 2].map(() => next() + (i % 5 === 0 ? Math.floor(next() * 5) - 2 : 0));
      for (let k = 0; k < 3; k++) {
        positions[i * 3 + k] = f[0] * spread[k] + f[1] * spread[k + 3] + f[2] * spread[k + 6];
      }
    }
    const elements = Uint8Array.from({ length: nAtoms }, (_, i) => [1, 6, 8, 1, 7, 55, 29][i % 7]);
    return { positions, elements, nAtoms, box } as Snapshot;
  }

  it.each(cells)("find the same bonds among scattered atoms: %s", (_, cell) => {
    expect(expectSameBonds(scattered(cell))).toBeGreaterThan(20);
  });

  // Two carbons and two caesiums a file puts next to each other, but far out (up
  // to 1e7 Å a position is good enough to measure by) or nowhere at all.
  it.each([
    [-9.9e6, 5],
    [1e8, 0],
    [1e30, 0],
    [Infinity, 0],
    [NaN, 0],
  ])("find the same bonds with four more atoms at %s Å", (far, nBonds) => {
    for (const cell of [null, cells[1][1]]) {
      const some = scattered(cell);
      const alone = expectSameBonds(some);
      const snapshot = {
        ...some,
        nAtoms: some.nAtoms + 4,
        positions: Float32Array.from([
          ...some.positions,
          ...[far, 1, 0, far, 2.5, 0, far, 1, 2.5, far, 2.5, 2.5],
        ]),
        elements: Uint8Array.from([...some.elements, 6, 6, 55, 55]),
      };
      if (cell === null) expect(expectSameBonds(snapshot)).toBe(alone + nBonds);
      else expect(expectSameBonds(snapshot)).toBeGreaterThanOrEqual(alone + nBonds);
    }
  });
});
