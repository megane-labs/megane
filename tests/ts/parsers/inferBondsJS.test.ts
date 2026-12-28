import { describe, it, expect } from "vitest";
import {
  inferBondsDistanceJS,
  inferDistanceBonds,
  DEFAULT_BOND_SCALE,
  bondRadiusTable,
  invalidBondRadii,
  isValidBondRadius,
  maxCells,
  planDistanceScan,
  resolveBondRadii,
  type DistanceBondOptions,
} from "@/parsers/inferBondsJS";
import {
  COVALENT_RADII,
  DEFAULT_COVALENT_RADIUS,
  DEFAULT_RADIUS,
  VDW_RADII,
  isMetal,
} from "@/constants";
import { invert3x3 } from "@/pipeline/executors/mathUtils";

describe("inferBondsDistanceJS", () => {
  it("returns empty array for 0 atoms", () => {
    const result = inferBondsDistanceJS(new Float32Array(0), new Uint8Array(0), 0);
    expect(result.length).toBe(0);
  });

  it("returns empty array for 1 atom", () => {
    const positions = new Float32Array([0, 0, 0]);
    const elements = new Uint8Array([6]); // carbon
    const result = inferBondsDistanceJS(positions, elements, 1);
    expect(result.length).toBe(0);
  });

  it("finds O-H bonds in a water molecule", () => {
    // Water: O at origin, H1 at ~0.96 Å, H2 at ~0.96 Å
    const angle = (104.5 / 2) * (Math.PI / 180);
    const oh = 0.96;
    const positions = new Float32Array([
      0,
      0,
      0, // O
      oh * Math.sin(angle),
      oh * Math.cos(angle),
      0, // H1
      -oh * Math.sin(angle),
      oh * Math.cos(angle),
      0, // H2
    ]);
    const elements = new Uint8Array([8, 1, 1]); // O, H, H

    const bonds = inferBondsDistanceJS(positions, elements, 3);

    // Should find at least 2 bonds (O-H1, O-H2)
    expect(bonds.length).toBeGreaterThanOrEqual(4); // 2 bonds × 2 indices each

    // Verify bond pairs exist (order: smaller index first)
    const bondPairs: [number, number][] = [];
    for (let i = 0; i < bonds.length; i += 2) {
      bondPairs.push([bonds[i], bonds[i + 1]]);
    }

    expect(bondPairs).toContainEqual([0, 1]); // O-H1
    expect(bondPairs).toContainEqual([0, 2]); // O-H2
  });

  it("does not bond atoms that are too far apart", () => {
    // Two carbons 10 Å apart — well beyond VDW threshold
    const positions = new Float32Array([0, 0, 0, 10, 0, 0]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2);
    expect(bonds.length).toBe(0);
  });

  it("does not bond atoms closer than MIN_BOND_DIST", () => {
    // Two atoms at 0.3 Å — below MIN_BOND_DIST (0.4)
    const positions = new Float32Array([0, 0, 0, 0.3, 0, 0]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2);
    expect(bonds.length).toBe(0);
  });

  it("handles multiple water molecules", () => {
    // 3 water molecules well separated
    const spacing = 5.0;
    const angle = (104.5 / 2) * (Math.PI / 180);
    const oh = 0.96;

    const positions = new Float32Array([
      // Molecule 1
      0,
      0,
      0,
      oh * Math.sin(angle),
      oh * Math.cos(angle),
      0,
      -oh * Math.sin(angle),
      oh * Math.cos(angle),
      0,
      // Molecule 2
      spacing,
      0,
      0,
      spacing + oh * Math.sin(angle),
      oh * Math.cos(angle),
      0,
      spacing - oh * Math.sin(angle),
      oh * Math.cos(angle),
      0,
      // Molecule 3
      0,
      spacing,
      0,
      oh * Math.sin(angle),
      spacing + oh * Math.cos(angle),
      0,
      -oh * Math.sin(angle),
      spacing + oh * Math.cos(angle),
      0,
    ]);
    const elements = new Uint8Array([8, 1, 1, 8, 1, 1, 8, 1, 1]);

    const bonds = inferBondsDistanceJS(positions, elements, 9);

    // Each water should have 2 O-H bonds = 6 total
    expect(bonds.length / 2).toBe(6);
  });

  it("exposes a default scale of 1.3", () => {
    expect(DEFAULT_BOND_SCALE).toBe(1.3);
  });

  it("tightening the threshold removes borderline bonds", () => {
    // Two carbons at 1.9 Å: bonded at the default 1.3 ((0.76+0.76)*1.3 = 1.98),
    // but not at a tighter 1.2 scale ((0.76+0.76)*1.2 = 1.82).
    const positions = new Float32Array([0, 0, 0, 1.9, 0, 0]);
    const elements = new Uint8Array([6, 6]);

    expect(inferBondsDistanceJS(positions, elements, 2, 1.3).length).toBe(2);
    expect(inferBondsDistanceJS(positions, elements, 2, 1.2).length).toBe(0);
  });

  it("loosening the threshold adds bonds beyond the default range", () => {
    // Two carbons at 2.3 Å: not bonded at 1.3 (threshold 1.98) but bonded at
    // a looser 1.6 scale ((0.76+0.76)*1.6 = 2.43).
    const positions = new Float32Array([0, 0, 0, 2.3, 0, 0]);
    const elements = new Uint8Array([6, 6]);

    expect(inferBondsDistanceJS(positions, elements, 2, 1.3).length).toBe(0);
    expect(inferBondsDistanceJS(positions, elements, 2, 1.6).length).toBe(2);
  });

  it("finds no bonds at an unusable scale", () => {
    const positions = new Float32Array([0, 0, 0, 1.5, 0, 0]);
    const elements = new Uint8Array([6, 6]);
    for (const scale of [0, -1.3, NaN, Infinity]) {
      expect(inferBondsDistanceJS(positions, elements, 2, scale).length, `scale ${scale}`).toBe(0);
    }
  });

  it("bonds carbon atoms at covalent-like distance", () => {
    // Two carbons at 1.5 Å — within the cutoff (0.76+0.76)*1.3 = 1.98
    const positions = new Float32Array([0, 0, 0, 1.5, 0, 0]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2);
    expect(bonds.length).toBe(2); // 1 bond pair
    expect(bonds[0]).toBe(0);
    expect(bonds[1]).toBe(1);
  });
});

