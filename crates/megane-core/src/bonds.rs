/// Distance-based bond inference using cell-list spatial search.
///
/// Two atoms bond when `MIN_BOND_DIST < d <= (r_i + r_j) * scale`, where `r`
/// is the covalent radius of Cordero et al. 2008 ([`covalent_radius`], the
/// same table as ASE's `ase.data.covalent_radii`) unless a [`BondRadii`]
/// overrides it for that element — except that, unless the criterion allows
/// it, two metal atoms ([`is_metal`]) never bond. Every parser that has to
/// infer bonds and the Add Bond node's "distance" source share this
/// [`BondCriterion`].
///
/// The search is a cell list, O(N) in the atoms, built for speed (it also runs
/// for every frame of a trajectory whose atoms change):
/// - Atoms are copied into cell order with the radius next to the position: the
///   scan reads memory front to back and looks nothing up per pair.
/// - A periodic cell's repeats are laid out as extra atoms around the grid
///   ([`AtomGrid`]), so the scan is one loop with no periodic arithmetic in it.
/// - Bonds are ordered by atom number at the end, so the order does not depend
///   on where the atoms fell in the grid.
///
/// `src/parsers/inferBondsJS.ts` is a deliberate JS port of
/// [`scan_distance_bonds`] for the browser's synchronous executor path — keep
/// the two in sync (any cutoff/tolerance or algorithm change lands in both in
/// the same commit). Both compute in double precision from single-precision
/// positions, so that they find exactly the same bonds.
use std::borrow::Cow;
use std::collections::HashSet;

use crate::atomic::{covalent_radius, is_metal, vdw_radius};

/// Default scale on the covalent-radius sum (`DEFAULT_BOND_SCALE` in
/// `src/parsers/inferBondsJS.ts`).
pub const DEFAULT_BOND_SCALE: f32 = 1.3;
/// Default scale on the van der Waals radius sum of the "vdw" radius set
/// (`DEFAULT_VDW_BOND_SCALE` in `src/parsers/inferBondsJS.ts`).
pub const DEFAULT_VDW_BOND_SCALE: f32 = 0.6;
const MIN_BOND_DIST: f64 = 0.4;
/// Å³ an atom takes at least; the densest matter, compressed hydrogen, is near 1.
const MIN_ATOM_VOLUME: f64 = 0.5;
/// An atom this many Å out has no position to measure a bond by: `f32` steps are
/// 1 Å there.
const MAX_COORDINATE: f32 = 1e7;

/// Bonding radius in Å for every atomic number 0..=255: the covalent radius
/// ([`covalent_radius`]) or, for the legacy "vdw" set, the van der Waals
/// radius ([`vdw_radius`]), unless overridden for that element.
#[derive(Clone, Debug, PartialEq)]
pub struct BondRadii([f32; 256]);

impl BondRadii {
    /// The covalent radii, with no overrides.
    pub fn covalent() -> Self {
        BondRadii(std::array::from_fn(|z| covalent_radius(z as u8)))
    }

    /// The van der Waals radii (the "vdw" set), with no overrides.
    pub fn vdw() -> Self {
        BondRadii(std::array::from_fn(|z| vdw_radius(z as u8)))
    }

    /// The covalent radii with `overrides` — `(atomic number, radius in Å)` —
    /// applied. A radius that is not finite and positive is ignored.
    pub fn with_overrides(overrides: &[(u8, f32)]) -> Self {
        Self::covalent().overridden(overrides)
    }

    /// These radii with `overrides` applied (see [`BondRadii::with_overrides`]).
    pub fn overridden(mut self, overrides: &[(u8, f32)]) -> Self {
        for &(z, r) in overrides {
            if r.is_finite() && r > 0.0 {
                self.0[z as usize] = r;
            }
        }
        self
    }

    /// The bonding radius of atomic number `z`.
    pub fn get(&self, z: u8) -> f32 {
        self.0[z as usize]
    }
}

impl Default for BondRadii {
    fn default() -> Self {
        Self::covalent()
    }
}

/// When two atoms are bonded by distance: within `(r_i + r_j) * scale` (and
/// beyond `MIN_BOND_DIST`), and not both metals unless `metal_metal` is set.
#[derive(Clone, Debug, PartialEq)]
pub struct BondCriterion {
    pub radii: BondRadii,
    pub scale: f32,
    pub metal_metal: bool,
}

impl Default for BondCriterion {
    /// Covalent radii at [`DEFAULT_BOND_SCALE`], no metal–metal bonds.
    fn default() -> Self {
        BondCriterion {
            radii: BondRadii::covalent(),
            scale: DEFAULT_BOND_SCALE,
            metal_metal: false,
        }
    }
}

impl BondCriterion {
    /// The legacy criterion of the "vdw" radius set: van der Waals radii (with
    /// `overrides`) at `scale`, metal pairs included — what distance bonds
    /// were before covalent radii.
    pub fn vdw(scale: f32, overrides: &[(u8, f32)]) -> Self {
        BondCriterion {
            radii: BondRadii::vdw().overridden(overrides),
            scale,
            metal_metal: true,
        }
    }

    /// The bonding cutoff in Å for elements `zi` and `zj` (0 for a pair the
    /// criterion never bonds).
    pub fn cutoff(&self, zi: u8, zj: u8) -> f64 {
        if self.keeps_apart(zi, zj) {
            return 0.0;
        }
        (self.radii.get(zi) as f64 + self.radii.get(zj) as f64) * self.scale as f64
    }

    /// Whether elements `zi` and `zj` do not bond at any distance: two metals.
    fn keeps_apart(&self, zi: u8, zj: u8) -> bool {
        !self.metal_metal && is_metal(zi) && is_metal(zj)
    }

    /// Whether elements `zi` and `zj` at squared distance `dist_sq` are bonded.
    pub fn bonded(&self, zi: u8, zj: u8, dist_sq: f64) -> bool {
        let cutoff = self.cutoff(zi, zj);
        dist_sq > MIN_BOND_DIST * MIN_BOND_DIST && dist_sq <= cutoff * cutoff
    }

    /// Whether the scale is usable (finite and positive).
    fn is_usable(&self) -> bool {
        self.scale.is_finite() && self.scale > 0.0
    }
}

/// Cells a grid has at most: a few per atom plus a floor for small systems. A
/// grid spans the bounding box, so without a limit one atom far from the rest (a
/// 9999 Å placeholder) would ask for billions of cells.
/// `src/parsers/inferBondsJS.ts` uses the same bound.
fn max_cells(n_atoms: usize) -> usize {
    n_atoms.saturating_mul(8).saturating_add(4096)
}

/// Range of the cell edge for ordinary atoms: the widest cutoff that fits, 1.72 Å
/// for water and 1.98 Å with carbon. [`ScanPlan`] goes past it only when the
/// cutoffs of many atoms need it. It only affects speed, never which bonds are
/// found.
const MIN_CELL_SIZE: f32 = 1.5;
const BASE_CELL_SIZE: f32 = 2.0;

/// Relative slack on a cutoff-sized cell, so a pair sitting exactly at the
/// cutoff cannot round into a cell one step further away.
const CELL_SLACK: f32 = 1.001;

/// At most `1 / WIDE_ATOM_SHARE` of the atoms may be "wide" (see [`ScanPlan`]).
const WIDE_ATOM_SHARE: usize = 8;

/// How the cell-list scan finds every pair within `(r_i + r_j) * scale`.
///
/// The scan only pairs atoms in the same or adjacent cells, so it is exact only
/// when every cutoff fits in one cell. Heavy atoms have cutoffs wider than
/// organic matter's (Na–Na 4.32 Å and K–K 5.28 Å), and widening every cell to
/// the largest one would be exact but slow — one K⁺ in a water box would make
/// every cell 5.3 Å wide — so the cell is sized for all but a small minority of
/// *wide* atoms, which instead search as many cells as their longest bond can
/// cross.
struct ScanPlan {
    cell_size: f32,
    /// Indices of the wide atoms, ascending.
    wide: Vec<u32>,
    /// Bonding radius per element, NaN for the wide ones: no pair passes with it.
    scan_radii: [f32; 256],
    /// Widest radius present.
    max_radius: f32,
}

impl ScanPlan {
    fn new(elements: &[u8], radii: &BondRadii, scale: f32) -> Self {
        let cutoff = |r: f32| 2.0 * r * scale * CELL_SLACK;
        let mut counts = [0usize; 256];
        for &e in elements {
            counts[e as usize] += 1;
        }
        // Elements present, widest radius first.
        let mut present: Vec<(f32, usize)> = (0..256)
            .filter(|&z| counts[z] > 0)
            .map(|z| (radii.get(z as u8), counts[z]))
            .collect();
        present.sort_by(|a, b| b.0.total_cmp(&a.0));

        // The widest cutoff that fits in a base cell, or in a larger one when
        // more than a small minority of the atoms would not.
        let budget = elements.len() / WIDE_ATOM_SHARE;
        let mut cell_size = MIN_CELL_SIZE;
        let mut outside = 0;
        for &(r, count) in &present {
            outside += count;
            if cutoff(r) <= BASE_CELL_SIZE || outside > budget {
                cell_size = cutoff(r).max(MIN_CELL_SIZE);
                break;
            }
        }

        let scan_radii: [f32; 256] = std::array::from_fn(|z| {
            let r = radii.get(z as u8);
            if cutoff(r) > cell_size {
                f32::NAN
            } else {
                r
            }
        });
        ScanPlan {
            cell_size,
            wide: (0..elements.len() as u32)
                .filter(|&i| scan_radii[elements[i as usize] as usize].is_nan())
                .collect(),
            scan_radii,
            max_radius: present.first().map_or(0.0, |&(r, _)| r),
        }
    }
}

/// Atoms sorted into `dims` cells inside a border one cell thick, so a scan can
/// look at every neighbour without asking whether it exists. Along an axis where
/// the first cell comes after the last (`joined` in [`AtomGrid::new`]), the
/// border repeats the cells at the opposite face, in a periodic cell moved by
/// whole box vectors; otherwise it is empty. No scan looks down the x axis, so
/// there is no border on that side.
struct AtomGrid {
    /// Cells along each axis, without the border.
    dims: [usize; 3],
    /// `start[c]..start[c + 1]` are the entries in cell `c` (see [`cell_index`]).
    start: Vec<u32>,
    /// x, y, z and the bonding radius (NaN for a wide atom).
    entries: Vec<[f32; 4]>,
    /// The atom of each entry.
    atoms: Vec<u32>,
    /// The cell of each entry; not set in the border.
    cells: Vec<u32>,
    /// How many of each cell vector (a, b, c) a border entry was moved by.
    moves: Vec<[i8; 3]>,
}

/// Index of a cell in a bordered grid of `dims` cells; the border is at -1 and
/// at the cell count.
fn cell_index([x, y, z]: [i64; 3], dims: [usize; 3]) -> usize {
    let [_, ny, nz] = dims.map(|n| n as i64);
    ((x * (ny + 2) + y + 1) * (nz + 2) + z + 1) as usize
}

