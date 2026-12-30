/**
 * Pure JavaScript distance-based bond inference.
 * A deliberate port of the Rust implementation in
 * crates/megane-core/src/bonds.rs that runs entirely in JS — executors are
 * synchronous, so they cannot depend on the async-initialised WASM module.
 * The two implementations MUST stay in sync: any cutoff/tolerance or
 * algorithm change lands in both files in the same commit (bonds.rs carries
 * the matching note).
 *
 * Two atoms bond when `MIN_BOND_DIST < d <= (r_i + r_j) * scale`, where `r` is
 * the covalent radius of Cordero et al. 2008 (`COVALENT_RADII`, the same table
 * as ASE's `ase.data.covalent_radii`) unless the caller overrides it for an
 * element — and, unless the caller allows metal–metal bonds, the two atoms are
 * not both metals (`isMetal`). Covalent radii track bond lengths across the
 * periodic table (bond length / radius sum stays within ~0.85–1.1 from C–H to
 * Zn–N, Al–C and Au–S), which van der Waals radii do not, so a single scale
 * fits every element; but they also put the cation–cation contacts of ionic
 * solids and the neighbours of a bulk metal in range, hence the metal rule.
 *
 * The search is a cell list, O(N) in the atoms. It runs once per drawn frame
 * while a trajectory with distance bonds plays, so it is written for speed:
 * - Atoms are copied into cell order with the radius next to the position: the
 *   scan reads memory front to back and looks nothing up per pair.
 * - A periodic cell's repeats are laid out as extra atoms around the grid
 *   (`AtomGrid`), so the scan is one loop with no periodic arithmetic in it.
 * - Bonds are ordered by atom number at the end. The order is then the same in
 *   every frame, however the atoms move between cells.
 */

import {
  COVALENT_RADII,
  DEFAULT_COVALENT_RADIUS,
  DEFAULT_RADIUS,
  VDW_RADII,
  atomicNumberFromSymbol,
  isMetal,
} from "../constants";
import { invert3x3 } from "../pipeline/executors/mathUtils";

/**
 * Default scale on the covalent-radius sum (bonds.rs `DEFAULT_BOND_SCALE`, the
 * criterion every parser's own bond inference uses too).
 */
export const DEFAULT_BOND_SCALE = 1.3;
/**
 * Range the editors offer for the scale: 0.8 drops all but compressed bonds,
 * 2.0 is looser than ASE's GUI (1.5).
 */
export const BOND_SCALE_MIN = 0.8;
export const BOND_SCALE_MAX = 2.0;

/**
 * Which radii distance bonds compare against:
 * - `"covalent"` (the default): Cordero 2008 covalent radii, as ASE, with the
 *   metal rule (two metals bond only with `metalMetal`).
 * - `"vdw"`: the van der Waals radii of `VDW_RADII` (VESTA) and no metal rule —
 *   the criterion Megane used before covalent radii, kept so an older picture
 *   can be reproduced exactly.
 */
export type BondRadiusSet = "covalent" | "vdw";

/** Default scale on the van der Waals radius sum (the pre-covalent default). */
export const DEFAULT_VDW_BOND_SCALE = 0.6;
/** Range the editors offer for the van der Waals scale (as before covalent radii). */
export const VDW_BOND_SCALE_MIN = 0.3;
export const VDW_BOND_SCALE_MAX = 1.2;
const MIN_BOND_DIST = 0.4;
const MIN_DIST_SQ = MIN_BOND_DIST * MIN_BOND_DIST;
/** Å³ an atom takes at least; the densest matter, compressed hydrogen, is near 1. */
const MIN_ATOM_VOLUME = 0.5;
/**
 * An atom this many Å out has no position to measure a bond by: float32 steps
 * are 1 Å there (bonds.rs `MAX_COORDINATE`).
 */
const MAX_COORDINATE = 1e7;
/** `METALS[z] === 1` for every metal (`isMetal`), the elements the metal rule keeps apart. */
const METALS = Uint8Array.from({ length: 256 }, (_, z) => (isMetal(z) ? 1 : 0));
const NO_METALS = new Uint8Array(256);
/**
 * Range of the cell edge for ordinary atoms: the widest cutoff that fits, 1.72 Å
 * for water and 1.98 Å with carbon. `planDistanceScan` goes past it only when
 * the cutoffs of many atoms need it. It only affects speed, never which bonds
 * are found.
 */
const MIN_CELL_SIZE = 1.5;
const BASE_CELL_SIZE = 2.0;
/** Relative slack on a cutoff-sized cell (bonds.rs `CELL_SLACK`). */
const CELL_SLACK = 1.001;
/** At most `1 / WIDE_ATOM_SHARE` of the atoms may be wide (bonds.rs uses the same). */
const WIDE_ATOM_SHARE = 8;

/**
 * Per-element bonding-radius overrides in Å, keyed by element symbol
 * (`{ Al: 1.3 }`). An overridden radius replaces the element's radius in the
 * active {@link BondRadiusSet} and is still multiplied by the scale like every
 * other radius.
 */