/** Collect bonds as an unordered set of "a-b" keys (a < b). */
function bondSet(bonds: Uint32Array): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < bonds.length; i += 2) {
    const a = bonds[i];
    const b = bonds[i + 1];
    set.add(a < b ? `${a}-${b}` : `${b}-${a}`);
  }
  return set;
}

describe("inferBondsDistanceJS — periodic boundary conditions (Issue #558)", () => {
  // Orthorhombic 10 Å cube. min(|a|,|b|,|c|)/CELL_SIZE = 5 cells per axis,
  // so all axes have ≥ 2 cells and the cell-list (non-brute-force) path runs.
  const box10 = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

  it("detects a covalent bond that crosses a cell face (cell-list path)", () => {
    // Two carbons 1.0 Å apart straddling the x = 1 face: one at fractional 0.95
    // (x = 9.5), its partner at fractional 1.05 (x = 10.5, i.e. outside the home
    // cell — exactly what crystal symmetry expansion produces). Before the fix
    // the neighbor-cell shift disagreed with the unwrapped coordinate and the
    // bond was computed ~1 box too long, so no bond was emitted.
    const positions = new Float32Array([
      9.5,
      5,
      5, // C0  frac 0.95
      10.5,
      5,
      5, // C1  frac 1.05
    ]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2, DEFAULT_BOND_SCALE, box10);
    expect(bondSet(bonds)).toEqual(new Set(["0-1"]));
  });

  it("keeps a whole molecule bonded when its image straddles a face", () => {
    // Linear C3 chain (1.4 Å spacing) whose middle/last atoms poke past x = 1.
    // Expect the same two bonds as the identical chain placed wholly inside the
    // cell.
    const elements = new Uint8Array([6, 6, 6]);
    const straddling = new Float32Array([
      9.0,
      5,
      5, // frac 0.90
      10.4,
      5,
      5, // frac 1.04
      11.8,
      5,
      5, // frac 1.18
    ]);
    const inside = new Float32Array([4.0, 5, 5, 5.4, 5, 5, 6.8, 5, 5]);

    const straddleBonds = bondSet(
      inferBondsDistanceJS(straddling, elements, 3, DEFAULT_BOND_SCALE, box10),
    );
    const insideBonds = bondSet(
      inferBondsDistanceJS(inside, elements, 3, DEFAULT_BOND_SCALE, box10),
    );

    expect(straddleBonds).toEqual(new Set(["0-1", "1-2"]));
    expect(straddleBonds).toEqual(insideBonds);
  });

  it("bonds two atoms sitting near opposite faces via minimum image", () => {
    // Carbons at fractional 0.05 (x = 0.5) and 0.90 (x = 9.0): direct span 8.5 Å,
    // but the minimum-image distance across the x face is 1.5 Å < 1.98 Å.
    const positions = new Float32Array([0.5, 5, 5, 9.0, 5, 5]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2, DEFAULT_BOND_SCALE, box10);
    expect(bondSet(bonds)).toEqual(new Set(["0-1"]));
  });

  it("does not create spurious bonds across a face when atoms are far", () => {
    // Minimum-image separation is 2.5 Å (10 − 7.5), beyond the 1.98 Å threshold.
    const positions = new Float32Array([
      0.5,
      5,
      5, // frac 0.05
      8.0,
      5,
      5, // frac 0.80
    ]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2, DEFAULT_BOND_SCALE, box10);
    expect(bonds.length).toBe(0);
  });

  it("detects a face-crossing bond in a tiny box (brute-force branch)", () => {
    // 3 Å cube → floor(3/2) = 1 cell per axis (< 2), exercising the per-pair
    // minimum-image fallback rather than the cell-list path.
    const box3 = new Float32Array([3, 0, 0, 0, 3, 0, 0, 0, 3]);
    const positions = new Float32Array([
      2.7,
      1.5,
      1.5, // frac 0.90
      3.3,
      1.5,
      1.5, // frac 1.10 (0.6 Å away across the face)
    ]);
    const elements = new Uint8Array([6, 6]);

    const bonds = inferBondsDistanceJS(positions, elements, 2, DEFAULT_BOND_SCALE, box3);
    expect(bondSet(bonds)).toEqual(new Set(["0-1"]));
  });

  it("is idempotent for a molecule already inside the cell", () => {
    // A water molecule wholly inside a 20 Å box yields the same bonds with or
    // without the periodic box — the fix must not regress the common case.
    const angle = (104.5 / 2) * (Math.PI / 180);
    const oh = 0.96;
    const cx = 10;
    const positions = new Float32Array([
      cx,
      10,
      10,
      cx + oh * Math.sin(angle),
      10 + oh * Math.cos(angle),
      10,
      cx - oh * Math.sin(angle),
      10 + oh * Math.cos(angle),
      10,
    ]);
    const elements = new Uint8Array([8, 1, 1]);
    const box20 = new Float32Array([20, 0, 0, 0, 20, 0, 0, 0, 20]);

    const withBox = bondSet(
      inferBondsDistanceJS(positions, elements, 3, DEFAULT_BOND_SCALE, box20),
    );
    const withoutBox = bondSet(inferBondsDistanceJS(positions, elements, 3));

    expect(withBox).toEqual(new Set(["0-1", "0-2"]));
    expect(withBox).toEqual(withoutBox);
  });
});