/// Call `visit` for every border cell that repeats another cell, with that cell
/// and the number of times each axis was gone round to get from one to the other.
fn each_border_cell(
    dims: [usize; 3],
    joined: [bool; 3],
    mut visit: impl FnMut(usize, usize, [i64; 3]),
) {
    let [nx, ny, nz] = dims.map(|n| n as i64);
    let [jx, jy, jz] = joined.map(i64::from);
    // -1 below the grid, 1 above it, 0 inside.
    let turn = |v: i64, n: i64| i64::from(v == n) - i64::from(v < 0);
    for x in 0..nx + jx {
        for y in -jy..ny + jy {
            let mut z = -jz;
            while z < nz + jz {
                let turns = [turn(x, nx), turn(y, ny), turn(z, nz)];
                if turns == [0, 0, 0] {
                    z = nz; // the column's inner cells are no border
                    continue;
                }
                let inner = [x - turns[0] * nx, y - turns[1] * ny, z - turns[2] * nz];
                visit(cell_index([x, y, z], dims), cell_index(inner, dims), turns);
                z += 1;
            }
        }
    }
}

impl AtomGrid {
    /// Sort the atoms of `scan` into a bordered grid; `cell_of[i]` is the cell of
    /// atom `i`.
    fn new(scan: &DistanceScan, cell_of: &[u32], dims: [usize; 3], joined: [bool; 3]) -> Self {
        // Counting sort: a border cell holds as many entries as the cell it repeats.
        let n_cells = cell_index(dims.map(|n| n as i64), dims) + 1;
        let mut start = vec![0u32; n_cells + 1];
        for &c in cell_of {
            start[c as usize + 1] += 1;
        }
        each_border_cell(dims, joined, |border, inner, _| {
            start[border + 1] = start[inner + 1];
        });
        for c in 0..n_cells {
            start[c + 1] += start[c];
        }

        let n_entries = start[n_cells] as usize;
        let mut entries = vec![[0f32; 4]; n_entries];
        let mut atoms = vec![0u32; n_entries];
        let mut cells = vec![0u32; n_entries];
        let mut moves = vec![[0i8; 3]; n_entries];
        let mut next = start.clone();
        for (i, (&c, p)) in cell_of
            .iter()
            .zip(scan.coords.as_chunks::<3>().0)
            .enumerate()
        {
            let at = next[c as usize] as usize;
            next[c as usize] += 1;
            let radius = scan.plan.scan_radii[scan.elements[i] as usize];
            entries[at] = [p[0], p[1], p[2], radius];
            atoms[at] = i as u32;
            cells[at] = c;
        }
        each_border_cell(dims, joined, |border, inner, turns| {
            let from = start[inner] as usize..start[inner + 1] as usize;
            if from.is_empty() {
                return;
            }
            let shift = scan.cell.map_or([0.0; 3], |cell| cell.shift(turns));
            for (at, from) in (start[border] as usize..).zip(from) {
                let [x, y, z, r] = entries[from];
                entries[at] = [
                    (x as f64 + shift[0]) as f32,
                    (y as f64 + shift[1]) as f32,
                    (z as f64 + shift[2]) as f32,
                    r,
                ];
                atoms[at] = atoms[from];
                moves[at] = turns.map(|n| n as i8);
            }
        });
        AtomGrid {
            dims,
            start,
            entries,
            atoms,
            cells,
            moves,
        }
    }
}

/// A cell that atoms repeat in.
struct PeriodicCell<'a> {
    /// The vectors a, b and c, one per row.
    matrix: &'a [f32; 9],
    inverse: [f32; 9],
}

impl<'a> PeriodicCell<'a> {
    /// `None` for a cell that `n_atoms` atoms cannot repeat in: a placeholder
    /// ("1 × 1 × 1 Å") holding more atoms than any matter packs into that volume,
    /// or one so thin that an atom would sit on top of its own repeat. Bonds are
    /// looked for without repeats then; with them, every atom would bond with
    /// every other.
    fn new(matrix: &'a [f32; 9], n_atoms: usize) -> Option<Self> {
        let (volume, spacings) = cell_shape(matrix);
        let fits = volume > n_atoms as f64 * MIN_ATOM_VOLUME
            && spacings.iter().all(|&w| w > MIN_BOND_DIST);
        let inverse = invert3x3(matrix).filter(|_| fits)?;
        Some(PeriodicCell { matrix, inverse })
    }

    /// The vectors a, b and c added up, `n` of each.
    fn shift(&self, n: [i64; 3]) -> [f64; 3] {
        [0, 1, 2].map(|k| {
            (0..3)
                .map(|v| n[v] as f64 * self.matrix[v * 3 + k] as f64)
                .sum()
        })
    }

    /// The position `p` counted in cell vectors. Its integer part says how many
    /// of them lie between the home cell and `p`.
    fn fractional(&self, p: &[f32; 3]) -> [f64; 3] {
        std::array::from_fn(|k| {
            (0..3)
                .map(|m| p[m] as f64 * self.inverse[m * 3 + k] as f64)
                .sum()
        })
    }
}

/// Called with each bond a scan finds: its two atoms, and by how many of each cell
/// vector the second one's repeat is moved.
type FoundBond<'a> = &'a mut dyn FnMut(u32, u32, [i32; 3]);

/// What a scan needs: the atoms, and when two of them are bonded.
struct DistanceScan<'a> {
    /// Atom positions; inside the cell when there is one.
    coords: Cow<'a, [f32]>,
    elements: &'a [u8],
    criterion: &'a BondCriterion,
    plan: ScanPlan,
    /// The cell whose repeats count too.
    cell: Option<&'a PeriodicCell<'a>>,
}

