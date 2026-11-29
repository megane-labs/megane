//! Cell-list neighbour search with periodic images.
//!
//! Produces the same directed edge set as mace-torch's
//! `get_neighborhood` (matscipy `ijS`): every `(sender i, receiver j, S)`
//! with `|r_j - r_i + S·cell| < cutoff`, excluding `i == j` with `S == 0`.
//! Atoms therefore see their own periodic images when the cell is small.
//! Triclinic cells and any combination of periodic directions are
//! supported. Edges are grouped by receiver (CSR via [`EdgeList::offsets`]).

/// Directed edges grouped by receiver.
#[derive(Clone, Debug, Default)]
pub struct EdgeList {
    /// `offsets[j]..offsets[j+1]` are the edges whose receiver is `j`.
    pub offsets: Vec<usize>,
    pub sender: Vec<u32>,
    pub receiver: Vec<u32>,
    /// Integer lattice shift `S` (zero along non-periodic directions).
    pub unit_shift: Vec<[i32; 3]>,
}

impl EdgeList {
    pub fn len(&self) -> usize {
        self.sender.len()
    }
    pub fn is_empty(&self) -> bool {
        self.sender.is_empty()
    }
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn norm(a: [f64; 3]) -> f64 {
    dot(a, a).sqrt()
}
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn scale(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

/// Lattice basis used for binning. Periodic rows are the cell vectors;
/// a non-periodic row is a unit vector orthogonal to every periodic one
/// (as mace-torch does), so no image can move an atom along it.
fn search_basis(cell: &[[f64; 3]; 3], pbc: [bool; 3]) -> [[f64; 3]; 3] {
    let mut basis = [[0.0; 3]; 3];
    let mut ortho: Vec<[f64; 3]> = Vec::new(); // orthonormal span so far
    let push = |v: [f64; 3], ortho: &mut Vec<[f64; 3]>| -> Option<[f64; 3]> {
        let mut r = v;
        for o in ortho.iter() {
            r = sub(r, scale(*o, dot(r, *o)));
        }
        let n = norm(r);
        if n > 1e-8 * norm(v).max(1.0) {
            let u = scale(r, 1.0 / n);
            ortho.push(u);
            Some(u)
        } else {
            None
        }
    };
    for d in 0..3 {
        if pbc[d] {
            basis[d] = cell[d];
            assert!(
                push(cell[d], &mut ortho).is_some(),
                "periodic cell vectors are linearly dependent"
            );
        }
    }
    let eye = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for d in 0..3 {
        if !pbc[d] {
            let mut found = None;
            for cand in [eye[d], eye[0], eye[1], eye[2]] {
                if let Some(u) = push(cand, &mut ortho) {
                    found = Some(u);
                    break;
                }
            }
            basis[d] = found.expect("cannot complete the search basis");
        }
    }
    basis
}

fn invert(m: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    // rows of the inverse-transpose are the dual vectors
    let c0 = cross(m[1], m[2]);
    let c1 = cross(m[2], m[0]);
    let c2 = cross(m[0], m[1]);
    let det = dot(m[0], c0);
    assert!(det.abs() > 1e-12, "degenerate cell");
    // inv[i][j] such that f = r * inv  (row vector convention r = f * m)
    let mut inv = [[0.0; 3]; 3];
    for i in 0..3 {
        inv[i][0] = c0[i] / det;
        inv[i][1] = c1[i] / det;
        inv[i][2] = c2[i] / det;
    }
    inv
}

/// Build the directed edge list.
pub fn build(
    positions: &[[f64; 3]],
    cell: &[[f64; 3]; 3],
    pbc: [bool; 3],
    cutoff: f64,
) -> EdgeList {
    let n = positions.len();
    let mut out = EdgeList {
        offsets: vec![0; n + 1],
        ..Default::default()
    };
    if n == 0 {
        return out;
    }
    let basis = search_basis(cell, pbc);
    let inv = invert(&basis);
    // fractional coordinates and wrapping
    let mut frac = vec![[0.0f64; 3]; n];
    let mut wrap = vec![[0i32; 3]; n];
    for (i, r) in positions.iter().enumerate() {
        for d in 0..3 {
            let f = r[0] * inv[0][d] + r[1] * inv[1][d] + r[2] * inv[2][d];
            if pbc[d] {
                let t = f.floor();
                wrap[i][d] = t as i32;
                let mut w = f - t;
                if w >= 1.0 {
                    // f slightly below an integer can round up to 1.0
                    w -= 1.0;
                    wrap[i][d] += 1;
                }
                frac[i][d] = w;
            } else {
                frac[i][d] = f;
            }
        }
    }
    // plane spacings h_d = 1 / |dual_d|; a sphere spans +-cutoff/h_d in f_d
    let dual = [
        [inv[0][0], inv[1][0], inv[2][0]],
        [inv[0][1], inv[1][1], inv[2][1]],
        [inv[0][2], inv[1][2], inv[2][2]],
    ];
    let mut nbins = [1usize; 3];
    let mut lo = [0.0f64; 3];
    let mut width = [1.0f64; 3];
    let mut reach = [0i64; 3];
    for d in 0..3 {
        let span = cutoff * norm(dual[d]); // fractional extent of the sphere
        if pbc[d] {
            nbins[d] = ((1.0 / span).floor() as usize).clamp(1, 1 << 16);
            lo[d] = 0.0;
            width[d] = 1.0 / nbins[d] as f64;
            reach[d] = (span / width[d]).ceil() as i64;
        } else {
            let (mut mn, mut mx) = (f64::INFINITY, f64::NEG_INFINITY);
            for f in &frac {
                mn = mn.min(f[d]);
                mx = mx.max(f[d]);
            }
            let extent = (mx - mn).max(0.0);
            nbins[d] = ((extent / span).floor() as usize).clamp(1, 1 << 16);
            lo[d] = mn;
            width[d] = if extent > 0.0 {
                extent / nbins[d] as f64
            } else {
                1.0
            };
            reach[d] = if nbins[d] > 1 {
                (span / width[d]).ceil() as i64
            } else {
                0
            };
        }
    }
    let total_bins = nbins[0] * nbins[1] * nbins[2];
    let bin_of = |f: &[f64; 3]| -> [usize; 3] {
        let mut b = [0usize; 3];
        for d in 0..3 {
            let x = ((f[d] - lo[d]) / width[d]).floor() as i64;
            b[d] = x.clamp(0, nbins[d] as i64 - 1) as usize;
        }
        b
    };
    let flat = |b: [usize; 3]| (b[0] * nbins[1] + b[1]) * nbins[2] + b[2];
    // counting sort atoms into bins
    let mut start = vec![0usize; total_bins + 1];
    let bins: Vec<[usize; 3]> = frac.iter().map(bin_of).collect();
    for b in &bins {
        start[flat(*b) + 1] += 1;
    }
    for k in 0..total_bins {
        start[k + 1] += start[k];
    }
    let mut fill = start.clone();
    let mut sorted = vec![0u32; n];
    for (i, b) in bins.iter().enumerate() {
        let k = flat(*b);
        sorted[fill[k]] = i as u32;
        fill[k] += 1;
    }
    let cut2 = cutoff * cutoff;
    let to_cart = |f: [f64; 3]| -> [f64; 3] {
        [
            f[0] * basis[0][0] + f[1] * basis[1][0] + f[2] * basis[2][0],
            f[0] * basis[0][1] + f[1] * basis[1][1] + f[2] * basis[2][1],
            f[0] * basis[0][2] + f[1] * basis[1][2] + f[2] * basis[2][2],
        ]
    };
    // receiver-major loop: edges come out grouped by receiver
    for j in 0..n {
        let bj = bins[j];
        let fj = frac[j];
        for o0 in -reach[0]..=reach[0] {
            for o1 in -reach[1]..=reach[1] {
                for o2 in -reach[2]..=reach[2] {
                    let off = [o0, o1, o2];
                    let mut nb = [0usize; 3];
                    let mut image = [0i64; 3];
                    let mut skip = false;
                    for d in 0..3 {
                        let x = bj[d] as i64 + off[d];
                        if pbc[d] {
                            image[d] = x.div_euclid(nbins[d] as i64);
                            nb[d] = x.rem_euclid(nbins[d] as i64) as usize;
                        } else if x < 0 || x >= nbins[d] as i64 {
                            skip = true;
                        } else {
                            nb[d] = x as usize;
                        }
                    }
                    if skip {
                        continue;
                    }
                    let k = flat(nb);
                    for &i in &sorted[start[k]..start[k + 1]] {
                        let i = i as usize;
                        if i == j && image == [0, 0, 0] {
                            continue;
                        }
                        // sender i at image `image`: v = r_j - (r_i + image)
                        let fi = frac[i];
                        let df = [
                            fj[0] - fi[0] - image[0] as f64,
                            fj[1] - fi[1] - image[1] as f64,
                            fj[2] - fi[2] - image[2] as f64,
                        ];
                        let v = to_cart(df);
                        if dot(v, v) < cut2 {
                            // v = r_j - r_i + S·cell with original positions
                            let mut s = [0i32; 3];
                            for d in 0..3 {
                                if pbc[d] {
                                    s[d] = wrap[i][d] - wrap[j][d] - image[d] as i32;
                                }
                            }
                            out.sender.push(i as u32);
                            out.receiver.push(j as u32);
                            out.unit_shift.push(s);
                        }
                    }
                }
            }
        }
        out.offsets[j + 1] = out.sender.len();
    }
    out
}

/// Cartesian shift `S·cell` of every edge.
pub fn shifts(edges: &EdgeList, cell: &[[f64; 3]; 3]) -> Vec<[f64; 3]> {
    edges
        .unit_shift
        .iter()
        .map(|s| {
            let mut v = [0.0; 3];
            for d in 0..3 {
                for c in 0..3 {
                    v[c] += s[d] as f64 * cell[d][c];
                }
            }
            v
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brute(
        positions: &[[f64; 3]],
        cell: &[[f64; 3]; 3],
        pbc: [bool; 3],
        rc: f64,
    ) -> Vec<(u32, u32, [i32; 3])> {
        let r = |d: usize| if pbc[d] { 9 } else { 0 };
        let mut v = Vec::new();
        for i in 0..positions.len() {
            for j in 0..positions.len() {
                for a in -r(0)..=r(0) {
                    for b in -r(1)..=r(1) {
                        for c in -r(2)..=r(2) {
                            if i == j && a == 0 && b == 0 && c == 0 {
                                continue;
                            }
                            let mut d = sub(positions[j], positions[i]);
                            for k in 0..3 {
                                d[k] += a as f64 * cell[0][k]
                                    + b as f64 * cell[1][k]
                                    + c as f64 * cell[2][k];
                            }
                            if dot(d, d) < rc * rc {
                                v.push((i as u32, j as u32, [a, b, c]));
                            }
                        }
                    }
                }
            }
        }
        v.sort();
        v
    }

    fn lcg(seed: &mut u64) -> f64 {
        *seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((*seed >> 11) as f64) / ((1u64 << 53) as f64)
    }

    fn check(cell: [[f64; 3]; 3], pbc: [bool; 3], n: usize, rc: f64, seed: u64, spread: f64) {
        let mut s = seed;
        let pos: Vec<[f64; 3]> = (0..n)
            .map(|_| {
                [
                    lcg(&mut s) * spread - 1.0,
                    lcg(&mut s) * spread + 2.0,
                    lcg(&mut s) * spread - 3.0,
                ]
            })
            .collect();
        let e = build(&pos, &cell, pbc, rc);
        let mut got: Vec<_> = (0..e.len())
            .map(|k| (e.sender[k], e.receiver[k], e.unit_shift[k]))
            .collect();
        // receiver grouping
        for j in 0..n {
            for k in e.offsets[j]..e.offsets[j + 1] {
                assert_eq!(e.receiver[k] as usize, j);
            }
        }
        got.sort();
        assert_eq!(
            got,
            brute(&pos, &cell, pbc, rc),
            "cell {cell:?} pbc {pbc:?}"
        );
    }

    #[test]
    fn matches_brute_force() {
        let cubic = [[6.0, 0.0, 0.0], [0.0, 6.0, 0.0], [0.0, 0.0, 6.0]];
        let small = [[2.5, 0.0, 0.0], [0.0, 3.1, 0.0], [0.0, 0.0, 2.7]];
        let tric = [[4.6, 0.0, 0.0], [1.3, 4.9, 0.0], [-0.8, 1.1, 5.3]];
        let skew = [[3.0, 0.0, 0.0], [2.6, 1.6, 0.0], [1.4, 0.9, 2.2]];
        for (k, cell) in [cubic, small, tric, skew].into_iter().enumerate() {
            for pbc in [
                [true; 3],
                [false; 3],
                [true, true, false],
                [false, true, false],
            ] {
                check(cell, pbc, 23, 4.0, 7 + k as u64, 5.0);
                check(cell, pbc, 9, 2.0, 11 + k as u64, 9.0);
            }
        }
    }

    #[test]
    fn empty_and_single() {
        let cell = [[5.0, 0.0, 0.0], [0.0, 5.0, 0.0], [0.0, 0.0, 5.0]];
        assert!(build(&[], &cell, [true; 3], 3.0).is_empty());
        // one atom in a small periodic cell sees its own images
        let e = build(
            &[[0.1, 0.2, 0.3]],
            &[[2.0, 0.0, 0.0], [0.0, 2.0, 0.0], [0.0, 0.0, 2.0]],
            [true; 3],
            2.1,
        );
        assert_eq!(e.len(), 6);
        assert!(build(&[[0.1, 0.2, 0.3]], &cell, [false; 3], 3.0).is_empty());
    }
}