export type BondRadii = Readonly<Record<string, number>>;

/** What else, beside the scale, decides which pairs bond. */
export interface DistanceBondOptions {
  /** The radii to compare against (default `"covalent"`, see {@link BondRadiusSet}). */
  radiusSet?: BondRadiusSet;
  /** Per-element radius overrides (see {@link BondRadii}). */
  radii?: BondRadii | null;
  /**
   * Also bond two metal atoms (off by default, see `isMetal`). Only the
   * covalent set has the metal rule; the vdW set always bonds metal pairs.
   */
  metalMetal?: boolean;
}

/** True when `r` is usable as a bonding radius (finite and positive). */
export function isValidBondRadius(r: unknown): r is number {
  return typeof r === "number" && Number.isFinite(r) && r > 0;
}

/**
 * The entries of `overrides` that name a known element with a usable radius,
 * as `[atomicNumber, radius]` pairs. Unknown symbols and invalid radii are
 * dropped (see {@link invalidBondRadii}).
 */
export function resolveBondRadii(overrides: BondRadii | null | undefined): [number, number][] {
  const out: [number, number][] = [];
  if (!overrides) return out;
  for (const [symbol, r] of Object.entries(overrides)) {
    const z = atomicNumberFromSymbol(symbol);
    if (z !== null && isValidBondRadius(r)) out.push([z, r]);
  }
  return out;
}

/** The keys of `overrides` that {@link resolveBondRadii} ignores. */
export function invalidBondRadii(overrides: BondRadii | null | undefined): string[] {
  if (!overrides) return [];
  return Object.entries(overrides)
    .filter(([symbol, r]) => atomicNumberFromSymbol(symbol) === null || !isValidBondRadius(r))
    .map(([symbol]) => symbol);
}

function radiusTable(radii: Record<number, number>, fallback: number): Float32Array {
  const table = new Float32Array(256).fill(fallback);
  for (const [z, r] of Object.entries(radii)) table[Number(z)] = r;
  return table;
}

const DEFAULT_RADIUS_TABLE = radiusTable(COVALENT_RADII, DEFAULT_COVALENT_RADIUS);
const VDW_RADIUS_TABLE = radiusTable(VDW_RADII, DEFAULT_RADIUS);

/**
 * Bonding radius for every atomic number 0..255 in `radiusSet` (covalent by
 * default), or the caller's override for that element. The tables without
 * overrides are shared; treat the result as read-only.
 */
export function bondRadiusTable(
  overrides?: BondRadii | null,
  radiusSet: BondRadiusSet = "covalent",
): Float32Array {
  const base = radiusSet === "vdw" ? VDW_RADIUS_TABLE : DEFAULT_RADIUS_TABLE;
  const resolved = resolveBondRadii(overrides);
  if (resolved.length === 0) return base;
  const table = base.slice();
  for (const [z, r] of resolved) table[z] = r;
  return table;
}

/**
 * How the cell-list scan finds every pair within
 * `(r_i + r_j) * scale` (bonds.rs `ScanPlan`).
 *
 * The scan only pairs atoms in the same or adjacent cells, so it is exact only
 * when every cutoff fits in one cell. Heavy atoms (K–K 5.3 Å, Cs–Cs 6.3 Å) and
 * a loosened scale need wider cells than organic matter, so the cell is sized
 * for all but a small minority of *wide* atoms, which instead search as many
 * cells as their longest bond can cross.
 */
export interface DistanceScanPlan {
  cellSize: number;
  /** Indices of the wide atoms, ascending. */
  wide: Uint32Array;
  /** Bonding radius per element, NaN for the wide ones: no pair passes with it. */
  scanRadii: Float32Array;
  /** Widest radius present. */
  maxRadius: number;
}

/**
 * Plan the scan of `elements[0..nAtoms)` (see {@link DistanceScanPlan}) for
 * radii looked up in `radii` (a {@link bondRadiusTable}).
 */
export function planDistanceScan(
  elements: Uint8Array,
  nAtoms: number,
  scale: number,
  radii: Float32Array = DEFAULT_RADIUS_TABLE,
): DistanceScanPlan {
  const cutoff = (r: number): number => 2 * r * scale * CELL_SLACK;
  const counts = new Uint32Array(256);
  for (let i = 0; i < nAtoms; i++) counts[elements[i]]++;
  // Elements present, widest radius first.
  const present: [number, number][] = [];
  for (let z = 0; z < 256; z++) if (counts[z] > 0) present.push([radii[z], counts[z]]);
  present.sort((a, b) => b[0] - a[0]);

  // The widest cutoff that fits in a base cell, or in a larger one when more
  // than a small minority of the atoms would not.
  const budget = Math.floor(nAtoms / WIDE_ATOM_SHARE);
  let cellSize = MIN_CELL_SIZE;
  let outside = 0;
  for (const [r, count] of present) {
    outside += count;
    if (cutoff(r) <= BASE_CELL_SIZE || outside > budget) {
      cellSize = Math.max(MIN_CELL_SIZE, cutoff(r));
      break;
    }
  }

  const isWide = Uint8Array.from(radii, (r) => (cutoff(r) > cellSize ? 1 : 0));
  let nWide = 0;
  for (let z = 0; z < 256; z++) nWide += isWide[z] * counts[z];
  const wide = new Uint32Array(nWide);
  for (let i = 0, k = 0; k < nWide; i++) if (isWide[elements[i]] === 1) wide[k++] = i;
  return {
    cellSize,
    wide,
    scanRadii: radii.map((r, z) => (isWide[z] === 1 ? NaN : r)),
    maxRadius: present.length > 0 ? present[0][0] : 0,
  };
}