describe("inferBondsDistanceJS — grid size stays bounded", () => {
  /** Jittered cubic carbon lattice 1.5 Å apart, deterministic. */
  function lattice(nSide: number): Float32Array {
    const out = new Float32Array(nSide * nSide * nSide * 3);
    let seed = 12345;
    const jitter = (): number => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return (((seed >>> 16) % 1000) / 1000) * 0.2 - 0.1;
    };
    let k = 0;
    for (let x = 0; x < nSide; x++)
      for (let y = 0; y < nSide; y++)
        for (let z = 0; z < nSide; z++) {
          out[k++] = x * 1.5 + jitter();
          out[k++] = y * 1.5 + jitter();
          out[k++] = z * 1.5 + jitter();
        }
    return out;
  }

  it("bounds the grid by the atom count", () => {
    expect(maxCells(0)).toBe(4096);
    expect(maxCells(1000)).toBe(12096);
  });

  it("finds the same bonds, in the same order, with one far-away atom", () => {
    // 9999 Å on every axis would be ~1.25e11 dense cells.
    const base = lattice(8);
    const n = base.length / 3;
    const expected = inferBondsDistanceJS(base, new Uint8Array(n).fill(6), n);
    expect(expected.length).toBeGreaterThan(n * 2);

    const withOutlier = new Float32Array(base.length + 3);
    withOutlier.set(base);
    withOutlier.set([9999, 9999, 9999], base.length);
    const elements = new Uint8Array(n + 1).fill(6);
    const got = inferBondsDistanceJS(withOutlier, elements, n + 1);
    expect(Array.from(got)).toEqual(Array.from(expected));
  });

  it("still bonds atoms that share a far-away cell", () => {
    const positions = new Float32Array([0, 0, 0, 5000, 0, 0, 5001.2, 0, 0, 1e30, -1e30, 1e30]);
    const bonds = inferBondsDistanceJS(positions, new Uint8Array([6, 6, 6, 6]), 4);
    expect(Array.from(bonds)).toEqual([1, 2]);
  });

  it("gets past a wide atom that has no usable position", () => {
    // Caesium looks for its own bonds; from out there no cell is one step on.
    const cube = new Float32Array([40, 0, 0, 0, 40, 0, 0, 0, 40]);
    const n = 12;
    const elements = new Uint8Array(n).fill(6);
    elements[n - 1] = 55;
    for (const far of [1e30, -3e38, Infinity, NaN]) {
      const positions = new Float32Array(n * 3);
      for (let i = 0; i < n - 1; i++) positions[i * 3] = i * 1.5;
      positions.fill(far, n * 3 - 3);
      for (const box of [null, cube]) {
        const bonds = inferBondsDistanceJS(positions, elements, n, 1.3, box);
        expect(bonds.length / 2, `${far} ${box ? "in a cell" : ""}`).toBe(n - 2);
      }
    }
  }, 5000);

  it("coarsens the cells of a huge, mostly empty periodic box", () => {
    // 4000 Å cube → 2000³ cells at 2 Å; the water must still bond across a face.
    const L = 4000;
    const box = new Float32Array([L, 0, 0, 0, L, 0, 0, 0, L]);
    const positions = new Float32Array([0.1, 0, 0, L - 0.8, 0, 0, 1.0, 0, 0]);
    const bonds = inferBondsDistanceJS(positions, new Uint8Array([8, 1, 1]), 3, undefined, box);
    const pairs = new Set<string>();
    for (let i = 0; i < bonds.length; i += 2) pairs.add(`${bonds[i]}-${bonds[i + 1]}`);
    expect(pairs).toEqual(new Set(["0-1", "0-2"]));
  });
});

