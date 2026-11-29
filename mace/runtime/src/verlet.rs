//! Neighbour list with a skin, reused across calls (MD steps).
//!
//! The list is built with `r_max + skin`. It stays valid as long as no atom
//! has moved more than `skin / 2` since the build (then no pair can have
//! come from beyond `r_max + skin` to within `r_max`), and the cell, the
//! periodicity and the atom count are unchanged. Every call extracts the
//! *active* edges (`|v| < r_max`, exactly the set a fresh build returns)
//! so the kernel never sees the skin edges, whose contribution is zero.

use crate::neighbor::{self, EdgeList};

#[derive(Clone, Debug)]
struct Built {
    r_list: f64,
    cell: [[f64; 3]; 3],
    pbc: [bool; 3],
    ref_pos: Vec<[f64; 3]>,
    edges: EdgeList,
}

#[derive(Clone, Debug, Default)]
pub struct NeighborCache {
    pub skin: f64,
    built: Option<Built>,
    pub rebuilds: usize,
    pub reuses: usize,
}

impl NeighborCache {
    pub fn new(skin: f64) -> Self {
        assert!(skin >= 0.0, "skin must be non-negative");
        NeighborCache {
            skin,
            ..Default::default()
        }
    }

    fn valid(
        &self,
        positions: &[[f64; 3]],
        cell: &[[f64; 3]; 3],
        pbc: [bool; 3],
        r_max: f64,
    ) -> bool {
        let Some(b) = &self.built else { return false };
        if b.ref_pos.len() != positions.len()
            || b.cell != *cell
            || b.pbc != pbc
            || b.r_list != r_max + self.skin
        {
            return false;
        }
        let lim = 0.25 * self.skin * self.skin; // (skin / 2)^2
        b.ref_pos.iter().zip(positions).all(|(a, p)| {
            let d = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
            d[0] * d[0] + d[1] * d[1] + d[2] * d[2] <= lim
        })
    }

    /// Active edges (`|v| < r_max`), receiver-grouped, with their shifts.
    pub fn active(
        &mut self,
        positions: &[[f64; 3]],
        cell: &[[f64; 3]; 3],
        pbc: [bool; 3],
        r_max: f64,
    ) -> (EdgeList, Vec<[f64; 3]>) {
        if self.skin == 0.0 {
            self.rebuilds += 1;
            let e = neighbor::build(positions, cell, pbc, r_max);
            let s = neighbor::shifts(&e, cell);
            return (e, s);
        }
        if self.valid(positions, cell, pbc, r_max) {
            self.reuses += 1;
        } else {
            self.rebuilds += 1;
            let r_list = r_max + self.skin;
            self.built = Some(Built {
                r_list,
                cell: *cell,
                pbc,
                ref_pos: positions.to_vec(),
                edges: neighbor::build(positions, cell, pbc, r_list),
            });
        }
        let b = self.built.as_ref().unwrap();
        let shifts = neighbor::shifts(&b.edges, cell);
        let n = positions.len();
        let mut out = EdgeList {
            offsets: vec![0; n + 1],
            ..Default::default()
        };
        let mut out_shifts = Vec::with_capacity(b.edges.len());
        let r2 = r_max * r_max;
        for j in 0..n {
            for e in b.edges.offsets[j]..b.edges.offsets[j + 1] {
                let i = b.edges.sender[e] as usize;
                let s = shifts[e];
                let v = [
                    positions[j][0] - positions[i][0] + s[0],
                    positions[j][1] - positions[i][1] + s[1],
                    positions[j][2] - positions[i][2] + s[2],
                ];
                if v[0] * v[0] + v[1] * v[1] + v[2] * v[2] < r2 {
                    out.sender.push(i as u32);
                    out.receiver.push(j as u32);
                    out.unit_shift.push(b.edges.unit_shift[e]);
                    out_shifts.push(s);
                }
            }
            out.offsets[j + 1] = out.sender.len();
        }
        (out, out_shifts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lcg(seed: &mut u64) -> f64 {
        *seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((*seed >> 11) as f64) / ((1u64 << 53) as f64)
    }

    fn sorted(e: &EdgeList) -> Vec<(u32, u32, [i32; 3])> {
        let mut v: Vec<_> = (0..e.len())
            .map(|k| (e.sender[k], e.receiver[k], e.unit_shift[k]))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn reused_list_equals_fresh_build() {
        let cell = [[7.0, 0.0, 0.0], [0.8, 6.5, 0.0], [0.3, -0.4, 7.2]];
        let mut s = 3u64;
        let mut pos: Vec<[f64; 3]> = (0..40)
            .map(|_| [lcg(&mut s) * 7.0, lcg(&mut s) * 6.5, lcg(&mut s) * 7.2])
            .collect();
        let mut cache = NeighborCache::new(1.0);
        for step in 0..60 {
            // random walk, 0.05 A per step: some calls reuse, some rebuild
            for p in pos.iter_mut() {
                for c in p.iter_mut() {
                    *c += (lcg(&mut s) - 0.5) * 0.1;
                }
            }
            let (got, _) = cache.active(&pos, &cell, [true; 3], 3.5);
            let fresh = neighbor::build(&pos, &cell, [true; 3], 3.5);
            assert_eq!(sorted(&got), sorted(&fresh), "step {step}");
            for j in 0..pos.len() {
                for k in got.offsets[j]..got.offsets[j + 1] {
                    assert_eq!(got.receiver[k] as usize, j);
                }
            }
        }
        assert!(
            cache.reuses > 0 && cache.rebuilds > 1,
            "{} reuses {} rebuilds",
            cache.reuses,
            cache.rebuilds
        );
        // a changed cell forces a rebuild
        let before = cache.rebuilds;
        let mut cell2 = cell;
        cell2[0][0] += 0.01;
        cache.active(&pos, &cell2, [true; 3], 3.5);
        assert_eq!(cache.rebuilds, before + 1);
    }

    #[test]
    fn zero_skin_always_rebuilds() {
        let cell = [[5.0, 0.0, 0.0], [0.0, 5.0, 0.0], [0.0, 0.0, 5.0]];
        let pos = vec![[0.0, 0.0, 0.0], [1.0, 0.5, 0.0]];
        let mut c = NeighborCache::new(0.0);
        c.active(&pos, &cell, [false; 3], 3.0);
        c.active(&pos, &cell, [false; 3], 3.0);
        assert_eq!((c.rebuilds, c.reuses), (2, 0));
    }
}