/**
 * Cells a grid has at most: a few per atom plus a floor for small systems
 * (bonds.rs `max_cells`). A grid spans the bounding box, so without a limit one
 * atom far from the rest (a 9999 Å placeholder) would ask for billions of cells.
 */
export function maxCells(nAtoms: number): number {
  return nAtoms * 8 + 4096;
}

/** Bonds found by distance (see {@link inferDistanceBonds}). */
export interface DistanceBonds {
  /** Atom pairs `[i0, j0, i1, j1, …]` with `i < j`, ordered by `i`, `j` and shift. */
  pairs: Uint32Array;
  /**
   * Per bond, how many of each box vector (a, b, c) to add to the second
   * atom's position to put it next to the first; null without a periodic cell,
   * or once packed (`packBonds`) if no bond leaves the cell.
   */
  shifts: Int32Array | Int8Array | null;
}

type NumberArray = Uint8Array | Int8Array | Uint32Array | Int32Array | Float32Array;

/**
 * Arrays the search works in, kept from one call to the next. While a trajectory
 * plays it runs for every frame, and a browser takes longer to hand out fresh
 * memory than the search takes to use it. They are held weakly: once the calls
 * stop, the next full garbage collection takes them.
 */
class WorkMemory {
  private static kept: WeakRef<WorkMemory> | null = null;
  private readonly arrays = new Map<string, NumberArray>();

  static current(): WorkMemory {
    let memory = WorkMemory.kept?.deref();
    if (!memory) {
      memory = new WorkMemory();
      WorkMemory.kept = new WeakRef(memory);
    }
    return memory;
  }

  /** The array called `name`, with room for `length` numbers and holding what was last in it. */
  take<T extends NumberArray>(
    name: string,
    ArrayType: new (length: number) => T,
    length: number,
  ): T {
    const kept = this.arrays.get(name) as T | undefined;
    if (kept && kept.length >= length) return kept;
    // Some headroom: the numbers of cells and of border atoms vary by frame.
    const fresh = new ArrayType(Math.ceil(length * 1.25));
    this.arrays.set(name, fresh);
    return fresh;
  }
}

/** Bonds as the scans find them, in no particular order. */
class FoundBonds {
  count = 0;
  /** Per bond: its two atoms and the box vectors (a, b, c) the second one was moved by. */
  data: Int32Array;

  constructor(
    private readonly memory: WorkMemory,
    nAtoms: number,
  ) {
    this.data = memory.take("found", Int32Array, nAtoms * 5);
  }

  add(i: number, j: number, a: number, b: number, c: number): void {
    const at = this.count++ * 5;
    if (at + 5 > this.data.length) {
      const { data } = this;
      this.data = this.memory.take("found", Int32Array, at * 2 + 5);
      this.data.set(data);
    }
    const { data } = this;
    data[at] = i;
    data[at + 1] = j;
    data[at + 2] = a;
    data[at + 3] = b;
    data[at + 4] = c;
  }
}

/** What every scan needs: the atoms, and when two of them are bonded. */
interface ScanInput {
  nAtoms: number;
  /** Atom positions; inside the cell when there is one. */
  coords: Float32Array;
  elements: Uint8Array;
  /** Bonding radius per element. */
  radii: Float32Array;
  scale: number;
  /** 1 for the elements no two atoms of which bond with each other. */
  metals: Uint8Array;
  plan: DistanceScanPlan;
  /** The cell whose repeats count too, or null. */
  box: Float32Array | null;
  memory: WorkMemory;
}

/**
 * Atoms sorted into `nx × ny × nz` cells inside a border one cell thick, so a
 * scan can look at every neighbour without asking whether it exists. Along an
 * axis where the first cell comes after the last (`joined`), the border repeats
 * the cells at the opposite face, in a periodic cell moved by whole box
 * vectors; otherwise it is empty. No scan looks down the x axis, so there is no
 * border on that side.
 */
interface AtomGrid {
  /** Cells along each axis, without the border. */
  dims: readonly [number, number, number];
  /** Per axis, whether the first cell also comes after the last. */
  joined: readonly [boolean, boolean, boolean];
  /** `start[c]..start[c + 1]` are the entries in cell `c` (see {@link cellIndex}). */
  start: Uint32Array;
  /** Four numbers per entry: x, y, z and the bonding radius (NaN for a wide atom). */
  entries: Float32Array;
  /** The atom of each entry. */
  atoms: Uint32Array;
  /** The cell of each entry; not set in the border. */
  cells: Uint32Array;
  /** Three numbers per entry: the box vectors it was moved by. */
  moves: Int8Array;
}