describe("inferBondsDistanceJS — cutoffs wider than the base cell", () => {
  /** Deterministic LCG in [0, 1). */
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return (s >>> 8) / 16777216;
    };
  }

  function invert(m: Float32Array): number[] {
    const [a, b, c, d, e, f, g, h, i] = Array.from(m);
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    return [
      (e * i - f * h) / det,
      (c * h - b * i) / det,
      (b * f - c * e) / det,
      (f * g - d * i) / det,
      (a * i - c * g) / det,
      (c * d - a * f) / det,
      (d * h - e * g) / det,
      (b * g - a * h) / det,
      (a * e - b * d) / det,
    ];
  }

  /**
   * Brute-force reference: all pairs, minimum image when a box is given, two
   * metals bonded only with `options.metalMetal`.
   */
  function bruteForce(
    positions: Float32Array,
    elements: Uint8Array,
    n: number,
    scale: number,
    box: Float32Array | null = null,
    options: DistanceBondOptions = {},
  ): Set<string> {
    const inv = box ? invert(box) : null;
    const table = bondRadiusTable(options.radii);
    const set = new Set<string>();
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = positions[j * 3] - positions[i * 3];
        let dy = positions[j * 3 + 1] - positions[i * 3 + 1];
        let dz = positions[j * 3 + 2] - positions[i * 3 + 2];
        if (box && inv) {
          let fa = dx * inv[0] + dy * inv[3] + dz * inv[6];
          let fb = dx * inv[1] + dy * inv[4] + dz * inv[7];
          let fc = dx * inv[2] + dy * inv[5] + dz * inv[8];
          fa -= Math.round(fa);
          fb -= Math.round(fb);
          fc -= Math.round(fc);
          dx = fa * box[0] + fb * box[3] + fc * box[6];
          dy = fa * box[1] + fb * box[4] + fc * box[7];
          dz = fa * box[2] + fb * box[5] + fc * box[8];
        }
        const d2 = dx * dx + dy * dy + dz * dz;
        const th = (table[elements[i]] + table[elements[j]]) * scale;
        const metalPair = isMetal(elements[i]) && isMetal(elements[j]);
        if (d2 > 0.16 && d2 <= th * th && (options.metalMetal || !metalPair)) set.add(`${i}-${j}`);
      }
    }
    return set;
  }

  /** Bond set that also fails on duplicate pairs. */
  function uniqueBondSet(bonds: Uint32Array): Set<string> {
    const set = bondSet(bonds);
    expect(set.size).toBe(bonds.length / 2);
    return set;
  }

  /**
   * Random atoms at fractional coordinates of `box`: mostly H/C/N/O, every
   * 17th atom a heavy one (K, Na, S, Cl, Fe, I, Cs).
   */
  function mixed(
    n: number,
    seed: number,
    box: Float32Array,
  ): { positions: Float32Array; elements: Uint8Array } {
    const next = rng(seed);
    const heavy = [19, 11, 16, 17, 26, 53, 55];
    const light = [1, 1, 6, 7, 8];
    const positions = new Float32Array(n * 3);
    const elements = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const f = [next(), next(), next()];
      for (let k = 0; k < 3; k++) {
        positions[i * 3 + k] = f[0] * box[k] + f[1] * box[3 + k] + f[2] * box[6 + k];
      }
      elements[i] = i % 17 === 0 ? heavy[(i / 17) % heavy.length] : light[i % light.length];
    }
    return { positions, elements };
  }

  const cube = (L: number): Float32Array => new Float32Array([L, 0, 0, 0, L, 0, 0, 0, L]);

  it("fits the cell to small cutoffs and widens it for a majority", () => {
    // The cell holds the widest cutoff present: C–C, or O–O in water.
    const organic = planDistanceScan(new Uint8Array([1, 6, 7, 8, 8]), 5, 1.3);
    expect(organic.cellSize).toBeCloseTo(2 * 0.76 * 1.3 * 1.001, 5);
    expect(organic.wide.length).toBe(0);
    const oxygen = 2 * 0.66 * 1.3 * 1.001;
    expect(planDistanceScan(new Uint8Array([8, 1, 1]), 3, 1.3).cellSize).toBeCloseTo(oxygen, 5);
    // Hydrogen alone (0.8 Å) or nothing at all does not shrink it further.
    expect(planDistanceScan(new Uint8Array([1, 1]), 2, 1.3).cellSize).toBe(1.5);
    expect(planDistanceScan(new Uint8Array(0), 0, 1.3).cellSize).toBe(1.5);
    // At 1.4 carbon's own cutoff (2.13 Å) exceeds 2 Å and carbon is no minority.
    const carbon = planDistanceScan(new Uint8Array([1, 6]), 2, 1.4);
    expect(carbon.cellSize).toBeGreaterThanOrEqual(2 * 0.76 * 1.4);
    expect(carbon.cellSize).toBeLessThan(2.14);
    // The slider scales the cell with the cutoff.
    expect(planDistanceScan(new Uint8Array([1, 6]), 2, 2.0).cellSize).toBeGreaterThanOrEqual(
      2 * 0.76 * 2.0,
    );
    // An overridden radius counts like any other.
    const wideC = planDistanceScan(new Uint8Array([1, 6]), 2, 1.3, bondRadiusTable({ C: 1.0 }));
    expect(wideC.cellSize).toBeGreaterThanOrEqual(2 * 1.0 * 1.3);
    // A few Cs atoms among waters stay wide instead of widening every cell.
    const water = new Uint8Array(300).map((_, i) => (i % 3 === 0 ? 8 : 1));
    water[7] = 55;
    water[250] = 55;
    const ions = planDistanceScan(water, 300, 1.3);
    expect(ions.cellSize).toBeCloseTo(oxygen, 5);
    expect(Array.from(ions.wide)).toEqual([7, 250]);
    // No pair test passes with a wide atom's radius: it looks for its own bonds.
    expect(ions.scanRadii[55]).toBeNaN();
    expect(ions.scanRadii[8]).toBeCloseTo(0.66, 6);
    expect(ions.maxRadius).toBeCloseTo(2.44, 6);
  });

  it("finds a carbon pair just inside its 1.98 Å cutoff wherever the grid falls", () => {
    for (const x0 of [0, 0.5, 1.0, 1.5, 1.99]) {
      // The third atom pins the grid origin at x = 0.
      const positions = new Float32Array([x0, 0, 0, x0 + 1.97, 0, 0, 0, 8, 0]);
      const bonds = inferBondsDistanceJS(positions, new Uint8Array([6, 6, 1]), 3);
      expect(bondSet(bonds), `x0 ${x0}`).toEqual(new Set(["0-1"]));
    }
  });

  it("lets a wide atom bond to a lower-index partner two cells away", () => {
    // Cs (index 1) is the only wide atom; its O partner (index 0) sits 4.0 Å
    // away (cutoff (2.44 + 0.66) × 1.3 = 4.03 Å) in the cell two steps over.
    // H atoms far off in y keep Cs a minority and pin the grid origin at x = 0.
    const n = 20;
    const positions = new Float32Array(n * 3);
    const elements = new Uint8Array(n).fill(1);
    positions.set([1.99, 0, 0, 5.99, 0, 0]);
    elements[0] = 8;
    elements[1] = 55;
    for (let i = 2; i < n; i++) positions.set([(i - 2) * 3, 30, 0], i * 3);
    expect(Array.from(planDistanceScan(elements, n, 1.3).wide)).toEqual([1]);
    expect(bondSet(inferBondsDistanceJS(positions, elements, n))).toEqual(new Set(["0-1"]));
  });

  it("keeps every bond at any tolerance-slider value", () => {
    for (const scale of [0.8, 1.0, 1.3, 1.6, 2.0]) {
      const { positions, elements } = mixed(500, 7, cube(16));
      const got = uniqueBondSet(inferBondsDistanceJS(positions, elements, 500, scale));
      expect(got, `scale ${scale}`).toEqual(bruteForce(positions, elements, 500, scale));
    }
  });

  it("matches brute force with overrides and metal–metal bonds", () => {
    const { positions, elements } = mixed(700, 5, cube(16));
    const options: DistanceBondOptions[] = [
      { radii: { O: 1.0, K: 1.2 } },
      { metalMetal: true },
      { radii: { Cs: 3.0 }, metalMetal: true },
    ];
    for (const option of options) {
      const got = uniqueBondSet(inferBondsDistanceJS(positions, elements, 700, 1.3, null, option));
      expect(got, JSON.stringify(option)).toEqual(
        bruteForce(positions, elements, 700, 1.3, null, option),
      );
    }
  });

  it("matches brute force with a minority of wide atoms, near and far", () => {
    for (const seed of [1, 2]) {
      const { positions, elements } = mixed(900, seed, cube(20));
      expect(planDistanceScan(elements, 900, 1.3).wide.length).toBeGreaterThan(0);
      const compact = uniqueBondSet(inferBondsDistanceJS(positions, elements, 900));
      expect(compact).toEqual(bruteForce(positions, elements, 900, 1.3));

      // A far-off outlier asks for more cells than the grid may have.
      const withOutlier = new Float32Array(positions.length + 3);
      withOutlier.set(positions);
      withOutlier.set([9999, 9999, 9999], positions.length);
      const el = new Uint8Array(901);
      el.set(elements);
      el[900] = 55;
      const folded = uniqueBondSet(inferBondsDistanceJS(withOutlier, el, 901));
      expect(folded).toEqual(bruteForce(withOutlier, el, 901, 1.3));
      const foldedMetals = uniqueBondSet(
        inferBondsDistanceJS(withOutlier, el, 901, 1.3, null, { metalMetal: true }),
      );
      expect(foldedMetals).toEqual(
        bruteForce(withOutlier, el, 901, 1.3, null, { metalMetal: true }),
      );
    }
  });

  it("matches brute force for clumps spread over a mostly empty space", () => {
    // Folded onto one another, clumps share cells; a clump also straddles the
    // fold wherever it happens to lie.
    const spaces: Record<string, [number, number, number]> = {
      cube: [500, 500, 500],
      fibre: [9, 12, 20000],
      sheet: [1500, 7, 1500],
    };
    for (const [name, space] of Object.entries(spaces)) {
      const next = rng(3);
      const clumps = Array.from({ length: 70 }, (_, c) => ({
        at: space.map((v) => next() * v),
        ...mixed(17, 100 + c, cube(6)),
      }));
      const positions = Float32Array.from(
        clumps.flatMap(({ at, positions: p }) => Array.from(p, (v, k) => at[k % 3] + v)),
      );
      const elements = Uint8Array.from(clumps.flatMap(({ elements: e }) => Array.from(e)));
      const n = elements.length;
      for (const options of [{}, { metalMetal: true, radii: { Cs: 6 } }]) {
        const got = uniqueBondSet(inferBondsDistanceJS(positions, elements, n, 1.3, null, options));
        const expected = bruteForce(positions, elements, n, 1.3, null, options);
        expect(expected.size).toBeGreaterThan(200);
        expect(got, name).toEqual(expected);
      }
    }
  });

  it("matches brute-force minimum image in orthorhombic, triclinic and sheared boxes", () => {
    const boxes = [
      cube(24),
      new Float32Array([24, 0, 0, 8, 22, 0, -6, 5, 23]),
      // |b| = 25 Å but the a–c planes are only 15 Å apart: sizing cells by
      // |b| made them 1.25 Å thick along b and dropped bonds.
      new Float32Array([24, 0, 0, 20, 15, 0, 0, 0, 24]),
    ];
    for (const [k, box] of boxes.entries()) {
      for (const scale of [1.0, 1.3]) {
        const { positions, elements } = mixed(1200, 11 + k, box);
        const got = uniqueBondSet(inferBondsDistanceJS(positions, elements, 1200, scale, box));
        expect(got, `box ${k} scale ${scale}`).toEqual(
          bruteForce(positions, elements, 1200, scale, box),
        );
      }
      const { positions, elements } = mixed(1200, 11 + k, box);
      const metals = { metalMetal: true, radii: { Na: 1.0 } };
      const got = uniqueBondSet(inferBondsDistanceJS(positions, elements, 1200, 1.3, box, metals));
      expect(got, `box ${k} metals`).toEqual(
        bruteForce(positions, elements, 1200, 1.3, box, metals),
      );
    }
  });
});