impl DistanceScan<'_> {
    /// Pass the bonds between atoms in the same or adjacent cells of `grid` to
    /// `found` (see [`scan_distance_bonds`]).
    fn adjacent_cells(&self, grid: &AtomGrid, found: FoundBond) {
        let AtomGrid {
            dims,
            start,
            entries,
            atoms,
            cells,
            moves,
        } = grid;
        let [nx, ny, nz] = *dims;
        let scale = self.criterion.scale as f64;
        // An atom looks at the rest of its own cell and the cell above it, and at
        // three cells in each of four neighbouring columns: the next one along y
        // and the three next along x. The other neighbours look at it. These are
        // the steps from its cell to the lowest of the three.
        let right = (ny + 2) * (nz + 2) - 1;
        let columns = [nz + 1, right - (nz + 2), right, right + (nz + 2)];
        for x in 0..nx {
            for y in 0..ny {
                let bottom = cell_index([x as i64, y as i64, 0], *dims);
                for a in start[bottom] as usize..start[bottom + nz] as usize {
                    let [x, y, z, r] = entries[a].map(f64::from);
                    let i = atoms[a];
                    let mut look_at = |from: usize, to: usize| {
                        for (b, e) in (from..to).zip(&entries[from..to]) {
                            let e = e.map(f64::from);
                            let (dx, dy, dz) = (e[0] - x, e[1] - y, e[2] - z);
                            let dist_sq = dx * dx + dy * dy + dz * dz;
                            let cutoff = (r + e[3]) * scale;
                            if dist_sq <= cutoff * cutoff && dist_sq > MIN_BOND_DIST * MIN_BOND_DIST
                            {
                                let j = atoms[b];
                                let (zi, zj) =
                                    (self.elements[i as usize], self.elements[j as usize]);
                                // An atom does not bond with its own repeats.
                                if i != j && !self.criterion.keeps_apart(zi, zj) {
                                    found(i, j, moves[b].map(i32::from));
                                }
                            }
                        }
                    };
                    let c = cells[a] as usize;
                    look_at(a + 1, start[c + 2] as usize);
                    for step in columns {
                        look_at(start[c + step] as usize, start[c + step + 3] as usize);
                    }
                }
            }
        }
    }

    /// Pass the bonds of `search`, atoms whose cutoffs reach past the adjacent
    /// cells, to `found`: each looks at every cell its longest bond can end in,
    /// going round a periodic cell as often as that takes. A bond between two
    /// searched atoms is found from the lower one.
    ///
    /// `to_cells` maps a position to grid coordinates counted in cells:
    /// `(x, y, z, 1) · to_cells`, a 4 × 3 matrix stored by rows.
    fn within_reach(
        &self,
        grid: &AtomGrid,
        search: &[u32],
        to_cells: &[f64; 12],
        found: FoundBond,
    ) {
        let [nx, ny, nz] = grid.dims.map(|n| n as i64);
        // Cells per Å across each pair of opposite faces.
        let cells_per_a = [0, 1, 2].map(|k| {
            let squares = [0, 3, 6].map(|row| to_cells[row + k] * to_cells[row + k]);
            squares.iter().sum::<f64>().sqrt()
        });
        let mut searched = vec![false; self.elements.len()];
        for &i in search {
            searched[i as usize] = true;
        }
        for &i in search {
            let p: [f32; 3] = std::array::from_fn(|k| self.coords[i as usize * 3 + k]);
            let zi = self.elements[i as usize];
            let longest = (self.criterion.radii.get(zi) + self.plan.max_radius)
                * self.criterion.scale
                * CELL_SLACK;
            let [xs, ys, zs] = [0, 1, 2].map(|k| {
                let at = (0..3)
                    .map(|m| p[m] as f64 * to_cells[m * 3 + k])
                    .sum::<f64>()
                    + to_cells[9 + k];
                let reach = longest as f64 * cells_per_a[k];
                let lo = (at - reach).floor() as i64;
                let hi = (at + reach).floor() as i64;
                // Without repeats, every cell holds different atoms: look at each once.
                let once = lo + grid.dims[k] as i64 - 1;
                lo..=if self.cell.is_some() {
                    hi
                } else {
                    hi.min(once)
                }
            });
            for x in xs {
                let a = x.div_euclid(nx);
                for y in ys.clone() {
                    let b = y.div_euclid(ny);
                    let bottom = cell_index([x - a * nx, y - b * ny, 0], grid.dims);
                    for c in zs.start().div_euclid(nz)..=zs.end().div_euclid(nz) {
                        // Move this atom back instead of the column's atoms forward.
                        let shift = self.cell.map_or([0.0; 3], |cell| cell.shift([a, b, c]));
                        let from: [f64; 3] = std::array::from_fn(|k| p[k] as f64 - shift[k]);
                        let lowest = (zs.start() - c * nz).max(0) as usize;
                        let highest = (zs.end() - c * nz).min(nz - 1) as usize;
                        let first = grid.start[bottom + lowest] as usize;
                        let last = grid.start[bottom + highest + 1] as usize;
                        for (e, &j) in grid.entries[first..last]
                            .iter()
                            .zip(&grid.atoms[first..last])
                        {
                            if j == i || (searched[j as usize] && j < i) {
                                continue;
                            }
                            let [dx, dy, dz] = [0, 1, 2].map(|k| e[k] as f64 - from[k]);
                            let dist_sq = dx * dx + dy * dy + dz * dz;
                            if self
                                .criterion
                                .bonded(zi, self.elements[j as usize], dist_sq)
                            {
                                found(i, j, [a, b, c].map(|n| n as i32));
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Invert a row-major 3×3 matrix. Returns None if singular.
fn invert3x3(m: &[f32; 9]) -> Option<[f32; 9]> {
    let [a, b, c, d, e, f, g, h, i] = m.map(f64::from);
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if det.abs() < 1e-12 {
        return None;
    }
    let inv = 1.0 / det;
    Some(
        [
            (e * i - f * h) * inv,
            (c * h - b * i) * inv,
            (b * f - c * e) * inv,
            (f * g - d * i) * inv,
            (a * i - c * g) * inv,
            (c * d - a * f) * inv,
            (d * h - e * g) * inv,
            (b * g - a * h) * inv,
            (a * e - b * d) * inv,
        ]
        .map(|v| v as f32),
    )
}

/// Shift each bonded molecule by whole lattice vectors so that no covalent bond
/// spans the periodic boundary — i.e. every connected component becomes
/// spatially contiguous.
///
/// Many CIFs list every atom wrapped into the `[0,1)` fractional cell, which
/// physically splits a molecule that straddles a face: two bonded atoms then
/// sit ~one lattice vector apart in Cartesian space. Distance-based bond
/// inference (`infer_bonds`) is not periodic, so it drops those cross-boundary
/// bonds — the molecule renders broken (Issue #558). Running this first makes
/// the molecule whole, so ordinary (non-periodic) inference finds every bond
/// and the bond cylinders render at their true short length rather than across
/// the cell.
///
/// Connectivity for the unwrap is determined with the minimum-image convention
/// using the same default [`BondCriterion`] as `infer_bonds`, so exactly the
/// bonds that inference would otherwise find (were the molecule contiguous) are
/// used to knit each component together. A finite molecule has a consistent
/// lattice shift for every path through its bond graph. An extended periodic
/// network has at least one cycle with non-zero lattice winding; such a component
/// cannot be made whole in a single image and is deliberately left in the home
/// cell. Atoms with no bonds, periodic networks, and molecules that are already
/// whole are therefore untouched. Positions are modified in place. The unit cell
/// is unchanged, so a finite whole molecule may poke slightly outside the
/// `[0,1)` box (the standard VESTA/Mercury depiction).
pub fn unwrap_molecules(positions: &mut [f32], elements: &[u8], box_matrix: &[f32; 9]) {
    let n = elements.len();
    if n < 2 {
        return;
    }
    let criterion = BondCriterion::default();
    let minv = match invert3x3(box_matrix) {
        Some(m) => m,
        None => return,
    };

    let frac = |i: usize, p: &[f32]| -> (f32, f32, f32) {
        let (x, y, z) = (p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
        (
            x * minv[0] + y * minv[3] + z * minv[6],
            x * minv[1] + y * minv[4] + z * minv[7],
            x * minv[2] + y * minv[5] + z * minv[8],
        )
    };

    // Adjacency with the integer lattice shift that brings the neighbour's
    // minimum image next to the current atom. Asymmetric units are small, so a
    // brute-force O(n²) scan is cheap and avoids periodic cell-list bookkeeping.
    let mut adj: Vec<Vec<(usize, [i32; 3])>> = vec![Vec::new(); n];
    for i in 0..n {
        let (fi0, fi1, fi2) = frac(i, positions);
        for j in (i + 1)..n {
            let (fj0, fj1, fj2) = frac(j, positions);
            let (mut d0, mut d1, mut d2) = (fj0 - fi0, fj1 - fi1, fj2 - fi2);
            let (n0, n1, n2) = (d0.round(), d1.round(), d2.round());
            d0 -= n0;
            d1 -= n1;
            d2 -= n2;
            let cx = d0 * box_matrix[0] + d1 * box_matrix[3] + d2 * box_matrix[6];
            let cy = d0 * box_matrix[1] + d1 * box_matrix[4] + d2 * box_matrix[7];
            let cz = d0 * box_matrix[2] + d1 * box_matrix[5] + d2 * box_matrix[8];
            let dist_sq = cx * cx + cy * cy + cz * cz;
            if criterion.bonded(elements[i], elements[j], dist_sq as f64) {
                // To place j's minimum image next to i, shift j by -n lattice
                // vectors; the reverse edge shifts i by +n relative to j.
                adj[i].push((j, [-(n0 as i32), -(n1 as i32), -(n2 as i32)]));
                adj[j].push((i, [n0 as i32, n1 as i32, n2 as i32]));
            }
        }
    }

    // Flood-fill each connected component, accumulating lattice shifts so a
    // finite molecule is expressed in one image. The seed atom stays put. If an
    // already visited atom is reached with a different shift, the component has
    // a non-zero periodic winding and is an extended network rather than a
    // finite molecule. Reset every shift in that component so its crystallographic
    // coordinates remain in the home cell.
    let mut shift = vec![[0i32; 3]; n];
    let mut visited = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    for start in 0..n {
        if visited[start] {
            continue;
        }
        visited[start] = true;
        stack.push(start);
        let mut component = Vec::new();
        let mut has_periodic_winding = false;
        while let Some(i) = stack.pop() {
            component.push(i);
            for &(j, s) in &adj[i] {
                let expected = [shift[i][0] + s[0], shift[i][1] + s[1], shift[i][2] + s[2]];
                if !visited[j] {
                    visited[j] = true;
                    shift[j] = expected;
                    stack.push(j);
                } else if shift[j] != expected {
                    has_periodic_winding = true;
                }
            }
        }
        if has_periodic_winding {
            for i in component {
                shift[i] = [0, 0, 0];
            }
        }
    }

    for i in 0..n {
        let s = shift[i];
        if s == [0, 0, 0] {
            continue;
        }
        let (sf0, sf1, sf2) = (s[0] as f32, s[1] as f32, s[2] as f32);
        positions[i * 3] += sf0 * box_matrix[0] + sf1 * box_matrix[3] + sf2 * box_matrix[6];
        positions[i * 3 + 1] += sf0 * box_matrix[1] + sf1 * box_matrix[4] + sf2 * box_matrix[7];
        positions[i * 3 + 2] += sf0 * box_matrix[2] + sf1 * box_matrix[5] + sf2 * box_matrix[8];
    }
}

/// Infer bonds using a cell-list (spatial hashing) approach with the default
/// [`BondCriterion`], skipping the pairs in `existing_bonds`. This is what a
/// parser uses for a format that carries no connectivity.
pub fn infer_bonds(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    existing_bonds: &HashSet<(u32, u32)>,
) -> Vec<(u32, u32)> {
    let criterion = BondCriterion::default();
    let mut bonds = bonded_pairs(positions, elements, n_atoms, &criterion, None);
    bonds.retain(|bond| !existing_bonds.contains(bond));
    bonds
}

/// Infer bonds by distance with a caller-chosen [`BondCriterion`] (the Add
/// Bond node's "distance" source). A scale that is not finite and positive
/// finds no bonds.
pub fn infer_bonds_distance(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    criterion: &BondCriterion,
) -> Vec<(u32, u32)> {
    bonded_pairs(positions, elements, n_atoms, criterion, None)
}

/// Infer covalent bonds across the faces of a periodic cell, without moving atoms
/// out of it: two atoms bond when any repeat of one is within bonding distance
/// of the other. Skips the pairs in `existing_bonds`; a pair bonded through
/// several repeats is listed once. A cell atoms cannot repeat in (see
/// [`PeriodicCell::new`]) is ignored.
pub fn infer_bonds_periodic(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    existing_bonds: &HashSet<(u32, u32)>,
    box_matrix: &[f32; 9],
) -> Vec<(u32, u32)> {
    let criterion = BondCriterion::default();
    let mut bonds = bonded_pairs(positions, elements, n_atoms, &criterion, Some(box_matrix));
    bonds.retain(|bond| !existing_bonds.contains(bond));
    bonds
}

/// The atom pairs bonded under `criterion`, `(i, j)` with `i < j`, ordered by
/// `i`, then `j`.
fn bonded_pairs(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    criterion: &BondCriterion,
    box_matrix: Option<&[f32; 9]>,
) -> Vec<(u32, u32)> {
    let cell = box_matrix.and_then(|m| PeriodicCell::new(m, n_atoms));
    let mut bonds = Vec::with_capacity(n_atoms);
    scan_distance_bonds(
        positions,
        elements,
        n_atoms,
        criterion,
        cell.as_ref(),
        &mut |i, j, _| bonds.push((i.min(j), i.max(j))),
    );
    bonds.sort_unstable_by_key(|&(i, j)| (i as u64) << 32 | j as u64);
    bonds.dedup();
    bonds
}

/// Bonds found by distance, each with the repeat of its second atom that it goes
/// to (`DistanceBonds` in `src/parsers/inferBondsJS.ts`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BondTopology {
    /// Atom pairs `[i0, j0, i1, j1, …]` with `i < j`, ordered by `i`, `j` and shift.
    pub pairs: Vec<u32>,
    /// Per bond, how many of each cell vector (a, b, c) to add to the second
    /// atom's position to put it next to the first; `None` without a cell atoms
    /// can repeat in.
    pub shifts: Option<Vec<i32>>,
}

/// Every bond under `criterion` between two different atoms, wherever in space
/// the file put the two: an atom within reach of several repeats of another has
/// a bond with each. What the Add Bond node draws
/// (`inferDistanceBonds` in `src/parsers/inferBondsJS.ts`).
pub fn infer_bond_topology(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    criterion: &BondCriterion,
    box_matrix: Option<&[f32; 9]>,
) -> BondTopology {
    let Some(cell) = box_matrix.and_then(|m| PeriodicCell::new(m, n_atoms)) else {
        let pairs = bonded_pairs(positions, elements, n_atoms, criterion, None);
        return BondTopology {
            pairs: flatten_pairs(&pairs),
            shifts: None,
        };
    };
    let atoms = positions.as_chunks::<3>().0;
    let mut bonds: Vec<(u64, [i32; 3])> = Vec::with_capacity(n_atoms);
    scan_distance_bonds(
        positions,
        elements,
        n_atoms,
        criterion,
        Some(&cell),
        &mut |i, j, moved| {
            // The scan moved both atoms into the home cell first.
            let [from, to] = [i, j].map(|i| cell.fractional(&atoms[i as usize]).map(f64::floor));
            let shift: [i32; 3] = std::array::from_fn(|k| moved[k] + (from[k] - to[k]) as i32);
            bonds.push(if i < j {
                ((i as u64) << 32 | j as u64, shift)
            } else {
                ((j as u64) << 32 | i as u64, shift.map(|n| -n))
            });
        },
    );
    bonds.sort_unstable();
    BondTopology {
        pairs: bonds
            .iter()
            .flat_map(|&(pair, _)| [(pair >> 32) as u32, pair as u32])
            .collect(),
        shifts: Some(bonds.iter().flat_map(|&(_, shift)| shift).collect()),
    }
}

/// Pass every bond under `criterion` between the first `n_atoms` atoms to
/// `found(i, j, n)`, in no particular order. In a `cell` the distance is to any
/// repeat of the second atom, wherever in space the file put the two: with both
/// atoms moved into the home cell, atom `i` is bonded to the repeat of `j` that is
/// `n` cell vectors away.
fn scan_distance_bonds(
    positions: &[f32],
    elements: &[u8],
    n_atoms: usize,
    criterion: &BondCriterion,
    cell: Option<&PeriodicCell>,
    found: FoundBond,
) {
    if n_atoms < 2 || !criterion.is_usable() {
        return;
    }
    let positions = &measurable(&positions[..n_atoms * 3])[..];
    let elements = &elements[..n_atoms];
    let plan = ScanPlan::new(elements, &criterion.radii, criterion.scale);
    let mut search = plan.wide.clone();
    let mut scan = DistanceScan {
        coords: Cow::Borrowed(positions),
        elements,
        criterion,
        plan,
        cell,
    };
    let cell_size = scan.plan.cell_size;

    let (dims, cell_of, joined, to_cells);
    if let Some(cell) = cell {
        // Cells split each box vector evenly, so a cell's width along axis a is
        // the spacing of the lattice planes spanned by the other two vectors
        // (volume / |b × c|), not |a| — in a skewed cell |a| overstates it.
        let (_, spacings) = cell_shape(cell.matrix);
        let fitting = spacings.map(|w| (w / cell_size as f64).max(1.0).floor());
        // A huge, mostly empty box: coarser cells (never finer than the cutoff)
        // keep the table proportional to the atoms.
        let shrink = (fitting.iter().product::<f64>() / max_cells(n_atoms) as f64)
            .cbrt()
            .max(1.0);
        dims = fitting.map(|n| ((n / shrink) as usize).max(1));
        joined = [true; 3];
        to_cells = std::array::from_fn(|m| match m {
            0..=8 => cell.inverse[m] as f64 * dims[m % 3] as f64,
            _ => 0.0,
        });
        let (coords, cells) = move_into_cell(positions, cell, dims);
        scan.coords = Cow::Owned(coords);
        cell_of = cells;
        // In a cell thinner than the cutoff, bonds reach past the adjacent repeats.
        if spacings.iter().any(|&w| w < cell_size as f64) {
            search = (0..n_atoms as u32).collect();
        }
    } else {
        let (lo, hi) = bounds(positions);
        // With `f32`, an atom far from the lowest one could land in a cell next to
        // its own.
        let cells_up_to = |v: f32, k: usize| (v as f64 - lo[k] as f64) / cell_size as f64;
        // Without a single position, `hi` is below `lo`.
        let across: [f64; 3] =
            std::array::from_fn(|k| (cells_up_to(hi[k], k).floor() + 1.0).max(1.0));
        dims = folded_dims(across, max_cells(n_atoms));
        joined = std::array::from_fn(|k| (dims[k] as f64) < across[k]);
        cell_of = positions
            .as_chunks::<3>()
            .0
            .iter()
            .map(|p| {
                // `as` puts an atom without a position in some cell.
                let at =
                    std::array::from_fn(|k| (cells_up_to(p[k], k) as u64 % dims[k] as u64) as i64);
                cell_index(at, dims) as u32
            })
            .collect();
        let w = 1.0 / cell_size as f64;
        to_cells = std::array::from_fn(|m| match m {
            0 | 4 | 8 => w,
            9..=11 => -lo[m - 9] as f64 * w,
            _ => 0.0,
        });
    }

    let grid = AtomGrid::new(&scan, &cell_of, dims, joined);
    if search.len() < n_atoms {
        scan.adjacent_cells(&grid, found);
    }
    if !search.is_empty() {
        scan.within_reach(&grid, &search, &to_cells, found);
    }
}

/// Positions with every atom moved by whole box vectors into the home cell, and
/// the grid cell each is in.
///
/// The scan compares coordinates that differ by the box vectors of a border
/// cell, so they have to lie in the home cell; a crystal's symmetry copies or a
/// whole molecule's atoms may not (Issue #558).
fn move_into_cell(
    positions: &[f32],
    cell: &PeriodicCell,
    dims: [usize; 3],
) -> (Vec<f32>, Vec<u32>) {
    let mut coords = Vec::with_capacity(positions.len());
    let mut cell_of = Vec::with_capacity(positions.len() / 3);
    for p in positions.as_chunks::<3>().0 {
        let frac = cell.fractional(p);
        let turns = frac.map(f64::floor);
        let shift = cell.shift(turns.map(|n| n as i64));
        coords.extend((0..3).map(|k| (p[k] as f64 - shift[k]) as f32));
        // `frac - floor` can round up to exactly 1; `as` puts an atom without a
        // position (NaN) in the first cell.
        let at = std::array::from_fn(|k| {
            (((frac[k] - turns[k]) * dims[k] as f64) as usize).min(dims[k] - 1) as i64
        });
        cell_of.push(cell_index(at, dims) as u32);
    }
    (coords, cell_of)
}

/// Cells to keep along each axis of a structure that is `across` cells wide: all
/// of them if that makes at most `limit` cells. Otherwise the longest axes are
/// folded, cell `c` lying on cell `c mod n`, which costs nothing but a few more
/// pairs to test: the parts of a structure that fall on one another are far
/// apart in space, and it has only a fraction of an atom per cell.
fn folded_dims(across: [f64; 3], limit: usize) -> [usize; 3] {
    let mut dims = across.map(|n| n.min(limit as f64) as usize);
    while dims.iter().map(|&n| n as f64).product::<f64>() > limit as f64 {
        let longest = (0..3).max_by_key(|&k| dims[k]).unwrap_or(0);
        dims[longest] /= 2;
    }
    dims
}

/// `positions`, with those that no bond can be measured by replaced by NaN, which
/// is within no distance of anything.
fn measurable(positions: &[f32]) -> Cow<'_, [f32]> {
    let is_good = |v: &f32| v.abs() < MAX_COORDINATE;
    let mut positions = Cow::Borrowed(positions);
    if !positions.iter().all(is_good) {
        for p in positions.to_mut().as_chunks_mut::<3>().0 {
            if !p.iter().all(is_good) {
                *p = [f32::NAN; 3];
            }
        }
    }
    positions
}

/// Smallest and largest coordinate along each axis, leaving out NaN.
fn bounds(positions: &[f32]) -> ([f32; 3], [f32; 3]) {
    let (mut lo, mut hi) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]);
    for p in positions.as_chunks::<3>().0 {
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    (lo, hi)
}

/// Volume of the cell with row vectors a, b and c, and its width along each axis:
/// the spacing of the lattice planes parallel to the other two vectors,
/// `volume / |b × c|` for a, and so on.
fn cell_shape(m: &[f32; 9]) -> (f64, [f64; 3]) {
    let [ax, ay, az, bx, by, bz, cx, cy, cz] = m.map(f64::from);
    let cross = |[ux, uy, uz]: [f64; 3], [vx, vy, vz]: [f64; 3]| {
        [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
    };
    let norm = |[x, y, z]: [f64; 3]| (x * x + y * y + z * z).sqrt();
    let (a, b, c) = ([ax, ay, az], [bx, by, bz], [cx, cy, cz]);
    let bc = cross(b, c);
    let volume = (ax * bc[0] + ay * bc[1] + az * bc[2]).abs();
    let spacings = [bc, cross(c, a), cross(a, b)].map(|v| volume / norm(v));
    (volume, spacings)
}

// ── Default bond-source policy ─────────────────────────────────────────────────

/// Structure formats that embed bond information directly in the file
/// (PDB CONECT records, MOL/SDF bond block, LAMMPS data Bonds section,
/// CML/Chem3D/Odyssey connectivity). Other supported structure formats
/// (xyz, gro, cif, traj, ...) carry no bond information, so distance
/// inference is the more useful default.
///
/// This list is the single source of truth for every host's default
/// AddBond source. `src/pipeline/openFile.ts` (`FILE_BOND_EXTS`) mirrors it
/// for the synchronous TS load path and pins the mirror with a unit test —
/// change both together.
pub const FILE_BOND_EXTS: [&str; 11] = [
    ".pdb",
    ".ent",
    ".pdbx",
    ".mol",
    ".sdf",
    ".data",
    ".lammps",
    ".cml",
    ".c3xml",
    ".xodydata",
    ".odydata",
];

/// Flatten bond pairs `[(a0, b0), (a1, b1), …]` into `[a0, b0, a1, b1, …]`,
/// the layout every binding hands to its host (a `Uint32Array` in the browser,
/// an `(n, 2)` array after a reshape in Python).
pub fn flatten_pairs(pairs: &[(u32, u32)]) -> Vec<u32> {
    let mut flat = Vec::with_capacity(pairs.len() * 2);
    for &(a, b) in pairs {
        flat.push(a);
        flat.push(b);
    }
    flat
}

/// The default AddBond source for a structure file: `"structure"` for
/// formats that embed bonds, `"distance"` (distance inference) otherwise.
/// Matching is by case-insensitive filename suffix, plus LAMMPS's leading
/// `data.` name (`data.peptide` is LAMMPS data, see
/// [`crate::formats::lammps_prefix_extension`]).
pub fn default_bond_source(filename: &str) -> &'static str {
    let lower = filename.to_ascii_lowercase();
    if FILE_BOND_EXTS.iter().any(|ext| lower.ends_with(ext))
        || crate::formats::lammps_prefix_extension(filename)
            .is_some_and(|ext| FILE_BOND_EXTS.contains(&ext))
    {
        "structure"
    } else {
        "distance"
    }
}

/// Drop the distance-inferred bonds that a macromolecular file's own records
/// rule out (PDB `CONECT` / mmCIF `_struct_conn`, plus alternate locations):
///
/// * **Both atoms already carry file-declared bonds.** The file has stated
///   their connectivity, and inference never layers on top of it (CRITICAL
///   RULE #11c). A pair where only one atom is declared is kept: `CONECT`
///   and `_struct_conn` cover ligands, links and disulfides, not the polymer,
///   so a disulfide SG still needs its inferred SG–CB bond.
/// * **The atoms sit in different alternate conformers**: both carry a
///   non-blank alternate-location id (`altlocs[i] != 0`) and the ids differ.
///   Atoms without an id (blank, or `altlocs` shorter than the atom list)
///   bond to every conformer.
pub(crate) fn drop_inferred_ruled_out_by_file(
    inferred: Vec<(u32, u32)>,
    file_bonds: &[(u32, u32)],
    altlocs: &[u8],
    n_atoms: usize,
) -> Vec<(u32, u32)> {
    let mut declared = vec![false; n_atoms];
    for &(a, b) in file_bonds {
        for i in [a, b] {
            if let Some(d) = declared.get_mut(i as usize) {
                *d = true;
            }
        }
    }
    let altloc = |i: u32| altlocs.get(i as usize).copied().unwrap_or(0);
    inferred
        .into_iter()
        .filter(|&(a, b)| {
            let both_declared = declared[a as usize] && declared[b as usize];
            let (la, lb) = (altloc(a), altloc(b));
            let other_conformer = la != 0 && lb != 0 && la != lb;
            !both_declared && !other_conformer
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// [`infer_bonds_distance`] at `scale` with `radii`, no metal–metal bonds.
    fn distance(
        positions: &[f32],
        elements: &[u8],
        n: usize,
        scale: f32,
        radii: &BondRadii,
    ) -> Vec<(u32, u32)> {
        let criterion = BondCriterion {
            radii: radii.clone(),
            scale,
            metal_metal: false,
        };
        infer_bonds_distance(positions, elements, n, &criterion)
    }

    /// A jittered cubic lattice of carbon atoms 1.5 Å apart (bonded to its
    /// axis neighbours), deterministic so dense and sparse scans can be compared.
    fn lattice(n_side: usize) -> (Vec<f32>, Vec<u8>) {
        let mut positions = Vec::new();
        let mut seed: u32 = 12345;
        let mut jitter = || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            ((seed >> 16) % 1000) as f32 / 1000.0 * 0.2 - 0.1
        };
        for x in 0..n_side {
            for y in 0..n_side {
                for z in 0..n_side {
                    positions.push(x as f32 * 1.5 + jitter());
                    positions.push(y as f32 * 1.5 + jitter());
                    positions.push(z as f32 * 1.5 + jitter());
                }
            }
        }
        let n = n_side * n_side * n_side;
        (positions, vec![6; n])
    }

    #[test]
    fn bonds_are_listed_by_atom_number() {
        // Whatever order the atoms are met in: the lattice numbered backwards.
        let (positions, elements) = lattice(6);
        let backwards: Vec<f32> = positions.chunks(3).rev().flatten().copied().collect();
        for p in [positions, backwards] {
            let bonds = infer_bonds(&p, &elements, elements.len(), &HashSet::new());
            assert!(bonds.len() > elements.len(), "the lattice is bonded");
            assert!(bonds.iter().all(|&(i, j)| i < j));
            assert!(bonds.windows(2).all(|w| w[0] < w[1]));
        }
    }

    /// 9999 Å on every axis would be ~6e10 dense cells (240 GB of table), and at
    /// 1e7 Å an `f32` cannot say which cell the other atoms are in.
    #[test]
    fn one_far_away_atom_changes_no_other_bond() {
        let (positions, mut elements) = mixed_box(4000, 30.0, 9);
        let n0 = elements.len();
        elements.push(8);
        let radii = BondRadii::with_overrides(&[(6, 0.7)]);
        for far in [9999.0, -1.0e6, -9.9e6] {
            let mut with_outlier = positions.clone();
            with_outlier.extend([far; 3]);
            let none = HashSet::new();
            assert_eq!(
                infer_bonds(&with_outlier, &elements, n0 + 1, &none),
                infer_bonds(&positions, &elements, n0, &none),
                "{far}"
            );
            // The scaled variant shares the scan.
            assert_eq!(
                distance(&with_outlier, &elements, n0 + 1, 1.5, &radii),
                distance(&positions, &elements, n0, 1.5, &radii),
                "{far}"
            );
        }
    }

    /// Caesium looks for its own bonds, so it goes through the other search.
    #[test]
    fn atoms_without_a_usable_position_have_no_bonds() {
        let cube = [40.0, 0.0, 0.0, 0.0, 40.0, 0.0, 0.0, 0.0, 40.0];
        let chain: Vec<(u32, u32)> = (0..10).map(|i| (i, i + 1)).collect();
        for far in [1.0e8, 1.0e30, -3.0e38, f32::INFINITY, f32::NAN] {
            let mut positions: Vec<f32> =
                (0..11).flat_map(|i| [i as f32 * 1.5, 0.0, 0.0]).collect();
            // Next to the chain and to each other, but for `x`.
            positions.extend([far, 1.0, 0.0, far, 2.0, 0.0]);
            for lost in [6, 55] {
                let mut elements = vec![6u8; 11];
                elements.extend([lost; 2]);
                let none = HashSet::new();
                assert_eq!(
                    infer_bonds(&positions, &elements, 13, &none),
                    chain,
                    "{far}"
                );
                let periodic = infer_bonds_periodic(&positions, &elements, 13, &none, &cube);
                assert_eq!(periodic, chain, "{far} in a cell");
            }
        }
        // Nothing but such atoms.
        let lost = [f32::NAN; 9];
        assert!(infer_bonds(&lost, &[6, 55, 6], 3, &HashSet::new()).is_empty());
    }

    #[test]
    fn max_cells_scales_with_atoms() {
        assert_eq!(max_cells(0), 4096);
        assert_eq!(max_cells(1000), 12_096);
        assert_eq!(max_cells(usize::MAX), usize::MAX);
    }

    #[test]
    fn folded_dims_cut_the_longest_axes_first() {
        assert_eq!(folded_dims([10.0, 20.0, 30.0], 6000), [10, 20, 30]);
        assert_eq!(folded_dims([10.0, 20.0, 31.0], 6000), [10, 20, 15]);
        let [x, y, z] = folded_dims([10.0, 1.0e30, 12.0], 6000);
        assert_eq!((x, z), (10, 12));
        assert!(y > 20 && x * y * z <= 6000);
    }

    #[test]
    fn flatten_pairs_interleaves_each_pair() {
        assert_eq!(flatten_pairs(&[]), Vec::<u32>::new());
        assert_eq!(
            flatten_pairs(&[(0, 1), (2, 5), (7, 3)]),
            vec![0, 1, 2, 5, 7, 3]
        );
    }

    #[test]
    fn default_bond_source_uses_file_bonds_for_embedding_formats() {
        for f in [
            "a.pdb",
            "b.ENT",
            "c.pdbx",
            "d.mol",
            "e.sdf",
            "f.data",
            "g.lammps",
            "h.cml",
            "i.c3xml",
            "j.xodydata",
            "k.odydata",
            // LAMMPS names a data file by its leading keyword.
            "data.peptide",
            "runs/DATA.Spce",
        ] {
            assert_eq!(super::default_bond_source(f), "structure", "{f}");
        }
    }

    #[test]
    fn default_bond_source_falls_back_to_distance_inference() {
        for f in [
            "a.xyz",
            "b.gro",
            "c.cif",
            "d.traj",
            "POSCAR",
            "e.lammpstrj",
            "f.mol2",
            // A LAMMPS dump carries no bonds, however it is named.
            "dump.melt",
            // `data.xyz` is an XYZ file: its extension decides.
            "data.xyz",
        ] {
            assert_eq!(super::default_bond_source(f), "distance", "{f}");
        }
    }
    use std::collections::HashSet;

    /// Build a water molecule: O at origin, H1 and H2 at ~0.96 Å.
    fn water_positions() -> (Vec<f32>, Vec<u8>) {
        let oh = 0.96f32;
        let half_angle = (104.5f32 / 2.0).to_radians();
        let positions = vec![
            0.0,
            0.0,
            0.0, // O
            oh * half_angle.sin(),
            oh * half_angle.cos(),
            0.0, // H1
            -oh * half_angle.sin(),
            oh * half_angle.cos(),
            0.0, // H2
        ];
        let elements = vec![8, 1, 1]; // O, H, H
        (positions, elements)
    }

    #[test]
    fn test_infer_bonds_empty() {
        let bonds = infer_bonds(&[], &[], 0, &HashSet::new());
        assert!(bonds.is_empty());
    }

    /// A carbonyl split across the a-face (C near fract 0.05, O near fract 0.90)
    /// loses its C–O bond under non-periodic inference; unwrapping must knit the
    /// molecule back together so the bond is recovered (Issue #558).
    #[test]
    fn test_unwrap_molecules_recovers_split_bond() {
        let a = 8.0f32;
        let box_m = [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
        // C at 0.4 Å (fract 0.05), O at 7.16 Å (fract 0.895): 6.76 Å apart
        // directly, 1.24 Å across the periodic boundary.
        let mut positions = vec![0.4, 4.0, 4.0, 7.16, 4.0, 4.0];
        let elements = vec![6u8, 8u8];

        // Without unwrapping, non-periodic inference misses the bond.
        assert!(infer_bonds(&positions, &elements, 2, &HashSet::new()).is_empty());

        unwrap_molecules(&mut positions, &elements, &box_m);
        // O is shifted by one -a lattice vector to sit next to C.
        assert!((positions[3] - (7.16 - a)).abs() < 1e-3);
        let bonds = infer_bonds(&positions, &elements, 2, &HashSet::new());
        assert_eq!(bonds, vec![(0, 1)]);
    }

    #[test]
    fn test_infer_bonds_periodic_recovers_split_bond_without_moving_atoms() {
        let a = 8.0f32;
        let box_m = [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
        let positions = vec![0.4, 4.0, 4.0, 7.16, 4.0, 4.0];
        let elements = vec![6u8, 8u8];
        let before = positions.clone();

        let inferred = infer_bonds_periodic(
            &positions,
            &elements,
            elements.len(),
            &HashSet::new(),
            &box_m,
        );

        assert_eq!(inferred, vec![(0, 1)]);
        assert_eq!(positions, before);
    }

    /// A molecule already whole must be left exactly as-is (all shifts zero).
    #[test]
    fn test_unwrap_molecules_noop_for_contiguous() {
        let box_m = [20.0, 0.0, 0.0, 0.0, 20.0, 0.0, 0.0, 0.0, 20.0];
        let (mut positions, elements) = water_positions();
        // Center the whole molecule inside the box.
        for i in 0..3 {
            positions[i * 3] += 10.0;
            positions[i * 3 + 1] += 10.0;
            positions[i * 3 + 2] += 10.0;
        }
        let before = positions.clone();
        unwrap_molecules(&mut positions, &elements, &box_m);
        for (a, b) in positions.iter().zip(before.iter()) {
            assert!((a - b).abs() < 1e-6);
        }
    }

    /// Two independent split molecules are each made whole without being merged.
    #[test]
    fn test_unwrap_molecules_multiple_components() {
        let a = 8.0f32;
        let box_m = [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
        // Molecule A (C–O) split across the a-face; molecule B (C–O) whole and
        // far away along y.
        let mut positions = vec![
            0.4, 1.0, 1.0, // C  (fract 0.05)
            7.16, 1.0, 1.0, // O  (fract 0.895) — split partner of the C above
            3.0, 6.0, 6.0, // C  (whole molecule B)
            4.2, 6.0, 6.0, // O
        ];
        let elements = vec![6u8, 8u8, 6u8, 8u8];
        unwrap_molecules(&mut positions, &elements, &box_m);
        let bonds = infer_bonds(&positions, &elements, 4, &HashSet::new());
        let set: HashSet<(u32, u32)> = bonds.into_iter().collect();
        assert!(set.contains(&(0, 1)));
        assert!(set.contains(&(2, 3)));
        // Molecule B was already whole — untouched.
        assert!((positions[6] - 3.0).abs() < 1e-6 && (positions[9] - 4.2).abs() < 1e-6);
    }

    /// A bond graph whose cycle winds around the cell is an extended periodic
    /// network, not a finite molecule. There is no single set of atom images
    /// that makes every edge whole, so crystallographic positions must remain
    /// in the home cell.
    #[test]
    fn test_unwrap_molecules_leaves_periodic_network_in_home_cell() {
        let a = 3.0f32;
        let box_m = [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
        let mut positions = vec![
            0.3, 1.5, 1.5, // C at fractional x = 0.1
            1.5, 1.5, 1.5, // C at fractional x = 0.5
            2.7, 1.5, 1.5, // C at fractional x = 0.9
        ];
        let elements = vec![6u8, 6u8, 6u8];
        let before = positions.clone();

        unwrap_molecules(&mut positions, &elements, &box_m);

        assert_eq!(positions, before);
    }

    #[test]
    fn test_unwrap_molecules_too_few_atoms_is_noop() {
        let box_m = [10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 0.0, 10.0];
        let mut positions = vec![9.9, 0.0, 0.0];
        let before = positions.clone();
        unwrap_molecules(&mut positions, &[6], &box_m);
        assert_eq!(positions, before);
    }

    #[test]
    fn test_unwrap_molecules_singular_box_is_noop() {
        let box_m = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]; // singular
        let mut positions = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let before = positions.clone();
        unwrap_molecules(&mut positions, &[6, 6], &box_m);
        assert_eq!(positions, before);
    }

    #[test]
    fn test_infer_bonds_water() {
        let (positions, elements) = water_positions();
        let bonds = infer_bonds(&positions, &elements, 3, &HashSet::new());
        assert_eq!(bonds.len(), 2);
        assert!(bonds.contains(&(0, 1)));
        assert!(bonds.contains(&(0, 2)));
    }

    #[test]
    fn test_infer_bonds_skips_existing() {
        let (positions, elements) = water_positions();
        let mut existing = HashSet::new();
        existing.insert((0u32, 1u32));
        let bonds = infer_bonds(&positions, &elements, 3, &existing);
        assert_eq!(bonds.len(), 1);
        assert!(bonds.contains(&(0, 2)));
    }

    #[test]
    fn test_infer_bonds_far_apart() {
        let positions = vec![0.0, 0.0, 0.0, 10.0, 0.0, 0.0];
        let elements = vec![6, 6];
        let bonds = infer_bonds(&positions, &elements, 2, &HashSet::new());
        assert!(bonds.is_empty());
    }

    #[test]
    fn test_infer_bonds_too_close() {
        let positions = vec![0.0, 0.0, 0.0, 0.3, 0.0, 0.0];
        let elements = vec![6, 6];
        let bonds = infer_bonds(&positions, &elements, 2, &HashSet::new());
        assert!(bonds.is_empty());
    }

    #[test]
    fn test_infer_bonds_distance_water() {
        let (positions, elements) = water_positions();
        let radii = BondRadii::covalent();
        let bonds = distance(&positions, &elements, 3, DEFAULT_BOND_SCALE, &radii);
        assert_eq!(bonds, vec![(0, 1), (0, 2)]);
        // At the defaults it is exactly what the parsers infer.
        assert_eq!(
            bonds,
            infer_bonds(&positions, &elements, 3, &HashSet::new())
        );
    }

    #[test]
    fn test_infer_bonds_distance_empty() {
        let bonds = distance(&[], &[], 0, DEFAULT_BOND_SCALE, &BondRadii::default());
        assert!(bonds.is_empty());
    }

    #[test]
    fn test_infer_bonds_distance_far_apart() {
        let positions = vec![0.0, 0.0, 0.0, 10.0, 0.0, 0.0];
        let elements = vec![6, 6];
        let bonds = distance(&positions, &elements, 2, 2.0, &BondRadii::covalent());
        assert!(bonds.is_empty());
    }

    #[test]
    fn test_infer_bonds_distance_rejects_an_unusable_scale() {
        let positions = vec![0.0, 0.0, 0.0, 1.5, 0.0, 0.0];
        let radii = BondRadii::covalent();
        for scale in [0.0, -1.3, f32::NAN, f32::INFINITY] {
            assert!(
                distance(&positions, &[6, 6], 2, scale, &radii).is_empty(),
                "scale {scale}"
            );
        }
    }

    /// Trimethylaluminium: Al–C 1.96 Å is a bond at the default criterion
    /// (cutoff (1.21 + 0.76) × 1.3 = 2.56 Å); the methyl H atoms (Al…H ≈ 2.5 Å,
    /// cutoff 1.98 Å) are not bonded to Al.
    #[test]
    fn test_infer_bonds_distance_bonds_trimethylaluminium() {
        let mut positions = vec![0.0f32, 0.0, 0.0];
        let mut elements = vec![13u8];
        for k in 0..3 {
            let a = k as f32 * std::f32::consts::TAU / 3.0;
            let (c, s) = (a.cos(), a.sin());
            positions.extend([1.96 * c, 1.96 * s, 0.0]);
            elements.push(6);
            // One H per methyl, 1.09 Å further out and tilted off the plane.
            positions.extend([2.30 * c, 2.30 * s, 1.03]);
            elements.push(1);
        }
        let n = elements.len();
        let bonds = distance(
            &positions,
            &elements,
            n,
            DEFAULT_BOND_SCALE,
            &BondRadii::covalent(),
        );
        let expected: HashSet<(u32, u32)> = [(0, 1), (0, 3), (0, 5), (1, 2), (3, 4), (5, 6)].into();
        assert_eq!(as_set(&bonds), expected);
    }

    /// The "vdw" set reproduces the old criterion: Al–C at 1.96 Å is out of
    /// range ((1.54 + 1.70) × 0.6 = 1.944 Å), metal pairs bond, and an
    /// override still replaces one element's radius.
    #[test]
    fn test_vdw_criterion_is_the_legacy_one() {
        let al_c = vec![0.0, 0.0, 0.0, 1.96, 0.0, 0.0];
        let vdw = BondCriterion::vdw(DEFAULT_VDW_BOND_SCALE, &[]);
        assert!(vdw.metal_metal);
        assert_eq!(vdw.radii, BondRadii::vdw());
        assert!(infer_bonds_distance(&al_c, &[13, 6], 2, &vdw).is_empty());
        let wider_al = BondCriterion::vdw(DEFAULT_VDW_BOND_SCALE, &[(13, 1.8)]);
        assert_eq!(
            infer_bonds_distance(&al_c, &[13, 6], 2, &wider_al),
            vec![(0, 1)]
        );
        // Cu–Cu 2.2 Å: (1.88 + 1.88) × 0.6 = 2.256 Å, bonded with no metal rule.
        let cu = vec![0.0, 0.0, 0.0, 2.2, 0.0, 0.0];
        assert_eq!(infer_bonds_distance(&cu, &[29, 29], 2, &vdw), vec![(0, 1)]);
        assert!(infer_bonds(&cu, &[29, 29], 2, &HashSet::new()).is_empty());
    }

    #[test]
    fn test_bond_radii_overrides() {
        let covalent = BondRadii::covalent();
        assert_eq!(covalent.get(13), 1.21);
        assert_eq!(covalent.get(0), covalent_radius(0));
        assert_eq!(covalent, BondRadii::default());
        let radii = BondRadii::with_overrides(&[
            (13, 0.9),
            (6, f32::NAN),
            (7, 0.0),
            (8, -1.0),
            (1, f32::INFINITY),
        ]);
        assert_eq!(radii.get(13), 0.9);
        // Unusable radii keep the covalent value.
        for z in [1, 6, 7, 8] {
            assert_eq!(radii.get(z), covalent.get(z), "Z {z}");
        }

        // Shrinking Al's radius drops the Al–C bond at 1.96 Å:
        // (0.9 + 0.76) × 1.0 = 1.66 Å.
        let positions = vec![0.0, 0.0, 0.0, 1.96, 0.0, 0.0];
        assert_eq!(
            distance(&positions, &[13, 6], 2, 1.0, &covalent),
            vec![(0, 1)]
        );
        assert!(distance(&positions, &[13, 6], 2, 1.0, &radii).is_empty());
    }

    #[test]
    fn test_infer_bonds_single_atom() {
        let bonds = infer_bonds(&[1.0, 2.0, 3.0], &[6], 1, &HashSet::new());
        assert!(bonds.is_empty());
    }

    #[test]
    fn test_infer_bonds_chain_ordering() {
        // A carbon chain spaced 1.5 Å along x spans several 2 Å cells. Each
        // atom bonds only to its immediate neighbour, and the pairs come in
        // ascending (i, j) order.
        let positions = vec![
            0.0, 0.0, 0.0, // 0
            1.5, 0.0, 0.0, // 1
            3.0, 0.0, 0.0, // 2
            4.5, 0.0, 0.0, // 3
        ];
        let elements = vec![6, 6, 6, 6];
        let bonds = infer_bonds(&positions, &elements, 4, &HashSet::new());
        assert_eq!(bonds, vec![(0, 1), (1, 2), (2, 3)]);
    }

    fn distance_sq(positions: &[f32], i: usize, j: usize) -> f64 {
        (0..3)
            .map(|k| (positions[j * 3 + k] as f64 - positions[i * 3 + k] as f64).powi(2))
            .sum()
    }

    /// Brute-force O(n²) covalent reference, mirroring the scan predicate.
    fn brute_force_covalent(positions: &[f32], elements: &[u8], n: usize) -> HashSet<(u32, u32)> {
        let mut set = HashSet::new();
        for i in 0..n {
            for j in (i + 1)..n {
                let d_sq = distance_sq(positions, i, j);
                if BondCriterion::default().bonded(elements[i], elements[j], d_sq) {
                    set.insert((i as u32, j as u32));
                }
            }
        }
        set
    }

    #[test]
    fn test_infer_bonds_matches_brute_force_grid() {
        // A 3-D grid straddling many cells: the cell-list scan must find
        // exactly the same (duplicate-free) bond set as the naive all-pairs
        // reference, including when some pairs are pre-supplied as existing.
        let side = 6usize;
        let spacing = 1.4f32;
        let n = side * side * side;
        let mut positions = Vec::with_capacity(n * 3);
        for x in 0..side {
            for y in 0..side {
                for z in 0..side {
                    positions.push(x as f32 * spacing + y as f32 * 0.01);
                    positions.push(y as f32 * spacing);
                    positions.push(z as f32 * spacing);
                }
            }
        }
        let elements = vec![6u8; n];
        let bonds = infer_bonds(&positions, &elements, n, &HashSet::new());

        let set: HashSet<(u32, u32)> = bonds.iter().copied().collect();
        assert_eq!(set.len(), bonds.len(), "bond list must be duplicate-free");
        let reference = brute_force_covalent(&positions, &elements, n);
        assert_eq!(set, reference);

        // Pre-supplying an existing bond must drop exactly that pair.
        let some = *reference.iter().next().unwrap();
        let mut existing = HashSet::new();
        existing.insert(some);
        let filtered: HashSet<(u32, u32)> = infer_bonds(&positions, &elements, n, &existing)
            .into_iter()
            .collect();
        assert!(!filtered.contains(&some));
        assert_eq!(filtered.len(), reference.len() - 1);
    }

    /// The reference for periodic cells: every pair of atoms with every repeat of
    /// the second that can be within the longest cutoff of the first.
    fn periodic_all_bonds(
        positions: &[f32],
        elements: &[u8],
        box_matrix: &[f32; 9],
    ) -> Vec<((u32, u32), [i32; 3])> {
        let n_atoms = elements.len();
        let minv = invert3x3(box_matrix).expect("test cells are invertible");
        let criterion = BondCriterion::default();
        let max_radius = elements.iter().map(|&e| covalent_radius(e));
        let longest = (2.0 * max_radius.fold(0.0, f32::max) * DEFAULT_BOND_SCALE) as f64;
        let (_, spacings) = cell_shape(box_matrix);
        let mut bonds = Vec::new();
        for i in 0..n_atoms {
            for j in (i + 1)..n_atoms {
                let d: [f64; 3] = std::array::from_fn(|k| {
                    positions[j * 3 + k] as f64 - positions[i * 3 + k] as f64
                });
                // Repeats that bring j's fractional distance within the cutoff.
                let [xs, ys, zs] = [0, 1, 2].map(|k| {
                    let f: f64 = (0..3).map(|m| d[m] * minv[m * 3 + k] as f64).sum();
                    let reach = longest / spacings[k] + 1e-3;
                    (-f - reach).ceil() as i32..=(-f + reach).floor() as i32
                });
                for a in xs {
                    for b in ys.clone() {
                        for c in zs.clone() {
                            let shift = [a, b, c];
                            let dist_sq: f64 = (0..3)
                                .map(|k| {
                                    let moved: f64 = (0..3)
                                        .map(|v| shift[v] as f64 * box_matrix[v * 3 + k] as f64)
                                        .sum();
                                    (d[k] + moved).powi(2)
                                })
                                .sum();
                            if criterion.bonded(elements[i], elements[j], dist_sq) {
                                bonds.push(((i as u32, j as u32), shift));
                            }
                        }
                    }
                }
            }
        }
        bonds
    }

    /// Check both periodic searches against [`periodic_all_bonds`]; returns the
    /// bonded pairs.
    fn assert_periodic_bonds(p: &[f32], e: &[u8], bm: &[f32; 9], label: &str) -> Vec<(u32, u32)> {
        let bonds = periodic_all_bonds(p, e, bm);
        assert!(!bonds.is_empty(), "{label} has bonds");
        let topology = infer_bond_topology(p, e, e.len(), &BondCriterion::default(), Some(bm));
        let pairs: Vec<u32> = bonds.iter().flat_map(|&((i, j), _)| [i, j]).collect();
        assert_eq!(topology.pairs, pairs, "{label}");
        let shifts: Vec<i32> = bonds.iter().flat_map(|&(_, shift)| shift).collect();
        assert_eq!(topology.shifts, Some(shifts), "{label}");

        let mut pairs: Vec<(u32, u32)> = bonds.iter().map(|&(pair, _)| pair).collect();
        pairs.dedup();
        let got = infer_bonds_periodic(p, e, e.len(), &HashSet::new(), bm);
        assert_eq!(got, pairs, "{label}");
        pairs
    }

    /// Fill one unit cell from a fixture's asymmetric unit, then tile it
    /// `k`³ times so the periodic grid has several cells per axis.
    fn fixture_supercell(name: &str, k: usize) -> (Vec<f32>, Vec<u8>, [f32; 9]) {
        let path = format!("{}/../../tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"));
        let text = std::fs::read_to_string(&path).unwrap();
        let s = if name.ends_with(".cif") {
            crate::cif::parse(&text).unwrap()
        } else {
            crate::vasp::parse(&text).unwrap()
        };
        let bm = s.box_matrix.expect("fixture has a cell");
        let (positions, elements) = match crate::crystal::expand_symmetry(
            &s.positions,
            &s.elements,
            &[],
            None,
            &bm,
            &s.symmetry_ops,
        ) {
            Some((p, e, _, _)) => (p, e),
            None => (s.positions.clone(), s.elements.clone()),
        };
        let mut tiled_p = Vec::new();
        let mut tiled_e = Vec::new();
        for a in 0..k {
            for b in 0..k {
                for c in 0..k {
                    let shift = [0, 1, 2]
                        .map(|x| a as f32 * bm[x] + b as f32 * bm[3 + x] + c as f32 * bm[6 + x]);
                    for i in 0..elements.len() {
                        tiled_p.extend((0..3).map(|x| positions[i * 3 + x] + shift[x]));
                    }
                    tiled_e.extend_from_slice(&elements);
                }
            }
        }
        let kf = k as f32;
        (tiled_p, tiled_e, bm.map(|v| v * kf))
    }

    #[test]
    fn test_infer_bonds_periodic_matches_all_pairs_on_fixtures() {
        for name in [
            "alpha_al2o3_aflow.cif",
            "delta_glycine.cif",
            "glycine_csd.cif",
            "nacl.cif",
            "pbc_bond_split.cif",
            "POSCAR_si_diamond",
        ] {
            for k in [1, 3] {
                let (p, e, bm) = fixture_supercell(name, k);
                assert_periodic_bonds(&p, &e, &bm, &format!("{name} x{k}"));
            }
        }
    }

    /// Deterministic random atoms at fractional coordinates in `[-1, 2)` of
    /// `box_m` (so many sit outside the home cell), mixing H/C/N/O with K, Na,
    /// S and Fe so short and long cutoffs meet.
    fn random_periodic(n: usize, box_m: &[f32; 9], seed: u32) -> (Vec<f32>, Vec<u8>) {
        let mut state = seed;
        let mut next = || {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (state >> 8) as f32 / (1u32 << 24) as f32
        };
        let palette = [1u8, 1, 6, 6, 7, 8, 8, 19, 11, 16, 26];
        let mut positions = Vec::with_capacity(n * 3);
        let mut elements = Vec::with_capacity(n);
        for i in 0..n {
            let f = [next() * 3.0 - 1.0, next() * 3.0 - 1.0, next() * 3.0 - 1.0];
            positions.extend(
                (0..3).map(|x| f[0] * box_m[x] + f[1] * box_m[3 + x] + f[2] * box_m[6 + x]),
            );
            elements.push(palette[i % palette.len()]);
        }
        (positions, elements)
    }

    #[test]
    fn test_infer_bonds_periodic_matches_all_pairs_on_random_cells() {
        let cells: [[f32; 9]; 8] = [
            // Orthorhombic, several cells per axis.
            [21.0, 0.0, 0.0, 0.0, 18.0, 0.0, 0.0, 0.0, 24.0],
            // Triclinic.
            [19.0, 0.0, 0.0, 6.0, 17.0, 0.0, -4.0, 5.0, 20.0],
            // Strongly sheared: |b| = 25 Å but the a-c planes are 12 Å apart.
            [20.0, 0.0, 0.0, 22.0, 12.0, 0.0, 3.0, -2.0, 18.0],
            // Hexagonal (gamma = 120°).
            [16.0, 0.0, 0.0, -8.0, 13.856, 0.0, 0.0, 0.0, 15.0],
            // Small: one or two cells per axis, so wrapped neighbours repeat.
            [4.0, 0.0, 0.0, 0.0, 6.0, 0.0, 0.0, 0.0, 9.0],
            // Thin slabs: one cell along c, and less than a bond.
            [22.0, 0.0, 0.0, 0.0, 22.0, 0.0, 0.0, 0.0, 3.3],
            [22.0, 0.0, 0.0, 0.0, 22.0, 0.0, 0.0, 0.0, 1.1],
            // Small and skewed: the nearest repeat is not the one that rounding
            // the fractional distance gives.
            [3.9, 0.0, 0.0, 3.5, 3.4, 0.0, 1.95, 2.9, 4.2],
        ];
        for (k, bm) in cells.iter().enumerate() {
            for seed in [1, 2] {
                let volume = cell_shape(bm).0;
                let n = (volume / 8.0).clamp(8.0, 700.0) as usize;
                let (p, e) = random_periodic(n, bm, seed + k as u32 * 10);
                let pairs = assert_periodic_bonds(&p, &e, bm, &format!("cell {k} seed {seed}"));

                // Pairs the file already supplies are left out, exactly.
                let existing: HashSet<(u32, u32)> = pairs.iter().step_by(3).copied().collect();
                let mut others = pairs;
                others.retain(|pair| !existing.contains(pair));
                assert_eq!(infer_bonds_periodic(&p, &e, n, &existing, bm), others);
            }
        }
    }

    #[test]
    fn test_infer_bonds_periodic_edge_cases() {
        let cube = [10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 0.0, 10.0];
        assert!(infer_bonds_periodic(&[], &[], 0, &HashSet::new(), &cube).is_empty());
        assert!(infer_bonds_periodic(&[1.0, 1.0, 1.0], &[6], 1, &HashSet::new(), &cube).is_empty());
        // A singular cell falls back to non-periodic inference.
        let flat = [10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, 0.0, 0.0];
        let p = [0.0, 0.0, 0.0, 1.4, 0.0, 0.0];
        assert_eq!(
            infer_bonds_periodic(&p, &[6, 6], 2, &HashSet::new(), &flat),
            vec![(0, 1)]
        );
        // A huge, nearly empty box stays bounded and still bonds across a face.
        let huge = [5000.0, 0.0, 0.0, 0.0, 5000.0, 0.0, 0.0, 0.0, 5000.0];
        let p = [0.3, 1.0, 1.0, 4999.5, 1.0, 1.0, 2500.0, 2500.0, 2500.0];
        assert_eq!(
            infer_bonds_periodic(&p, &[6, 6, 8], 3, &HashSet::new(), &huge),
            vec![(0, 1)]
        );
        // Silicon's primitive cell: four bonds to repeats of one atom, one pair.
        let h = 5.431f32 / 2.0;
        let primitive = [0.0, h, h, h, 0.0, h, h, h, 0.0];
        let p = [0.0, 0.0, 0.0, h / 2.0, h / 2.0, h / 2.0];
        let pairs = assert_periodic_bonds(&p, &[14, 14], &primitive, "silicon");
        assert_eq!(pairs, vec![(0, 1)]);
        let silicon = |cell: Option<&[f32; 9]>| {
            infer_bond_topology(&p, &[14, 14], 2, &BondCriterion::default(), cell)
        };
        assert_eq!(
            silicon(Some(&primitive)).shifts.unwrap(),
            [-1, 0, 0, 0, -1, 0, 0, 0, -1, 0, 0, 0]
        );
        // Without a cell to repeat in there is one bond, and no shifts.
        for cell in [None, Some(&[1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.5])] {
            let BondTopology { pairs, shifts } = silicon(cell);
            assert_eq!((pairs, shifts), (vec![0, 1], None));
        }
    }

    /// Some files give a molecule a "1 × 1 × 1 Å" cell for want of a real one.
    /// Its atoms bond as they stand, not each with every other.
    #[test]
    fn test_infer_bonds_periodic_ignores_placeholder_cells() {
        let p: Vec<f32> = (0..8).flat_map(|i| [i as f32 * 1.5, 0.0, 0.0]).collect();
        let elements = [6u8; 8];
        let chain: Vec<(u32, u32)> = (0..7).map(|i| (i, i + 1)).collect();
        let cube = |a: f32| [a, 0.0, 0.0, 0.0, a, 0.0, 0.0, 0.0, a];
        for cell in [cube(1.0), cube(0.1), cube(0.0), [f32::NAN; 9]] {
            let bonds = infer_bonds_periodic(&p, &elements, 8, &HashSet::new(), &cell);
            assert_eq!(bonds, chain, "{cell:?}");
        }
        assert!(PeriodicCell::new(&cube(5.64), 8).is_some());
    }

    #[test]
    fn test_cell_shape() {
        let (volume, w) = cell_shape(&[10.0, 0.0, 0.0, 0.0, 20.0, 0.0, 0.0, 0.0, 30.0]);
        assert_eq!((volume, w), (6000.0, [10.0, 20.0, 30.0]));
        // Shearing b along a leaves the a-c plane spacing at b's y component.
        let (_, w) = cell_shape(&[10.0, 0.0, 0.0, 20.0, 15.0, 0.0, 0.0, 0.0, 30.0]);
        assert!((w[1] - 15.0).abs() < 1e-4, "{w:?}");
        assert!(
            w[0] < 10.0,
            "a's planes are closer than |a| once b is sheared"
        );
    }

    /// Brute-force O(n²) reference for [`infer_bonds_distance`], mirroring
    /// the scan predicate.
    fn brute_force_distance(
        positions: &[f32],
        elements: &[u8],
        n: usize,
        scale: f32,
        radii: &BondRadii,
    ) -> HashSet<(u32, u32)> {
        let mut set = HashSet::new();
        for i in 0..n {
            for j in (i + 1)..n {
                let d_sq = distance_sq(positions, i, j);
                let criterion = BondCriterion {
                    radii: radii.clone(),
                    scale,
                    metal_metal: false,
                };
                if criterion.bonded(elements[i], elements[j], d_sq) {
                    set.insert((i as u32, j as u32));
                }
            }
        }
        set
    }

    /// Rock-salt lattice (`side`³ sites, a = 5.64 Å) of Na (11) and Cl (17),
    /// translated by `shift`.
    fn rock_salt(side: usize, shift: f32) -> (Vec<f32>, Vec<u8>) {
        let half = 5.64f32 / 2.0;
        let mut positions = Vec::with_capacity(side * side * side * 3);
        let mut elements = Vec::with_capacity(side * side * side);
        for i in 0..side {
            for j in 0..side {
                for k in 0..side {
                    positions.extend([i, j, k].map(|v| v as f32 * half + shift));
                    elements.push(if (i + j + k) % 2 == 0 { 11 } else { 17 });
                }
            }
        }
        (positions, elements)
    }

    fn as_set(bonds: &[(u32, u32)]) -> HashSet<(u32, u32)> {
        let set: HashSet<(u32, u32)> = bonds.iter().copied().collect();
        assert_eq!(set.len(), bonds.len(), "bond list must be duplicate-free");
        set
    }

    /// The covalent cutoff of heavy atoms exceeds the 2 Å base cell (Na–Na
    /// 4.32 Å, K–K 5.28 Å, Na–Cl 3.48 Å). Whether such a pair bonds must not
    /// depend on where unrelated atoms put the grid origin.
    #[test]
    fn test_infer_bonds_long_cutoff_ignores_unrelated_atoms() {
        let metals = BondCriterion {
            metal_metal: true,
            ..BondCriterion::default()
        };
        let na = vec![0.0, 0.0, 0.0, 4.0, 0.0, 0.0];
        assert_eq!(
            infer_bonds_distance(&na, &[11, 11], 2, &metals),
            vec![(0, 1)]
        );
        // Two far-off H atoms move the grid origin to x = -1.
        let mut with_h = na.clone();
        with_h.extend_from_slice(&[-1.0, 20.0, 0.0, 10.0, 20.0, 0.0]);
        let bonds = infer_bonds_distance(&with_h, &[11, 11, 1, 1], 4, &metals);
        assert_eq!(bonds, vec![(0, 1)]);
        // K–K 5.0 Å (cutoff 5.28 Å) spans three base cells.
        let k = vec![0.3, 0.0, 0.0, 5.3, 0.0, 0.0];
        assert_eq!(
            infer_bonds_distance(&k, &[19, 19], 2, &metals),
            vec![(0, 1)]
        );
        // Na–Cl 3.4 Å (cutoff 3.48 Å) bonds at the default criterion.
        let mut nacl = vec![0.0, 0.0, 0.0, 3.4, 0.0, 0.0];
        assert_eq!(
            infer_bonds(&nacl, &[11, 17], 2, &HashSet::new()),
            vec![(0, 1)]
        );
        nacl.extend_from_slice(&[-1.0, 20.0, 0.0, 10.0, 20.0, 0.0]);
        assert_eq!(
            infer_bonds(&nacl, &[11, 17, 1, 1], 4, &HashSet::new()),
            vec![(0, 1)]
        );
    }

    /// Covalent radii put the cation–cation contacts of an ionic solid within
    /// bonding range (Na–Na 3.99 Å in rock salt, cutoff 4.32 Å) and every
    /// neighbour of a bulk metal too; by default no two metals bond.
    #[test]
    fn test_default_criterion_never_bonds_two_metals() {
        let na_na = vec![0.0, 0.0, 0.0, 3.99, 0.0, 0.0];
        assert!(infer_bonds(&na_na, &[11, 11], 2, &HashSet::new()).is_empty());
        let cu_cu = vec![0.0, 0.0, 0.0, 2.55, 0.0, 0.0];
        assert!(infer_bonds(&cu_cu, &[29, 29], 2, &HashSet::new()).is_empty());
        let metals = BondCriterion {
            metal_metal: true,
            ..BondCriterion::default()
        };
        assert_eq!(
            infer_bonds_distance(&cu_cu, &[29, 29], 2, &metals),
            vec![(0, 1)]
        );
        let criterion = BondCriterion::default();
        let cutoff = |a: f32, b: f32| (a as f64 + b as f64) * DEFAULT_BOND_SCALE as f64;
        assert_eq!(criterion.cutoff(29, 29), 0.0);
        assert_eq!(metals.cutoff(29, 29), cutoff(1.32, 1.32));
        // A metal still bonds to a non-metal, and the metalloids are no metals.
        assert_eq!(criterion.cutoff(29, 8), cutoff(1.32, 0.66));
        assert_eq!(criterion.cutoff(14, 14), cutoff(1.11, 1.11));

        // Rock salt: each Na bonds its six Cl, never another Na.
        let (positions, elements) = rock_salt(4, 0.0);
        let bonds = infer_bonds(&positions, &elements, elements.len(), &HashSet::new());
        assert!(!bonds.is_empty());
        assert!(bonds
            .iter()
            .all(|&(a, b)| elements[a as usize] != elements[b as usize]));
    }

    #[test]
    fn test_infer_bonds_rock_salt_matches_brute_force() {
        // 12³ NaCl: the cell list used to find 7920 of the then 9108 bonds
        // (Na–Na included). Only the 4752 Na–Cl bonds are left now that two
        // metals never bond by default.
        for shift in [0.0, 0.3, -1.7] {
            let (positions, elements) = rock_salt(12, shift);
            let n = elements.len();
            let bonds = infer_bonds(&positions, &elements, n, &HashSet::new());
            let reference = brute_force_covalent(&positions, &elements, n);
            assert_eq!(reference.len(), 4752, "shift {shift}");
            assert_eq!(as_set(&bonds), reference, "shift {shift}");
        }
    }

    /// An overridden radius can push a cutoff past the 2 Å base cell (S–S
    /// with S at 1.6 Å: 4.16 Å) as well as the heavy atoms do.
    #[test]
    fn test_infer_bonds_distance_long_cutoff_matches_brute_force() {
        let radii = BondRadii::with_overrides(&[(16, 1.6)]);
        // A 4.1 Å S–S pair at two grid offsets, with a C fixing the origin.
        for x0 in [2.49f32, 1.0] {
            let p = vec![x0, 0.0, 0.0, x0 + 4.1, 0.0, 0.0, 0.0, 9.0, 0.0];
            assert_eq!(
                distance(&p, &[16, 16, 6], 3, DEFAULT_BOND_SCALE, &radii),
                vec![(0, 1)],
                "x0 {x0}"
            );
        }
        let (positions, mut elements) = rock_salt(8, 0.4);
        // Sprinkle K and S over the lattice so several long cutoffs mix.
        for (i, e) in elements.iter_mut().enumerate() {
            match i % 7 {
                0 => *e = 19,
                3 => *e = 16,
                _ => {}
            }
        }
        let n = elements.len();
        let bonds = distance(&positions, &elements, n, 1.1, &radii);
        let reference = brute_force_distance(&positions, &elements, n, 1.1, &radii);
        assert!(!reference.is_empty());
        assert_eq!(as_set(&bonds), reference);
    }

    #[test]
    fn test_scan_plan_sizes_cells_for_all_but_a_wide_minority() {
        let covalent = BondRadii::covalent();
        let plan = |elements: &[u8]| ScanPlan::new(elements, &covalent, DEFAULT_BOND_SCALE);
        // The cell holds the widest cutoff present: C–C, or O–O in water.
        let organic = plan(&[1, 6, 7, 8]);
        assert!((organic.cell_size - 1.978).abs() < 1e-3);
        assert!(organic.wide.is_empty());
        assert!((plan(&[8, 1, 1]).cell_size - 1.718).abs() < 1e-3);
        // Hydrogen alone (0.8 Å) or nothing at all does not shrink it further.
        assert_eq!(plan(&[1, 1]).cell_size, 1.5);
        assert_eq!(plan(&[]).cell_size, 1.5);
        assert!(plan(&[]).wide.is_empty());
        // An override can widen it: C at 0.8 A cuts off at 2.08 A, and carbon
        // is no minority, so the cell grows to fit it.
        let wide_c = BondRadii::with_overrides(&[(6, 0.8)]);
        let c = ScanPlan::new(&[1, 6], &wide_c, DEFAULT_BOND_SCALE);
        assert!(c.cell_size >= 2.0 * 0.8 * DEFAULT_BOND_SCALE && c.cell_size < 2.1);
        assert!(c.wide.is_empty());

        // A K+ among many waters looks for its own bonds (up to 5.28 A) instead
        // of widening every cell.
        let mut water: Vec<u8> = (0..300).map(|i| if i % 3 == 0 { 8 } else { 1 }).collect();
        water[10] = 19;
        water[200] = 19;
        let ions = plan(&water);
        assert!((ions.cell_size - 1.718).abs() < 1e-3);
        assert_eq!(ions.wide, vec![10, 200]);
        assert_eq!(ions.max_radius, covalent_radius(19));
        assert!(ions.scan_radii[19].is_nan());
        assert_eq!(ions.scan_radii[8], covalent_radius(8));

        // When heavy atoms are no minority (rock salt), the cell grows instead.
        let (_, salt) = rock_salt(4, 0.0);
        let salt_plan = plan(&salt);
        assert!(salt_plan.cell_size >= 2.0 * covalent_radius(11) * DEFAULT_BOND_SCALE);
        assert!(salt_plan.wide.is_empty());
    }

    /// Random atoms in a cube: mostly H/C/N/O with a minority of heavy atoms
    /// (K, Na, Ca, S, Cl, Fe, I), so the wide-atom search is exercised.
    fn mixed_box(n: usize, side: f32, seed: u32) -> (Vec<f32>, Vec<u8>) {
        let mut state = seed;
        let mut next = || {
            state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (state >> 8) as f32 / (1u32 << 24) as f32
        };
        let heavy = [19u8, 11, 20, 16, 17, 26, 53];
        let light = [1u8, 1, 6, 7, 8];
        let mut positions = Vec::with_capacity(n * 3);
        let mut elements = Vec::with_capacity(n);
        for i in 0..n {
            positions.extend([next() * side, next() * side, next() * side]);
            elements.push(if i % 17 == 0 {
                heavy[(i / 17) % heavy.len()]
            } else {
                light[i % light.len()]
            });
        }
        (positions, elements)
    }

    #[test]
    fn test_wide_atoms_find_every_long_bond_near_and_far() {
        for seed in [1, 2, 3] {
            let (mut positions, mut elements) = mixed_box(1000, 21.0, seed);
            let n = elements.len();
            let plan = ScanPlan::new(&elements, &BondRadii::covalent(), DEFAULT_BOND_SCALE);
            assert!(plan.cell_size < 2.0, "heavy atoms stay a minority");
            assert!(!plan.wide.is_empty());

            let cov = infer_bonds(&positions, &elements, n, &HashSet::new());
            assert_eq!(as_set(&cov), brute_force_covalent(&positions, &elements, n));
            let radii = BondRadii::with_overrides(&[(8, 1.1)]);
            let scaled = distance(&positions, &elements, n, 0.9, &radii);
            let reference = brute_force_distance(&positions, &elements, n, 0.9, &radii);
            assert_eq!(as_set(&scaled), reference);

            // A far-off outlier asks for more cells than the grid may have.
            positions.extend_from_slice(&[9999.0, 9999.0, 9999.0]);
            elements.push(19);
            let m = n + 1;
            let cov = infer_bonds(&positions, &elements, m, &HashSet::new());
            assert_eq!(as_set(&cov), brute_force_covalent(&positions, &elements, m));
            let scaled = distance(&positions, &elements, m, 0.9, &radii);
            let reference = brute_force_distance(&positions, &elements, m, 0.9, &radii);
            assert_eq!(as_set(&scaled), reference);
        }
    }

    /// Folded onto one another, clumps share cells; a clump also straddles the
    /// fold wherever it happens to lie.
    #[test]
    fn test_clumps_in_a_mostly_empty_space_match_brute_force() {
        for space in [
            [500.0f32, 500.0, 500.0],
            [9.0, 12.0, 20_000.0],
            [1500.0, 7.0, 1500.0],
        ] {
            let (centers, _) = mixed_box(70, 1.0, 3);
            let (mut positions, mut elements) = (Vec::new(), Vec::new());
            for (c, center) in centers.chunks(3).enumerate() {
                let (p, e) = mixed_box(17, 6.0, 100 + c as u32);
                positions.extend(
                    p.iter()
                        .enumerate()
                        .map(|(k, v)| center[k % 3] * space[k % 3] + v),
                );
                elements.extend(e);
            }
            let n = elements.len();
            let bonds = infer_bonds(&positions, &elements, n, &HashSet::new());
            let reference = brute_force_covalent(&positions, &elements, n);
            assert!(reference.len() > 200);
            assert_eq!(as_set(&bonds), reference, "{space:?}");
            // One radius wider than the folded grid is tall.
            let radii = BondRadii::with_overrides(&[(55, 6.0), (19, 6.0)]);
            let bonds = distance(&positions, &elements, n, 1.3, &radii);
            let reference = brute_force_distance(&positions, &elements, n, 1.3, &radii);
            assert_eq!(as_set(&bonds), reference, "{space:?}");
        }
    }
}