/** Index of cell (x, y, z) in a bordered grid; the border is at -1 and at the cell count. */
function cellIndex(x: number, y: number, z: number, ny: number, nz: number): number {
  return (x * (ny + 2) + y + 1) * (nz + 2) + z + 1;
}

/**
 * Call `visit` for every border cell that repeats another cell, with that cell
 * and the number of times each axis was gone round to get from one to the other.
 */
function eachBorderCell(
  { dims: [nx, ny, nz], joined }: Pick<AtomGrid, "dims" | "joined">,
  visit: (border: number, inner: number, a: number, b: number, c: number) => void,
): void {
  for (let x = 0; x < nx + (joined[0] ? 1 : 0); x++) {
    const a = x === nx ? 1 : 0;
    for (let y = joined[1] ? -1 : 0; y < ny + (joined[1] ? 1 : 0); y++) {
      const b = y < 0 ? -1 : y === ny ? 1 : 0;
      for (let z = joined[2] ? -1 : 0; z < nz + (joined[2] ? 1 : 0); z++) {
        const c = z < 0 ? -1 : z === nz ? 1 : 0;
        if (a === 0 && b === 0 && c === 0) {
          z = nz - 1; // the column's inner cells are no border
          continue;
        }
        const inner = cellIndex(x - a * nx, y - b * ny, z - c * nz, ny, nz);
        visit(cellIndex(x, y, z, ny, nz), inner, a, b, c);
      }
    }
  }
}

/** Sort the atoms into a bordered grid; `cellOf[i]` is the cell of atom `i`. */
function fillGrid(
  input: ScanInput,
  cellOf: Uint32Array,
  dims: AtomGrid["dims"],
  joined: AtomGrid["joined"],
): AtomGrid {
  const { nAtoms, coords, elements, box, memory } = input;
  const { scanRadii } = input.plan;
  // Counting sort: a border cell holds as many entries as the cell it repeats.
  const nCells = cellIndex(dims[0], dims[1], dims[2], dims[1], dims[2]) + 1;
  const start = memory.take("start", Uint32Array, nCells + 1).fill(0, 0, nCells + 1);
  for (let i = 0; i < nAtoms; i++) start[cellOf[i] + 1]++;
  eachBorderCell({ dims, joined }, (border, inner) => {
    start[border + 1] = start[inner + 1];
  });
  const next = memory.take("next", Uint32Array, nCells);
  for (let c = 0; c < nCells; c++) {
    next[c] = start[c];
    start[c + 1] += start[c];
  }
  const nEntries = start[nCells];
  const entries = memory.take("entries", Float32Array, nEntries * 4);
  const atoms = memory.take("atoms", Uint32Array, nEntries);
  const cells = memory.take("cells", Uint32Array, nEntries);
  const moves = memory.take("moves", Int8Array, nEntries * 3).fill(0, 0, nEntries * 3);
  for (let i = 0; i < nAtoms; i++) {
    const c = cellOf[i];
    const at = next[c]++;
    entries[at * 4] = coords[i * 3];
    entries[at * 4 + 1] = coords[i * 3 + 1];
    entries[at * 4 + 2] = coords[i * 3 + 2];
    entries[at * 4 + 3] = scanRadii[elements[i]];
    atoms[at] = i;
    cells[at] = c;
  }
  eachBorderCell({ dims, joined }, (border, inner, a, b, c) => {
    let at = start[border];
    if (at === start[border + 1]) return;
    const sx = box ? a * box[0] + b * box[3] + c * box[6] : 0;
    const sy = box ? a * box[1] + b * box[4] + c * box[7] : 0;
    const sz = box ? a * box[2] + b * box[5] + c * box[8] : 0;
    for (let from = start[inner]; from < start[inner + 1]; from++, at++) {
      entries[at * 4] = entries[from * 4] + sx;
      entries[at * 4 + 1] = entries[from * 4 + 1] + sy;
      entries[at * 4 + 2] = entries[from * 4 + 2] + sz;
      entries[at * 4 + 3] = entries[from * 4 + 3];
      atoms[at] = atoms[from];
      moves[at * 3] = a;
      moves[at * 3 + 1] = b;
      moves[at * 3 + 2] = c;
    }
  });
  return { dims, joined, start, entries, atoms, cells, moves };
}

/**
 * Write entry `a` with each of the entries `from..to` within bonding distance
 * of it to `hits`, from `hits[n]` on; returns where the next pair goes.
 */