describe("inferBondsDistanceJS — covalent radii, overrides and the metal rule", () => {
  const pairs = (bonds: Uint32Array): string[] => {
    const out: string[] = [];
    for (let i = 0; i < bonds.length; i += 2) out.push(`${bonds[i]}-${bonds[i + 1]}`);
    return out.sort();
  };

  it("bonds trimethylaluminium's Al–C (1.96 Å), not Al…H", () => {
    // Al at the origin, three methyl C at 1.96 Å, one H per methyl 1.09 Å out.
    const positions: number[] = [0, 0, 0];
    const elements: number[] = [13];
    for (let k = 0; k < 3; k++) {
      const a = (k * 2 * Math.PI) / 3;
      positions.push(1.96 * Math.cos(a), 1.96 * Math.sin(a), 0);
      positions.push(2.3 * Math.cos(a), 2.3 * Math.sin(a), 1.03);
      elements.push(6, 1);
    }
    const bonds = inferBondsDistanceJS(new Float32Array(positions), new Uint8Array(elements), 7);
    expect(pairs(bonds)).toEqual(["0-1", "0-3", "0-5", "1-2", "3-4", "5-6"]);
  });

  it("replaces an element's covalent radius with its override", () => {
    // Al–C 1.96 Å: (1.21 + 0.76) × 1.3 = 2.56 Å by default, (0.6 + 0.76) × 1.3
    // = 1.77 Å with Al at 0.6 Å; the symbol's case does not matter.
    const positions = new Float32Array([0, 0, 0, 1.96, 0, 0]);
    const elements = new Uint8Array([13, 6]);
    expect(pairs(inferBondsDistanceJS(positions, elements, 2))).toEqual(["0-1"]);
    for (const radii of [{ Al: 0.6 }, { al: 0.6 }, { AL: 0.6 }]) {
      expect(inferBondsDistanceJS(positions, elements, 2, 1.3, null, { radii })).toHaveLength(0);
    }
    // An override the scan cannot use is ignored.
    for (const radii of [{ Al: 0 }, { Al: -1 }, { Al: NaN }, { Qq: 0.1 }]) {
      expect(pairs(inferBondsDistanceJS(positions, elements, 2, 1.3, null, { radii }))).toEqual([
        "0-1",
      ]);
    }
  });

  it("never bonds two metals unless asked to", () => {
    // Rock salt (a = 5.64 Å, 2×2×2 conventional cells): Na–Cl 2.82 Å bonds,
    // Na–Na 3.99 Å (cutoff 4.32 Å) does not.
    const positions: number[] = [];
    const elements: number[] = [];
    for (let i = 0; i < 4; i++)
      for (let j = 0; j < 4; j++)
        for (let k = 0; k < 4; k++) {
          positions.push(i * 2.82, j * 2.82, k * 2.82);
          elements.push((i + j + k) % 2 === 0 ? 11 : 17);
        }
    const pos = new Float32Array(positions);
    const el = new Uint8Array(elements);
    const box = new Float32Array([11.28, 0, 0, 0, 11.28, 0, 0, 0, 11.28]);
    const ionic = inferBondsDistanceJS(pos, el, 64, 1.3, box);
    expect(ionic.length / 2).toBe(64 * 3);
    for (let b = 0; b < ionic.length; b += 2) {
      expect(el[ionic[b]]).not.toBe(el[ionic[b + 1]]);
    }
    const all = inferBondsDistanceJS(pos, el, 64, 1.3, box, { metalMetal: true });
    expect(all.length / 2).toBe(64 * 3 + 32 * 6);

    // A bulk-metal pair (Cu–Cu 2.55 Å) and a metal–non-metal pair (Cu–O).
    const cu = new Float32Array([0, 0, 0, 2.55, 0, 0, 0, 1.9, 0]);
    expect(pairs(inferBondsDistanceJS(cu, new Uint8Array([29, 29, 8]), 3))).toEqual(["0-2"]);
  });
});

describe("inferBondsDistanceJS — legacy van der Waals radius set", () => {
  const vdw = { radiusSet: "vdw" as const };
  const pairs = (bonds: Uint32Array): string[] => {
    const out: string[] = [];
    for (let i = 0; i < bonds.length; i += 2) out.push(`${bonds[i]}-${bonds[i + 1]}`);
    return out.sort();
  };

  it("reproduces the pre-covalent criterion", () => {
    // Al–C 1.96 Å: (1.54 + 1.70) × 0.6 = 1.944 Å in the vdW set — the bond
    // the old criterion missed — but (1.21 + 0.76) × 1.3 = 2.56 Å covalent.
    const alC = new Float32Array([0, 0, 0, 1.96, 0, 0]);
    const elements = new Uint8Array([13, 6]);
    expect(inferBondsDistanceJS(alC, elements, 2, 0.6, null, vdw)).toHaveLength(0);
    expect(pairs(inferBondsDistanceJS(alC, elements, 2, 0.7, null, vdw))).toEqual(["0-1"]);
    expect(pairs(inferBondsDistanceJS(alC, elements, 2))).toEqual(["0-1"]);
  });

  it("has no metal rule and applies overrides to the vdW radii", () => {
    // Cu–Cu 2.2 Å: (1.88 + 1.88) × 0.6 = 2.256 Å.
    const cu = new Float32Array([0, 0, 0, 2.2, 0, 0]);
    const el = new Uint8Array([29, 29]);
    expect(pairs(inferBondsDistanceJS(cu, el, 2, 0.6, null, vdw))).toEqual(["0-1"]);
    expect(
      pairs(inferBondsDistanceJS(cu, el, 2, 0.6, null, { ...vdw, metalMetal: false })),
    ).toEqual(["0-1"]);
    // Cu at 1.6 Å: (1.6 + 1.6) × 0.6 = 1.92 Å.
    expect(inferBondsDistanceJS(cu, el, 2, 0.6, null, { ...vdw, radii: { Cu: 1.6 } })).toHaveLength(
      0,
    );
  });

  it("builds the vdW table from VDW_RADII", () => {
    const table = bondRadiusTable(null, "vdw");
    expect(table).toBe(bondRadiusTable({}, "vdw"));
    expect(table[6]).toBeCloseTo(VDW_RADII[6], 6);
    expect(table[13]).toBeCloseTo(1.54, 6);
    expect(table[0]).toBeCloseTo(DEFAULT_RADIUS, 6);
    expect(bondRadiusTable({ Al: 1.8 }, "vdw")[13]).toBeCloseTo(1.8, 6);
    expect(table).not.toBe(bondRadiusTable());
  });

  it("matches brute force in a periodic box", () => {
    const n = 600;
    const box = new Float32Array([16, 0, 0, 0, 16, 0, 0, 0, 16]);
    let s = 9;
    const next = (): number => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
    const positions = new Float32Array(n * 3).map(() => next() * 16);
    const heavy = [19, 11, 16, 17, 26, 53, 55];
    const elements = new Uint8Array(n).map((_, i) =>
      i % 13 === 0 ? heavy[(i / 13) % heavy.length] : [1, 1, 6, 7, 8][i % 5],
    );
    const table = bondRadiusTable(null, "vdw");
    const expected = new Set<string>();
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let d2 = 0;
        for (let k = 0; k < 3; k++) {
          let d = positions[j * 3 + k] - positions[i * 3 + k];
          d -= 16 * Math.round(d / 16);
          d2 += d * d;
        }
        const th = (table[elements[i]] + table[elements[j]]) * 0.8;
        if (d2 > 0.16 && d2 <= th * th) expected.add(`${i}-${j}`);
      }
    }
    const got = new Set(pairs(inferBondsDistanceJS(positions, elements, n, 0.8, box, vdw)));
    expect(got).toEqual(expected);
  });
});