function notePartners(
  entries: Float32Array,
  a: number,
  from: number,
  to: number,
  scale: number,
  hits: Uint32Array,
  n: number,
): number {
  const x = entries[a * 4];
  const y = entries[a * 4 + 1];
  const z = entries[a * 4 + 2];
  const r = entries[a * 4 + 3];
  for (let b = from, p = b * 4; b < to; b++, p += 4) {
    const dx = entries[p] - x;
    const dy = entries[p + 1] - y;
    const dz = entries[p + 2] - z;
    const distSq = dx * dx + dy * dy + dz * dz;
    const cutoff = (r + entries[p + 3]) * scale;
    if (distSq <= cutoff * cutoff && distSq > MIN_DIST_SQ) {
      hits[n] = a;
      hits[n + 1] = b;
      n += 2;
    }
  }
  return n;
}

/**
 * Write to `hits` the pairs of entries within bonding distance of which the
 * first is in column (x, y) and the second in the same or an adjacent cell,
 * each pair once. Returns how many numbers that takes; those past the end of
 * `hits` are lost.
 */
function scanColumn(
  grid: AtomGrid,
  x: number,
  y: number,
  scale: number,
  hits: Uint32Array,
): number {
  const { start, entries, cells } = grid;
  const [, ny, nz] = grid.dims;
  // An atom looks at the rest of its own cell and the cell above it, and at
  // three cells in each of four neighbouring columns: the next one along y and
  // the three next along x. The other neighbours look at it. These are the
  // steps from its cell to the lowest of the three.
  const back = nz + 2 - 1;
  const right = (ny + 2) * (nz + 2) - 1;
  const rightFront = right - (nz + 2);
  const rightBack = right + (nz + 2);
  const bottom = cellIndex(x, y, 0, ny, nz);
  const end = start[bottom + nz];
  let n = 0;
  for (let a = start[bottom]; a < end; a++) {
    const c = cells[a];
    n = notePartners(entries, a, a + 1, start[c + 2], scale, hits, n);
    n = notePartners(entries, a, start[c + back], start[c + back + 3], scale, hits, n);
    n = notePartners(entries, a, start[c + rightFront], start[c + rightFront + 3], scale, hits, n);
    n = notePartners(entries, a, start[c + right], start[c + right + 3], scale, hits, n);
    n = notePartners(entries, a, start[c + rightBack], start[c + rightBack + 3], scale, hits, n);
  }
  return n;
}

/** Add the bonds between atoms in the same or adjacent cells of `grid`. */
function scanAdjacentCells(input: ScanInput, grid: AtomGrid, found: FoundBonds): void {
  const { elements, metals, scale, memory } = input;
  const { atoms, moves } = grid;
  let hits = memory.take("hits", Uint32Array, 4096);
  for (let x = 0; x < grid.dims[0]; x++) {
    for (let y = 0; y < grid.dims[1]; y++) {
      let n = scanColumn(grid, x, y, scale, hits);
      if (n > hits.length) {
        hits = memory.take("hits", Uint32Array, n);
        n = scanColumn(grid, x, y, scale, hits);
      }
      for (let k = 0; k < n; k += 2) {
        const b = hits[k + 1];
        const i = atoms[hits[k]];
        const j = atoms[b];
        // An atom does not bond with its own repeats.
        if (i === j || metals[elements[i]] & metals[elements[j]]) continue;
        found.add(i, j, moves[b * 3], moves[b * 3 + 1], moves[b * 3 + 2]);
      }
    }
  }
}

/**
 * Add the bonds of `search`, atoms whose cutoffs reach past the adjacent cells,
 * to any atom: each looks at every cell its longest bond can end in, going
 * round a periodic cell as often as that takes. A bond between two searched
 * atoms is added from the lower one.
 *
 * `toCells` maps a position to grid coordinates counted in cells:
 * `(x, y, z, 1) · toCells`, a 4 × 3 matrix stored by rows.
 */