describe("inferDistanceBonds — every repeat of a periodic cell", () => {
  /** Every bond as "i-j a,b,c": atom j moved by a, b, c box vectors, by trying each move. */
  function bruteForce(
    positions: Float32Array,
    elements: Uint8Array,
    n: number,
    box: Float32Array,
    scale = 1.3,
    options: DistanceBondOptions = {},
  ): string[] {
    const radii = bondRadiusTable(options.radii, options.radiusSet);
    const inverse = invert3x3(box)!;
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!options.metalMetal && isMetal(elements[i]) && isMetal(elements[j])) continue;
        const cutoff = (radii[elements[i]] + radii[elements[j]]) * scale;
        const d = [0, 1, 2].map((k) => positions[j * 3 + k] - positions[i * 3 + k]);
        // Range of moves along each axis that can bring j within the cutoff.
        const range = [0, 1, 2].map((k) => {
          const f = d[0] * inverse[k] + d[1] * inverse[k + 3] + d[2] * inverse[k + 6];
          const r = cutoff * Math.hypot(inverse[k], inverse[k + 3], inverse[k + 6]);
          return [Math.ceil(-f - r), Math.floor(-f + r)];
        });
        for (let a = range[0][0]; a <= range[0][1]; a++)
          for (let b = range[1][0]; b <= range[1][1]; b++)
            for (let c = range[2][0]; c <= range[2][1]; c++) {
              const dist = Math.hypot(
                ...d.map((v, k) => v + a * box[k] + b * box[k + 3] + c * box[k + 6]),
              );
              if (dist > 0.4 && dist <= cutoff) out.push(`${i}-${j} ${a},${b},${c}`);
            }
      }
    }
    return out.sort();
  }

  function listed({ pairs, shifts }: ReturnType<typeof inferDistanceBonds>): string[] {
    return Array.from({ length: pairs.length / 2 }, (_, k) => {
      const shift = shifts!.subarray(k * 3, k * 3 + 3);
      return `${pairs[k * 2]}-${pairs[k * 2 + 1]} ${shift.join(",")}`;
    });
  }

  /** `n` atoms spread evenly over the cell, some moved out of it by whole box vectors. */
  function scatter(n: number, box: Float32Array, seed: number, elements: number[]) {
    let state = seed;
    const next = (): number => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state / 0x80000000;
    };
    const positions = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const f = [0, 1, 2].map(() => next() + (i % 5 === 0 ? Math.floor(next() * 5) - 2 : 0));
      for (let k = 0; k < 3; k++)
        positions[i * 3 + k] = f[0] * box[k] + f[1] * box[k + 3] + f[2] * box[k + 6];
    }
    return {
      positions,
      elements: Uint8Array.from({ length: n }, (_, i) => elements[i % elements.length]),
    };
  }

  const boxes: Record<string, number[]> = {
    cube: [16, 0, 0, 0, 16, 0, 0, 0, 16],
    "two cells wide": [4.4, 0, 0, 0, 5.2, 0, 0, 0, 4.8],
    "one cell wide": [2.3, 0, 0, 0, 11, 0, 0, 0, 12],
    "thinner than a bond": [1.1, 0, 0, 0, 11, 0, 0, 0, 12],
    triclinic: [9, 0, 0, 3.8, 8.5, 0, -3.1, 2.7, 9.5],
    "small and skewed": [3.9, 0, 0, 1.95, 3.4, 0, 1.95, 1.1, 3.2],
    "left-handed": [0, 9, 0, 8, 0, 0, 0, 0, 10],
  };
  const mixtures: Record<string, number[]> = {
    organic: [1, 6, 8, 1, 7],
    "a few wide atoms": [1, 8, 1, 6, 1, 8, 1, 1, 7, 55, 1, 8, 1, 6, 1, 8, 1, 1, 7, 6],
    metals: [11, 17, 55, 29],
  };
  for (const [cell, values] of Object.entries(boxes)) {
    for (const [mixture, elements] of Object.entries(mixtures)) {
      it(`matches brute force: ${cell}, ${mixture}`, () => {
        const box = new Float32Array(values);
        const volume = Math.abs(
          values[0] * (values[4] * values[8] - values[5] * values[7]) -
            values[1] * (values[3] * values[8] - values[5] * values[6]) +
            values[2] * (values[3] * values[7] - values[4] * values[6]),
        );
        const n = Math.min(500, Math.ceil(volume / 9));
        const atoms = scatter(n, box, n, elements);
        const bonds = inferDistanceBonds(atoms.positions, atoms.elements, n, 1.3, box);
        const expected = bruteForce(atoms.positions, atoms.elements, n, box);
        expect(expected.length).toBeGreaterThan(0);
        expect(listed(bonds).sort()).toEqual(expected);
        // Lower atom first, ordered by both atoms, then by shift.
        const { pairs, shifts } = bonds;
        const key = (k: number): number[] => [
          ...pairs.subarray(k * 2, k * 2 + 2),
          ...shifts!.subarray(k * 3, k * 3 + 3),
        ];
        for (let k = 0; k < pairs.length / 2; k++) {
          expect(pairs[k * 2]).toBeLessThan(pairs[k * 2 + 1]);
          if (k === 0) continue;
          const previous = key(k - 1);
          const step = key(k).map((v, m) => v - previous[m]);
          expect(step.find((v) => v !== 0)).toBeGreaterThan(0);
        }
      });
    }
  }

  it("finds the same bonds whatever was searched before", () => {
    // The working arrays are kept between calls: a crowded cell with heavy
    // atoms leaves them full, and too small ones have to grow.
    const search = (cell: string, mixture: string, n: number): string[] => {
      const box = new Float32Array(boxes[cell]);
      const atoms = scatter(n, box, n, mixtures[mixture]);
      return listed(inferDistanceBonds(atoms.positions, atoms.elements, n, 1.3, box));
    };
    const small = search("triclinic", "organic", 40);
    expect(small.length).toBeGreaterThan(0);
    const large = search("cube", "a few wide atoms", 6000);
    expect(large.length).toBeGreaterThan(5 * 6000);
    expect(search("triclinic", "organic", 40)).toEqual(small);
    expect(search("cube", "a few wide atoms", 6000)).toEqual(large);
  });

  it("gives each atom of silicon's primitive cell its four neighbours", () => {
    const h = 5.431 / 2;
    const box = new Float32Array([0, h, h, h, 0, h, h, h, 0]);
    const positions = new Float32Array([0, 0, 0, h / 2, h / 2, h / 2]);
    const bonds = inferDistanceBonds(positions, new Uint8Array([14, 14]), 2, 1.3, box);
    expect(listed(bonds)).toEqual(["0-1 -1,0,0", "0-1 0,-1,0", "0-1 0,0,-1", "0-1 0,0,0"]);
    // The plain pair list names the pair once.
    expect(
      Array.from(inferBondsDistanceJS(positions, new Uint8Array([14, 14]), 2, 1.3, box)),
    ).toEqual([0, 1]);
  });

  it("applies overrides, the metal rule and any scale across the faces", () => {
    const box = new Float32Array(boxes.triclinic);
    const { positions, elements } = scatter(90, box, 5, [1, 8, 19, 6, 55, 1]);
    const cases: [number, DistanceBondOptions][] = [
      [0.8, {}],
      [2.0, { metalMetal: true }],
      [1.3, { radii: { O: 1.1, K: 0.9 } }],
    ];
    for (const [scale, options] of cases) {
      const bonds = inferDistanceBonds(positions, elements, 90, scale, box, options);
      expect(listed(bonds).sort(), `scale ${scale}`).toEqual(
        bruteForce(positions, elements, 90, box, scale, options),
      );
    }
  });

  it("has no shifts without a cell", () => {
    const positions = new Float32Array([0, 0, 0, 1.2, 0, 0]);
    const elements = new Uint8Array([6, 6]);
    for (const box of [null, new Float32Array(9), new Float32Array([5, 0, 0, 5, 0, 0, 0, 0, 5])]) {
      const bonds = inferDistanceBonds(positions, elements, 2, 1.3, box);
      expect(bonds.shifts).toBeNull();
      expect(Array.from(bonds.pairs)).toEqual([0, 1]);
    }
  });

  it("ignores a placeholder cell that cannot hold the atoms", () => {
    const n = 300;
    const { positions, elements } = scatter(n, new Float32Array(boxes.cube), 3, mixtures.organic);
    const open = inferDistanceBonds(positions, elements, n);
    expect(open.pairs.length).toBeGreaterThan(0);
    const unit = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const thin = new Float32Array([16, 0, 0, 0, 16, 0, 0, 0, 0.2]);
    for (const box of [unit, thin]) {
      const bonds = inferDistanceBonds(positions, elements, n, 1.3, box);
      expect(bonds.shifts).toBeNull();
      expect(bonds.pairs).toEqual(open.pairs);
    }
  });

  it("finds every bond of a crowded system", () => {
    // 1 Å apart with a 3 Å cutoff: far more bonds than atoms.
    const side = 9;
    const positions: number[] = [];
    for (let x = 0; x < side; x++)
      for (let y = 0; y < side; y++) for (let z = 0; z < side; z++) positions.push(x, y, z);
    const n = positions.length / 3;
    const elements = new Uint8Array(n).fill(6);
    const box = new Float32Array([side, 0, 0, 0, side, 0, 0, 0, side]);
    const cutoffSq = (2 * Math.fround(0.76) * 1.9) ** 2;
    let neighbours = 0;
    for (let x = -3; x <= 3; x++)
      for (let y = -3; y <= 3; y++)
        for (let z = -3; z <= 3; z++) {
          const distSq = x * x + y * y + z * z;
          if (distSq > 0 && distSq <= cutoffSq) neighbours++;
        }
    const bonds = inferDistanceBonds(new Float32Array(positions), elements, n, 1.9, box);
    expect(bonds.pairs.length / 2).toBe((n * neighbours) / 2);
    expect(bonds.shifts!.length / 3).toBe((n * neighbours) / 2);
  });

  it("leaves out atoms without a position", () => {
    const box = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);
    const n = 40;
    const positions = new Float32Array(n * 3).fill(NaN);
    positions.set([0.2, 5, 5], 0);
    positions.set([9.4, 5, 5], 39 * 3);
    const elements = new Uint8Array(n).fill(6);
    expect(listed(inferDistanceBonds(positions, elements, n, 1.3, box))).toEqual(["0-39 -1,0,0"]);
    positions.set([1.2, 5, 5], 39 * 3);
    expect(Array.from(inferDistanceBonds(positions, elements, n).pairs)).toEqual([0, 39]);
  });
});