function scanWithinReach(
  input: ScanInput,
  grid: AtomGrid,
  search: Uint32Array,
  toCells: readonly number[],
  found: FoundBonds,
): void {
  const { nAtoms, coords, elements, radii, scale, metals, box, memory } = input;
  const { start, entries, atoms, dims } = grid;
  const [nx, ny, nz] = dims;
  // Cells per Å across each pair of opposite faces.
  const cellsPerA = [0, 1, 2].map((k) => Math.hypot(toCells[k], toCells[k + 3], toCells[k + 6]));
  const searched = memory.take("searched", Uint8Array, nAtoms).fill(0, 0, nAtoms);
  for (let s = 0; s < search.length; s++) searched[search[s]] = 1;
  const lo = [0, 0, 0];
  const hi = [0, 0, 0];
  for (let s = 0; s < search.length; s++) {
    const i = search[s];
    const x = coords[i * 3];
    const y = coords[i * 3 + 1];
    const z = coords[i * 3 + 2];
    const ri = radii[elements[i]];
    const longest = (ri + input.plan.maxRadius) * scale * CELL_SLACK;
    for (let k = 0; k < 3; k++) {
      const at = x * toCells[k] + y * toCells[k + 3] + z * toCells[k + 6] + toCells[k + 9];
      lo[k] = Math.floor(at - longest * cellsPerA[k]);
      hi[k] = Math.floor(at + longest * cellsPerA[k]);
      // Without repeats, every cell holds different atoms: look at each once.
      if (!box) hi[k] = Math.min(hi[k], lo[k] + dims[k] - 1);
    }
    for (let cx = lo[0]; cx <= hi[0]; cx++) {
      const a = Math.floor(cx / nx);
      for (let cy = lo[1]; cy <= hi[1]; cy++) {
        const b = Math.floor(cy / ny);
        const bottom = cellIndex(cx - a * nx, cy - b * ny, 0, ny, nz);
        for (let c = Math.floor(lo[2] / nz); c * nz <= hi[2]; c++) {
          // Move this atom back instead of the column's atoms forward.
          const ox = box ? x - (a * box[0] + b * box[3] + c * box[6]) : x;
          const oy = box ? y - (a * box[1] + b * box[4] + c * box[7]) : y;
          const oz = box ? z - (a * box[2] + b * box[5] + c * box[8]) : z;
          const end = start[bottom + Math.min(hi[2] - c * nz, nz - 1) + 1];
          for (let e = start[bottom + Math.max(lo[2] - c * nz, 0)]; e < end; e++) {
            const j = atoms[e];
            if (j === i || (searched[j] === 1 && j < i)) continue;
            const dx = entries[e * 4] - ox;
            const dy = entries[e * 4 + 1] - oy;
            const dz = entries[e * 4 + 2] - oz;
            const distSq = dx * dx + dy * dy + dz * dz;
            const cutoff = (ri + radii[elements[j]]) * scale;
            if (!(distSq <= cutoff * cutoff && distSq > MIN_DIST_SQ)) continue;
            if (metals[elements[i]] & metals[elements[j]]) continue;
            found.add(i, j, a, b, c);
          }
        }
      }
    }
  }
}

/**
 * Put the lower atom of each bond first and order the bonds by their atoms, so
 * the list does not depend on where the atoms fell in the grid. `wraps` are the
 * box vectors taken off each atom before the scan (null without a cell).
 */
function orderBonds(
  found: FoundBonds,
  nAtoms: number,
  wraps: Int32Array | null,
  memory: WorkMemory,
): DistanceBonds {
  const { count, data } = found;
  // Counting sort by the lower atom; its few partners are inserted in order.
  const next = memory.take("first", Uint32Array, nAtoms + 1).fill(0, 0, nAtoms + 1);
  for (let k = 0; k < count * 5; k += 5) next[Math.min(data[k], data[k + 1]) + 1]++;
  for (let i = 0; i < nAtoms; i++) next[i + 1] += next[i];
  const pairs = new Uint32Array(count * 2);
  const shifts = wraps && new Int32Array(count * 3);
  for (let k = 0; k < count * 5; k += 5) {
    const i = data[k];
    const j = data[k + 1];
    const first = i < j ? i : j;
    const second = i < j ? j : i;
    let a = 0;
    let b = 0;
    let c = 0;
    if (wraps) {
      const sign = i < j ? 1 : -1;
      a = sign * (data[k + 2] + wraps[i * 3] - wraps[j * 3]);
      b = sign * (data[k + 3] + wraps[i * 3 + 1] - wraps[j * 3 + 1]);
      c = sign * (data[k + 4] + wraps[i * 3 + 2] - wraps[j * 3 + 2]);
    }
    let at = next[first]++;
    pairs[at * 2] = first;
    for (; at > 0 && pairs[at * 2 - 2] === first; at--) {
      const before = pairs[at * 2 - 1];
      if (before < second) break;
      // Repeats of one atom: by how far each is moved.
      if (before === second && shifts) {
        const s = at * 3 - 3;
        if ((shifts[s] - a || shifts[s + 1] - b || shifts[s + 2] - c) < 0) break;
      }
      pairs[at * 2 + 1] = before;
      if (shifts) shifts.copyWithin(at * 3, at * 3 - 3, at * 3);
    }
    pairs[at * 2 + 1] = second;
    if (shifts) {
      shifts[at * 3] = a;
      shifts[at * 3 + 1] = b;
      shifts[at * 3 + 2] = c;
    }
  }
  return { pairs, shifts };
}

/**
 * Every bond between two different atoms, by the distance between them:
 *   MIN_BOND_DIST < distance <= (r_i + r_j) * scale
 * with `r` the radius of `options.radiusSet` (covalent by default), or the
 * override in `options.radii` for that element; with covalent radii the two
 * atoms must also not both be metals unless `options.metalMetal`. A scale that
 * is not finite and positive finds no bonds.
 *
 * In a periodic cell the distance is to any repeat of the second atom, wherever
 * in space the file put the two, and an atom within reach of several repeats of
 * another has a bond with each.
 */
export function inferDistanceBonds(
  positions: Float32Array,
  elements: Uint8Array,
  nAtoms: number,
  scale: number = DEFAULT_BOND_SCALE,
  box: Float32Array | null = null,
  options: DistanceBondOptions = {},
): DistanceBonds {
  const inverse = box && isPhysicalCell(box, nAtoms) ? invert3x3(box) : null;
  if (nAtoms < 2 || !(scale > 0) || !Number.isFinite(scale)) {
    return { pairs: new Uint32Array(0), shifts: inverse && new Int32Array(0) };
  }
  // Single precision in bonds.rs, so that a pair at the cutoff bonds in both or
  // in neither.
  scale = Math.fround(scale);
  positions = measurable(positions, nAtoms);

  const memory = WorkMemory.current();
  const wraps = inverse && memory.take("wraps", Int32Array, nAtoms * 3);
  const found = new FoundBonds(memory, nAtoms);
  const radii = bondRadiusTable(options.radii, options.radiusSet);
  const plan = planDistanceScan(elements, nAtoms, scale, radii);
  const input: ScanInput = {
    nAtoms,
    coords: positions,
    elements,
    radii,
    scale,
    metals: options.radiusSet === "vdw" || options.metalMetal === true ? NO_METALS : METALS,
    plan,
    box: inverse && box,
    memory,
  };
  const cellOf = memory.take("cellOf", Uint32Array, nAtoms);
  let dims: [number, number, number];
  let joined: [boolean, boolean, boolean] = [true, true, true];
  let toCells: number[];
  let search = plan.wide;

  if (inverse) {
    // Cells split each box vector evenly, so a cell's width along axis a is
    // the spacing of the lattice planes spanned by the other two vectors
    // (volume / |b × c|), not |a| — in a skewed cell |a| overstates it.
    const { spacings } = cellShape(box!);
    dims = spacings.map((w) => Math.max(1, Math.floor(w / plan.cellSize))) as typeof dims;
    // A huge, mostly empty box: coarser cells (never finer than the cutoff)
    // keep the table proportional to the atoms. Wrapped atoms fill the box, so
    // there is no far-off outlier to make the cells crowded.
    const shrink = Math.cbrt((dims[0] * dims[1] * dims[2]) / maxCells(nAtoms));
    if (shrink > 1) dims = dims.map((n) => Math.max(1, Math.floor(n / shrink))) as typeof dims;
    toCells = Array.from({ length: 12 }, (_, m) => (m < 9 ? inverse[m] * dims[m % 3] : 0));
    input.coords = memory.take("coords", Float32Array, nAtoms * 3);
    moveIntoCell(positions, nAtoms, box!, inverse, dims, input.coords, wraps!, cellOf);
    // In a cell thinner than the cutoff, bonds reach past the adjacent repeats.
    if (Math.min(...spacings) < plan.cellSize) {
      search = new Uint32Array(nAtoms).map((_, i) => i);
    }
  } else {
    const { cellSize } = plan;
    const [lo, hi] = bounds(positions, nAtoms);
    const across = lo.map((v, k) => Math.max(1, Math.floor((hi[k] - v) / cellSize) + 1));
    dims = foldedDims(across, maxCells(nAtoms));
    joined = dims.map((n, k) => n < across[k]) as typeof joined;
    const [nx, ny, nz] = dims;
    for (let i = 0; i < nAtoms; i++) {
      // `>>> 0` puts an atom without a position (NaN) in the first cell.
      const cx = (((positions[i * 3] - lo[0]) / cellSize) >>> 0) % nx;
      const cy = (((positions[i * 3 + 1] - lo[1]) / cellSize) >>> 0) % ny;
      const cz = (((positions[i * 3 + 2] - lo[2]) / cellSize) >>> 0) % nz;
      cellOf[i] = cellIndex(cx, cy, cz, ny, nz);
    }
    const w = 1 / cellSize;
    toCells = [w, 0, 0, 0, w, 0, 0, 0, w, -lo[0] * w, -lo[1] * w, -lo[2] * w];
  }

  const grid = fillGrid(input, cellOf, dims, joined);
  if (search.length < nAtoms) scanAdjacentCells(input, grid, found);
  if (search.length > 0) scanWithinReach(input, grid, search, toCells, found);
  return orderBonds(found, nAtoms, wraps, memory);
}

/**
 * True for a cell that atoms can repeat in: not a placeholder ("1 × 1 × 1 Å")
 * holding more atoms than any matter packs into that volume, or so thin that
 * an atom would sit on top of its own repeat. Bonds are looked for without
 * repeats then; with them, every atom would bond with every other many times.
 */
function isPhysicalCell(box: Float32Array, nAtoms: number): boolean {
  const { volume, spacings } = cellShape(box);
  return volume > nAtoms * MIN_ATOM_VOLUME && Math.min(...spacings) > MIN_BOND_DIST;
}

/**
 * Move every atom by whole box vectors into the home cell. Its position there
 * goes to `coords`, the vectors taken off to `wraps`, its grid cell to `cellOf`.
 *
 * The scan compares coordinates that differ by the box vectors of a border
 * cell, so they have to lie in the home cell; a crystal's symmetry copies or a
 * whole molecule's atoms may not (Issue #558).
 */