describe("bond radius helpers", () => {
  it("validates radii", () => {
    expect(isValidBondRadius(1.2)).toBe(true);
    for (const r of [0, -1, NaN, Infinity, "1.2", null, undefined]) {
      expect(isValidBondRadius(r), String(r)).toBe(false);
    }
  });

  it("resolves usable overrides to atomic numbers and lists the rest", () => {
    const radii = { al: 1.3, " Zn ": 1.1, Qq: 1, O: -1, C: 0.8 };
    expect(resolveBondRadii(radii)).toEqual([
      [13, 1.3],
      [30, 1.1],
      [6, 0.8],
    ]);
    expect(invalidBondRadii(radii)).toEqual(["Qq", "O"]);
    expect(resolveBondRadii(null)).toEqual([]);
    expect(invalidBondRadii(undefined)).toEqual([]);
  });

  it("builds the covalent table, shared unless overridden", () => {
    const table = bondRadiusTable();
    expect(table).toHaveLength(256);
    expect(table[6]).toBeCloseTo(COVALENT_RADII[6], 6);
    expect(table[13]).toBeCloseTo(1.21, 6);
    expect(table[0]).toBeCloseTo(DEFAULT_COVALENT_RADIUS, 6);
    expect(table[118]).toBeCloseTo(DEFAULT_COVALENT_RADIUS, 6);
    expect(bondRadiusTable({})).toBe(table);
    expect(bondRadiusTable({ Qq: 1 })).toBe(table);
    const custom = bondRadiusTable({ Al: 1.5 });
    expect(custom).not.toBe(table);
    expect(custom[13]).toBeCloseTo(1.5, 6);
    expect(table[13]).toBeCloseTo(1.21, 6);
  });
});