function moveIntoCell(
  positions: Float32Array,
  nAtoms: number,
  box: Float32Array,
  inverse: Float32Array,
  dims: AtomGrid["dims"],
  coords: Float32Array,
  wraps: Int32Array,
  cellOf: Uint32Array,
): void {
  const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = box;
  const [i0, i1, i2, i3, i4, i5, i6, i7, i8] = inverse;
  const [nx, ny, nz] = dims;
  for (let i = 0, k = 0; i < nAtoms; i++, k += 3) {
    const x = positions[k];
    const y = positions[k + 1];
    const z = positions[k + 2];
    const fx = i0 * x + i3 * y + i6 * z;
    const fy = i1 * x + i4 * y + i7 * z;
    const fz = i2 * x + i5 * y + i8 * z;
    const a = Math.floor(fx);
    const b = Math.floor(fy);
    const c = Math.floor(fz);
    coords[k] = x - (a * b0 + b * b3 + c * b6);
    coords[k + 1] = y - (a * b1 + b * b4 + c * b7);
    coords[k + 2] = z - (a * b2 + b * b5 + c * b8);
    wraps[k] = a;
    wraps[k + 1] = b;
    wraps[k + 2] = c;
    // `fx - a` can round up to exactly 1; `| 0` puts an atom without a
    // position (NaN) in the first cell.
    const cx = Math.min(((fx - a) * nx) | 0, nx - 1);
    const cy = Math.min(((fy - b) * ny) | 0, ny - 1);
    const cz = Math.min(((fz - c) * nz) | 0, nz - 1);
    cellOf[i] = cellIndex(cx, cy, cz, ny, nz);
  }
}

/**
 * Cells to keep along each axis of a structure that is `across` cells wide: all
 * of them if that makes at most `limit` cells. Otherwise the longest axes are
 * folded, cell `c` lying on cell `c mod n`, which costs nothing but a few more
 * pairs to test: the parts of a structure that fall on one another are far
 * apart in space, and it has only a fraction of an atom per cell.
 */
function foldedDims(across: number[], limit: number): [number, number, number] {
  const dims = across.map((n) => Math.min(n, limit)) as [number, number, number];
  while (dims[0] * dims[1] * dims[2] > limit) {
    const longest = dims.indexOf(Math.max(...dims));
    dims[longest] = Math.floor(dims[longest] / 2);
  }
  return dims;
}

/**
 * `positions`, with those that no bond can be measured by replaced by NaN, which
 * is within no distance of anything.
 */
function measurable(positions: Float32Array, nAtoms: number): Float32Array {
  const isGood = (v: number): boolean => Math.abs(v) < MAX_COORDINATE;
  let good = 0;
  while (good < nAtoms * 3 && isGood(positions[good])) good++;
  if (good === nAtoms * 3) return positions;
  const measured = positions.slice(0, nAtoms * 3);
  for (let i = 0; i < measured.length; i += 3) {
    if (!measured.subarray(i, i + 3).every(isGood)) measured.fill(NaN, i, i + 3);
  }
  return measured;
}

/** Smallest and largest coordinate along each axis, leaving out NaN. */
function bounds(positions: Float32Array, nAtoms: number): [number[], number[]] {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < nAtoms; i++) {
      const v = positions[i * 3 + k];
      if (v < lo[k]) lo[k] = v;
      if (v > hi[k]) hi[k] = v;
    }
  }
  return [lo, hi];
}

/**
 * The atom pairs of {@link inferDistanceBonds}, `[i0, j0, i1, j1, …]`, each
 * once however many repeats of one atom bond with the other.
 */
export function inferBondsDistanceJS(
  positions: Float32Array,
  elements: Uint8Array,
  nAtoms: number,
  scale: number = DEFAULT_BOND_SCALE,
  box: Float32Array | null = null,
  options: DistanceBondOptions = {},
): Uint32Array {
  const { pairs } = inferDistanceBonds(positions, elements, nAtoms, scale, box, options);
  let n = 0;
  for (let k = 0; k < pairs.length; k += 2) {
    if (n > 0 && pairs[k] === pairs[n - 2] && pairs[k + 1] === pairs[n - 1]) continue;
    pairs[n++] = pairs[k];
    pairs[n++] = pairs[k + 1];
  }
  return n === pairs.length ? pairs : pairs.slice(0, n);
}

/**
 * Volume of the cell spanned by `box` (row vectors a, b, c) and its width along
 * each axis: the spacing of the lattice planes parallel to the other two
 * vectors, `volume / |b × c|` for a, and so on.
 */
function cellShape(box: Float32Array): { volume: number; spacings: [number, number, number] } {
  const [ax, ay, az, bx, by, bz, cx, cy, cz] = box;
  const bc = [by * cz - bz * cy, bz * cx - bx * cz, bx * cy - by * cx];
  const ca = [cy * az - cz * ay, cz * ax - cx * az, cx * ay - cy * ax];
  const ab = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
  const volume = Math.abs(ax * bc[0] + ay * bc[1] + az * bc[2]);
  const len = (v: number[]): number => Math.hypot(v[0], v[1], v[2]);
  return { volume, spacings: [volume / len(bc), volume / len(ca), volume / len(ab)] };
}
