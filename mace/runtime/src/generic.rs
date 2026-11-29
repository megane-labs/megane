//! Generic ("interpreted") engine: walks a [`ModelDesc`] with plain loops.
//!
//! It is a direct transcription of `mace_codegen/reference.py` and serves as
//! (a) the correctness baseline the specialised generated kernels are
//! checked against, and (b) the "before" column of every Phase 4
//! measurement. Dimensions are runtime values and the U tensors are used
//! dense, exactly like mace-torch's recursive contraction.

use crate::desc::*;
use crate::neighbor::EdgeList;

#[inline]
pub fn silu(x: f64) -> f64 {
    x / (1.0 + (-x).exp())
}

/// `d silu / dx`
#[inline]
pub fn silu_grad(x: f64) -> f64 {
    let s = 1.0 / (1.0 + (-x).exp());
    s * (1.0 + x * (1.0 - s))
}

/// Envelope `u(r)` of mace's `PolynomialCutoff` and its derivative.
#[inline]
pub fn poly_cutoff(r: f64, r_max: f64, p: i32) -> (f64, f64) {
    if r >= r_max {
        return (0.0, 0.0);
    }
    let pf = p as f64;
    let x = r / r_max;
    let xp = x.powi(p);
    let a = (pf + 1.0) * (pf + 2.0) / 2.0;
    let b = pf * (pf + 2.0);
    let c = pf * (pf + 1.0) / 2.0;
    let u = 1.0 - a * xp + b * xp * x - c * xp * x * x;
    let du = (-a * pf * xp / x + b * (pf + 1.0) * xp - c * (pf + 2.0) * xp * x) / r_max;
    (u, du)
}

/// Per-edge geometry shared by all layers.
pub struct EdgeGeom {
    pub n_sh: usize,
    pub n_feat: usize,
    pub vec: Vec<[f64; 3]>,
    pub len: Vec<f64>,
    /// `[E][n_sh]`
    pub sh: Vec<f64>,
    /// radial features fed to the MLPs `[E][n_bessel]`
    pub feats: Vec<f64>,
    /// envelope multiplying the TP weights (1 when it is on the features)
    pub tp_cut: Vec<f64>,
}

pub fn edge_geometry(
    d: &ModelDesc,
    w: &[f64],
    positions: &[[f64; 3]],
    edges: &EdgeList,
    shifts: &[[f64; 3]],
) -> EdgeGeom {
    let ne = edges.len();
    let n_sh = d.n_sh();
    let nb = d.n_bessel;
    let bw = &w[d.bessel_off..d.bessel_off + nb];
    let mut g = EdgeGeom {
        n_sh,
        n_feat: nb,
        vec: Vec::with_capacity(ne),
        len: Vec::with_capacity(ne),
        sh: vec![0.0; ne * n_sh],
        feats: vec![0.0; ne * nb],
        tp_cut: vec![1.0; ne],
    };
    for e in 0..ne {
        let s = edges.sender[e] as usize;
        let r = edges.receiver[e] as usize;
        let v = [
            positions[r][0] - positions[s][0] + shifts[e][0],
            positions[r][1] - positions[s][1] + shifts[e][1],
            positions[r][2] - positions[s][2] + shifts[e][2],
        ];
        let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        let inv = 1.0 / len.max(1e-12);
        let u = [v[0] * inv, v[1] * inv, v[2] * inv];
        let y = &mut g.sh[e * n_sh..(e + 1) * n_sh];
        for t in d.sh_terms {
            y[t.comp] += t.coef
                * u[0].powi(t.pow[0] as i32)
                * u[1].powi(t.pow[1] as i32)
                * u[2].powi(t.pow[2] as i32);
        }
        let (cut, _) = poly_cutoff(len, d.r_max, d.cutoff_p);
        let f = &mut g.feats[e * nb..(e + 1) * nb];
        for k in 0..nb {
            let b = d.bessel_prefactor * (bw[k] * len).sin() / len;
            f[k] = if d.cutoff_on_features { b * cut } else { b };
        }
        if !d.cutoff_on_features {
            g.tp_cut[e] = cut;
        }
        g.vec.push(v);
        g.len.push(len);
    }
    g
}

/// `y += x . W` for every path, on `n` rows.
pub fn lin_apply(
    lin: &BlockLinear,
    w: &[f64],
    x: &[f64],
    n: usize,
    species: &[usize],
    y: &mut [f64],
) {
    let din = irreps_dim(lin.irreps_in);
    let dout = irreps_dim(lin.irreps_out);
    let oi = irreps_offsets(lin.irreps_in);
    let oo = irreps_offsets(lin.irreps_out);
    for p in lin.paths {
        let ia = lin.irreps_in[p.a];
        let ib = lin.irreps_out[p.b];
        let (ma, mb, dd) = (ia.mul, ib.mul, ia.d());
        for i in 0..n {
            let wm = if lin.per_element {
                &w[p.w_off + species[i] * ma * mb..]
            } else {
                &w[p.w_off..]
            };
            let xr = &x[i * din + oi[p.a]..];
            let yr = &mut y[i * dout + oo[p.b]..];
            for u in 0..ma {
                for v in 0..mb {
                    let c = wm[u * mb + v];
                    for m in 0..dd {
                        yr[v * dd + m] += xr[u * dd + m] * c;
                    }
                }
            }
        }
    }
}

/// Radial MLP for one edge; `acts[i]` receives the pre-activation of
/// hidden layer `i` when requested (needed by the backward pass).
pub fn mlp_forward(
    m: &Mlp,
    w: &[f64],
    x: &[f64],
    out: &mut [f64],
    mut pre: Option<&mut Vec<Vec<f64>>>,
) {
    let mut cur = x.to_vec();
    let nl = m.dims.len() - 1;
    for l in 0..nl {
        let (din, dout) = (m.dims[l], m.dims[l + 1]);
        let wm = &w[m.w_off[l]..m.w_off[l] + din * dout];
        let mut next = vec![0.0; dout];
        for i in 0..din {
            let xi = cur[i];
            for o in 0..dout {
                next[o] += xi * wm[i * dout + o];
            }
        }
        if l + 1 < nl {
            if let Some(p) = pre.as_deref_mut() {
                p[l].copy_from_slice(&next);
            }
            for v in next.iter_mut() {
                *v = m.act_scale * silu(*v);
            }
            cur = next;
        } else {
            out.copy_from_slice(&next);
        }
    }
}

/// Accumulate one edge's message into `msg` (row of the receiver).
pub fn tp_accumulate(tp: &ConvTp, w: &[f64], x1: &[f64], x2: &[f64], tw: &[f64], msg: &mut [f64]) {
    let o1 = irreps_offsets(tp.irreps_in1);
    let o2 = irreps_offsets(tp.irreps_in2);
    let oo = irreps_offsets(tp.irreps_out);
    for p in tp.paths {
        let i1 = tp.irreps_in1[p.i1];
        let i2 = tp.irreps_in2[p.i2];
        let io = tp.irreps_out[p.io];
        let (d1, d2, d3) = (i1.d(), i2.d(), io.d());
        let cg = &w[p.cg_off..p.cg_off + d1 * d2 * d3];
        for u in 0..i1.mul {
            let wu = tw[p.w_off + u];
            for k in 0..d3 {
                let mut acc = 0.0;
                for i in 0..d1 {
                    for j in 0..d2 {
                        acc += cg[(i * d2 + j) * d3 + k]
                            * x1[o1[p.i1] + u * d1 + i]
                            * x2[o2[p.i2] + j];
                    }
                }
                msg[oo[p.io] + u * d3 + k] += wu * acc;
            }
        }
    }
}

/// `[N, sum mul(2l+1)]` (mul_ir) -> `[N][K][n_ell]`.
pub fn reshape(irreps: &[Irrep], x: &[f64], n: usize) -> Vec<f64> {
    let k = irreps[0].mul;
    let dim = irreps_dim(irreps);
    let n_ell: usize = irreps.iter().map(|i| i.d()).sum();
    let mut a = vec![0.0; n * k * n_ell];
    for i in 0..n {
        let (mut off, mut ell) = (0, 0);
        for ir in irreps {
            let d = ir.d();
            for c in 0..k {
                for m in 0..d {
                    a[(i * k + c) * n_ell + ell + m] = x[i * dim + off + c * d + m];
                }
            }
            off += ir.dim();
            ell += d;
        }
    }
    a
}

/// Dense coupling tensors `T_nu[e][c] = sum_k U_nu[.., k] W_nu[e, k, c]`,
/// built for the elements present (exactly the order torch contracts in).
pub struct ContractionTables {
    /// `t[nu-1][elem]`: `[K][dM * n_ell^nu]` (empty for absent elements)
    pub t: Vec<Vec<Vec<f64>>>,
}

pub fn contraction_tables(
    c: &Contraction,
    w: &[f64],
    n_ell: usize,
    k: usize,
    n_elem: usize,
    present: &[bool],
) -> ContractionTables {
    let dm = 2 * c.l + 1;
    let mut t = Vec::new();
    for nu in 1..=c.correlation {
        let np = c.n_params[nu - 1];
        let width = dm * n_ell.pow(nu as u32);
        let u = &w[c.u_off[nu - 1]..c.u_off[nu - 1] + width * np];
        let mut per_elem = Vec::with_capacity(n_elem);
        for e in 0..n_elem {
            if !present[e] {
                per_elem.push(Vec::new());
                continue;
            }
            let we = &w[c.w_off[nu - 1] + e * np * k..c.w_off[nu - 1] + (e + 1) * np * k];
            let mut tab = vec![0.0; k * width];
            for x in 0..width {
                for p in 0..np {
                    let uv = u[x * np + p];
                    if uv == 0.0 {
                        continue;
                    }
                    for ch in 0..k {
                        tab[ch * width + x] += uv * we[p * k + ch];
                    }
                }
            }
            per_elem.push(tab);
        }
        t.push(per_elem);
    }
    ContractionTables { t }
}

/// Contract one channel: `a` is `[n_ell]`, returns `[2L+1]`.
pub fn contract_channel(
    c: &Contraction,
    tabs: &ContractionTables,
    elem: usize,
    ch: usize,
    n_ell: usize,
    a: &[f64],
    out: &mut [f64],
) {
    let dm = 2 * c.l + 1;
    let nu_max = c.correlation;
    let width = |nu: usize| dm * n_ell.pow(nu as u32);
    // cur = T_numax contracted over its last index
    let t = &tabs.t[nu_max - 1][elem][ch * width(nu_max)..(ch + 1) * width(nu_max)];
    let mut cur = vec![0.0; width(nu_max - 1)];
    for (x, v) in cur.iter_mut().enumerate() {
        let row = &t[x * n_ell..(x + 1) * n_ell];
        *v = row.iter().zip(a).map(|(p, q)| p * q).sum();
    }
    for nu in (1..nu_max).rev() {
        let t = &tabs.t[nu - 1][elem][ch * width(nu)..(ch + 1) * width(nu)];
        for (v, tv) in cur.iter_mut().zip(t) {
            *v += tv;
        }
        let mut next = vec![0.0; width(nu - 1)];
        for (x, v) in next.iter_mut().enumerate() {
            let row = &cur[x * n_ell..(x + 1) * n_ell];
            *v = row.iter().zip(a).map(|(p, q)| p * q).sum();
        }
        cur = next;
    }
    out.copy_from_slice(&cur[..dm]);
}

/// Everything the backward pass needs from the forward pass.
pub struct Tape {
    pub geom: EdgeGeom,
    /// node features entering each layer `[N][D_in]`, plus the final ones
    pub h: Vec<Vec<f64>>,
    /// `linear_up` output per layer
    pub hup: Vec<Vec<f64>>,
    /// reshaped interaction output per layer `[N][K][n_ell]`
    pub a: Vec<Vec<f64>>,
    pub tables: Vec<Vec<ContractionTables>>,
}

pub struct Forward {
    pub energy: f64,
    /// `energy` minus the constant `sum E0` (summed separately so that
    /// finite differences are not swamped by the large reference energies)
    pub interaction_energy: f64,
    pub node_energy: Vec<f64>,
    pub tape: Tape,
}

pub fn forward(
    d: &ModelDesc,
    w: &[f64],
    positions: &[[f64; 3]],
    species: &[usize],
    edges: &EdgeList,
    shifts: &[[f64; 3]],
) -> Forward {
    let n = positions.len();
    let geom = edge_geometry(d, w, positions, edges, shifts);
    let n_elem = d.n_elem();
    let mut present = vec![false; n_elem];
    for &s in species {
        present[s] = true;
    }
    // embedding
    let k0 = d.n_feat0;
    let mut h = vec![0.0; n * k0];
    for i in 0..n {
        h[i * k0..(i + 1) * k0].copy_from_slice(
            &w[d.embedding_off + species[i] * k0..d.embedding_off + (species[i] + 1) * k0],
        );
    }
    let mut tape = Tape {
        geom,
        h: Vec::new(),
        hup: Vec::new(),
        a: Vec::new(),
        tables: Vec::new(),
    };
    let mut node_inter = vec![0.0; n];
    for (t, layer) in d.layers.iter().enumerate() {
        let din = irreps_dim(layer.irreps_in);
        let dhid = irreps_dim(layer.hidden_out);
        let dmid = irreps_dim(layer.tp.irreps_out);
        let dtgt = irreps_dim(layer.target_irreps);
        let mut sc = vec![0.0; n * irreps_dim(layer.skip.irreps_out)];
        if layer.residual {
            lin_apply(&layer.skip, w, &h, n, species, &mut sc);
        }
        let mut hup = vec![0.0; n * din];
        lin_apply(&layer.linear_up, w, &h, n, species, &mut hup);
        let mut msg = vec![0.0; n * dmid];
        let numel = layer.tp.weight_numel;
        let mut tw = vec![0.0; numel];
        let geom = &tape.geom;
        for e in 0..edges.len() {
            let s = edges.sender[e] as usize;
            let r = edges.receiver[e] as usize;
            mlp_forward(
                &layer.radial,
                w,
                &geom.feats[e * geom.n_feat..(e + 1) * geom.n_feat],
                &mut tw,
                None,
            );
            let cut = geom.tp_cut[e];
            if cut != 1.0 {
                for v in tw.iter_mut() {
                    *v *= cut;
                }
            }
            tp_accumulate(
                &layer.tp,
                w,
                &hup[s * din..(s + 1) * din],
                &geom.sh[e * geom.n_sh..(e + 1) * geom.n_sh],
                &tw,
                &mut msg[r * dmid..(r + 1) * dmid],
            );
        }
        let mut lin = vec![0.0; n * dtgt];
        lin_apply(&layer.linear, w, &msg, n, species, &mut lin);
        for v in lin.iter_mut() {
            *v /= layer.avg_num_neighbors;
        }
        if !layer.residual {
            let mut skipped = vec![0.0; n * dtgt];
            lin_apply(&layer.skip, w, &lin, n, species, &mut skipped);
            lin = skipped;
        }
        let a = reshape(layer.target_irreps, &lin, n);
        let kch = layer.target_irreps[0].mul;
        let n_ell = layer.n_ell;
        let tables: Vec<ContractionTables> = layer
            .contractions
            .iter()
            .map(|c| contraction_tables(c, w, n_ell, kch, n_elem, &present))
            .collect();
        let mut b = vec![0.0; n * dhid];
        for i in 0..n {
            let mut off = 0;
            for (c, tab) in layer.contractions.iter().zip(&tables) {
                let dm = 2 * c.l + 1;
                for ch in 0..kch {
                    let ai = &a[(i * kch + ch) * n_ell..(i * kch + ch + 1) * n_ell];
                    contract_channel(
                        c,
                        tab,
                        species[i],
                        ch,
                        n_ell,
                        ai,
                        &mut b[i * dhid + off + ch * dm..i * dhid + off + (ch + 1) * dm],
                    );
                }
                off += kch * dm;
            }
        }
        let mut hn = vec![0.0; n * dhid];
        lin_apply(&layer.product_linear, w, &b, n, species, &mut hn);
        if layer.use_sc && layer.residual {
            for (x, y) in hn.iter_mut().zip(&sc) {
                *x += y;
            }
        }
        // readout of this layer
        let ro = &d.readouts[t];
        let e_t = readout_forward(ro, w, &hn, n, species);
        for i in 0..n {
            node_inter[i] += e_t[i];
        }
        tape.h.push(h);
        tape.hup.push(hup);
        tape.a.push(a);
        tape.tables.push(tables);
        h = hn;
    }
    tape.h.push(h);
    let mut node_energy = vec![0.0; n];
    let (mut e0_sum, mut inter_sum) = (0.0, 0.0);
    for i in 0..n {
        let e0 = w[d.e0_off + species[i]];
        let inter = if d.scale_shift {
            d.scale * node_inter[i] + d.shift
        } else {
            node_inter[i]
        };
        node_energy[i] = e0 + inter;
        e0_sum += e0;
        inter_sum += inter;
    }
    Forward {
        energy: e0_sum + inter_sum,
        interaction_energy: inter_sum,
        node_energy,
        tape,
    }
}

pub fn readout_forward(
    ro: &Readout,
    w: &[f64],
    h: &[f64],
    n: usize,
    species: &[usize],
) -> Vec<f64> {
    let d1 = irreps_dim(ro.linear1.irreps_out);
    let mut y = vec![0.0; n * d1];
    lin_apply(&ro.linear1, w, h, n, species, &mut y);
    match &ro.linear2 {
        None => y,
        Some(l2) => {
            for v in y.iter_mut() {
                *v = ro.act_scale * silu(*v);
            }
            let mut z = vec![0.0; n * irreps_dim(l2.irreps_out)];
            lin_apply(l2, w, &y, n, species, &mut z);
            z
        }
    }
}

// ---------------------------------------------------------------------------
// Backward pass (forces). Written out by hand, no automatic differentiation.

/// `gx += gy . W^T` for every path (adjoint of [`lin_apply`]).
pub fn lin_apply_t(
    lin: &BlockLinear,
    w: &[f64],
    gy: &[f64],
    n: usize,
    species: &[usize],
    gx: &mut [f64],
) {
    let din = irreps_dim(lin.irreps_in);
    let dout = irreps_dim(lin.irreps_out);
    let oi = irreps_offsets(lin.irreps_in);
    let oo = irreps_offsets(lin.irreps_out);
    for p in lin.paths {
        let ia = lin.irreps_in[p.a];
        let ib = lin.irreps_out[p.b];
        let (ma, mb, dd) = (ia.mul, ib.mul, ia.d());
        for i in 0..n {
            let wm = if lin.per_element {
                &w[p.w_off + species[i] * ma * mb..]
            } else {
                &w[p.w_off..]
            };
            let gyr = &gy[i * dout + oo[p.b]..];
            let gxr = &mut gx[i * din + oi[p.a]..];
            for u in 0..ma {
                for v in 0..mb {
                    let c = wm[u * mb + v];
                    for m in 0..dd {
                        gxr[u * dd + m] += gyr[v * dd + m] * c;
                    }
                }
            }
        }
    }
}

/// d(readout)/dh for every node (the readout output is one scalar per node).
pub fn readout_backward(
    ro: &Readout,
    w: &[f64],
    h: &[f64],
    n: usize,
    species: &[usize],
    scale: f64,
    gh: &mut [f64],
) {
    let d1 = irreps_dim(ro.linear1.irreps_out);
    match &ro.linear2 {
        None => {
            let g = vec![scale; n * d1];
            lin_apply_t(&ro.linear1, w, &g, n, species, gh);
        }
        Some(l2) => {
            let mut z = vec![0.0; n * d1];
            lin_apply(&ro.linear1, w, h, n, species, &mut z);
            let d2 = irreps_dim(l2.irreps_out);
            let mut gy = vec![0.0; n * d1];
            lin_apply_t(l2, w, &vec![scale; n * d2], n, species, &mut gy);
            for (g, zv) in gy.iter_mut().zip(&z) {
                *g *= ro.act_scale * silu_grad(*zv);
            }
            lin_apply_t(&ro.linear1, w, &gy, n, species, gh);
        }
    }
}

/// Backward of [`contract_channel`]: `ga += (dB/da)^T gb`.
pub fn contract_channel_backward(
    c: &Contraction,
    tabs: &ContractionTables,
    elem: usize,
    ch: usize,
    n_ell: usize,
    a: &[f64],
    gb: &[f64],
    ga: &mut [f64],
) {
    let dm = 2 * c.l + 1;
    let nu_max = c.correlation;
    let width = |nu: usize| dm * n_ell.pow(nu as u32);
    let tmax = &tabs.t[nu_max - 1][elem][ch * width(nu_max)..(ch + 1) * width(nu_max)];
    // recompute the forward, keeping y_nu = cur + T_nu (nu = nu_max-1 .. 1)
    let mut ys: Vec<Vec<f64>> = vec![Vec::new(); nu_max];
    let mut cur = vec![0.0; width(nu_max - 1)];
    for (x, v) in cur.iter_mut().enumerate() {
        *v = tmax[x * n_ell..(x + 1) * n_ell]
            .iter()
            .zip(a)
            .map(|(p, q)| p * q)
            .sum();
    }
    for nu in (1..nu_max).rev() {
        let t = &tabs.t[nu - 1][elem][ch * width(nu)..(ch + 1) * width(nu)];
        let y: Vec<f64> = cur.iter().zip(t).map(|(p, q)| p + q).collect();
        let mut next = vec![0.0; width(nu - 1)];
        for (x, v) in next.iter_mut().enumerate() {
            *v = y[x * n_ell..(x + 1) * n_ell]
                .iter()
                .zip(a)
                .map(|(p, q)| p * q)
                .sum();
        }
        ys[nu] = y;
        cur = next;
    }
    // reverse: g_cur has the shape of the contraction output at each stage
    let mut gcur = gb[..dm].to_vec();
    for nu in 1..nu_max {
        let y = &ys[nu];
        let mut gy = vec![0.0; width(nu)];
        for (x, g) in gcur.iter().enumerate() {
            for i in 0..n_ell {
                gy[x * n_ell + i] = g * a[i];
                ga[i] += g * y[x * n_ell + i];
            }
        }
        gcur = gy; // y_nu = cur_prev + T_nu
    }
    for (x, g) in gcur.iter().enumerate() {
        for i in 0..n_ell {
            ga[i] += g * tmax[x * n_ell + i];
        }
    }
}

/// Backward of [`tp_accumulate`] for one edge.
#[allow(clippy::too_many_arguments)]
pub fn tp_backward(
    tp: &ConvTp,
    w: &[f64],
    x1: &[f64],
    x2: &[f64],
    tw: &[f64],
    g: &[f64],
    gx1: &mut [f64],
    gx2: &mut [f64],
    gtw: &mut [f64],
) {
    let o1 = irreps_offsets(tp.irreps_in1);
    let o2 = irreps_offsets(tp.irreps_in2);
    let oo = irreps_offsets(tp.irreps_out);
    for p in tp.paths {
        let i1 = tp.irreps_in1[p.i1];
        let i2 = tp.irreps_in2[p.i2];
        let io = tp.irreps_out[p.io];
        let (d1, d2, d3) = (i1.d(), i2.d(), io.d());
        let cg = &w[p.cg_off..p.cg_off + d1 * d2 * d3];
        for u in 0..i1.mul {
            let wu = tw[p.w_off + u];
            let gu = &g[oo[p.io] + u * d3..oo[p.io] + (u + 1) * d3];
            let xu = &x1[o1[p.i1] + u * d1..o1[p.i1] + (u + 1) * d1];
            let mut gw = 0.0;
            for i in 0..d1 {
                for j in 0..d2 {
                    let mut s = 0.0;
                    for k in 0..d3 {
                        s += cg[(i * d2 + j) * d3 + k] * gu[k];
                    }
                    // s = sum_k cg[i,j,k] g[u,k]
                    gw += s * xu[i] * x2[o2[p.i2] + j];
                    gx1[o1[p.i1] + u * d1 + i] += wu * s * x2[o2[p.i2] + j];
                    gx2[o2[p.i2] + j] += wu * s * xu[i];
                }
            }
            gtw[p.w_off + u] += gw;
        }
    }
}

/// Backward of [`mlp_forward`]; `pre[l]` are the hidden pre-activations.
pub fn mlp_backward(m: &Mlp, w: &[f64], pre: &[Vec<f64>], gout: &[f64], gx: &mut [f64]) {
    let nl = m.dims.len() - 1;
    let mut g = gout.to_vec();
    for l in (0..nl).rev() {
        let (din, dout) = (m.dims[l], m.dims[l + 1]);
        let wm = &w[m.w_off[l]..m.w_off[l] + din * dout];
        let mut gin = vec![0.0; din];
        for i in 0..din {
            let row = &wm[i * dout..(i + 1) * dout];
            gin[i] = row.iter().zip(&g).map(|(a, b)| a * b).sum();
        }
        if l > 0 {
            // gin is the gradient w.r.t. the activation output of layer l-1
            for (gv, z) in gin.iter_mut().zip(&pre[l - 1]) {
                *gv *= m.act_scale * silu_grad(*z);
            }
        }
        g = gin;
    }
    gx.copy_from_slice(&g);
}

/// Forces `-dE/dr` from a forward tape.
pub fn backward(
    d: &ModelDesc,
    w: &[f64],
    positions: &[[f64; 3]],
    species: &[usize],
    edges: &EdgeList,
    fwd: &Forward,
) -> Vec<[f64; 3]> {
    let n = positions.len();
    let ne = edges.len();
    let tape = &fwd.tape;
    let geom = &tape.geom;
    let (n_sh, nb) = (geom.n_sh, geom.n_feat);
    let mut g_sh = vec![0.0; ne * n_sh];
    let mut g_feat = vec![0.0; ne * nb];
    let mut g_cut = vec![0.0; ne];
    let escale = if d.scale_shift { d.scale } else { 1.0 };
    let nlay = d.layers.len();
    // gradient w.r.t. the output of the current layer (h^{t+1})
    let mut gh_next = vec![0.0; n * irreps_dim(d.layers[nlay - 1].hidden_out)];
    for t in (0..nlay).rev() {
        let layer = &d.layers[t];
        let din = irreps_dim(layer.irreps_in);
        let dhid = irreps_dim(layer.hidden_out);
        let dmid = irreps_dim(layer.tp.irreps_out);
        let dtgt = irreps_dim(layer.target_irreps);
        readout_backward(
            &d.readouts[t],
            w,
            &tape.h[t + 1],
            n,
            species,
            escale,
            &mut gh_next,
        );
        // product: h = LinProd(B) + sc
        let mut gb = vec![0.0; n * irreps_dim(layer.product_linear.irreps_in)];
        lin_apply_t(&layer.product_linear, w, &gh_next, n, species, &mut gb);
        // contraction
        let kch = layer.target_irreps[0].mul;
        let n_ell = layer.n_ell;
        let a = &tape.a[t];
        let mut ga = vec![0.0; n * kch * n_ell];
        for i in 0..n {
            let mut off = 0;
            for (c, tab) in layer.contractions.iter().zip(&tape.tables[t]) {
                let dm = 2 * c.l + 1;
                for ch in 0..kch {
                    let base = (i * kch + ch) * n_ell;
                    let gbi = &gb[i * dhid + off + ch * dm..i * dhid + off + (ch + 1) * dm];
                    contract_channel_backward(
                        c,
                        tab,
                        species[i],
                        ch,
                        n_ell,
                        &a[base..base + n_ell],
                        gbi,
                        &mut ga[base..base + n_ell],
                    );
                }
                off += kch * dm;
            }
        }
        // reshape^T
        let mut gl = vec![0.0; n * dtgt];
        for i in 0..n {
            let (mut off, mut ell) = (0, 0);
            for ir in layer.target_irreps {
                let dd = ir.d();
                for c in 0..kch {
                    for m in 0..dd {
                        gl[i * dtgt + off + c * dd + m] = ga[(i * kch + c) * n_ell + ell + m];
                    }
                }
                off += ir.dim();
                ell += dd;
            }
        }
        if !layer.residual {
            let mut g2 = vec![0.0; n * dtgt];
            lin_apply_t(&layer.skip, w, &gl, n, species, &mut g2);
            gl = g2;
        }
        for v in gl.iter_mut() {
            *v /= layer.avg_num_neighbors;
        }
        let mut gmsg = vec![0.0; n * dmid];
        lin_apply_t(&layer.linear, w, &gl, n, species, &mut gmsg);
        // edges
        let hup = &tape.hup[t];
        let mut ghup = vec![0.0; n * din];
        let numel = layer.tp.weight_numel;
        let nhid = layer.radial.dims.len() - 2;
        let mut pre: Vec<Vec<f64>> = (0..nhid)
            .map(|l| vec![0.0; layer.radial.dims[l + 1]])
            .collect();
        let mut tw = vec![0.0; numel];
        let mut gtw = vec![0.0; numel];
        let mut gf = vec![0.0; nb];
        for e in 0..ne {
            let s = edges.sender[e] as usize;
            let r = edges.receiver[e] as usize;
            mlp_forward(
                &layer.radial,
                w,
                &geom.feats[e * nb..(e + 1) * nb],
                &mut tw,
                Some(&mut pre),
            );
            let cut = geom.tp_cut[e];
            let raw = tw.clone();
            if cut != 1.0 {
                for v in tw.iter_mut() {
                    *v *= cut;
                }
            }
            gtw.iter_mut().for_each(|v| *v = 0.0);
            tp_backward(
                &layer.tp,
                w,
                &hup[s * din..(s + 1) * din],
                &geom.sh[e * n_sh..(e + 1) * n_sh],
                &tw,
                &gmsg[r * dmid..(r + 1) * dmid],
                &mut ghup[s * din..(s + 1) * din],
                &mut g_sh[e * n_sh..(e + 1) * n_sh],
                &mut gtw,
            );
            if !d.cutoff_on_features {
                g_cut[e] += gtw.iter().zip(&raw).map(|(a, b)| a * b).sum::<f64>();
                for v in gtw.iter_mut() {
                    *v *= cut;
                }
            }
            mlp_backward(&layer.radial, w, &pre, &gtw, &mut gf);
            for k in 0..nb {
                g_feat[e * nb + k] += gf[k];
            }
        }
        // node features entering the layer
        let mut gh = vec![0.0; n * din];
        lin_apply_t(&layer.linear_up, w, &ghup, n, species, &mut gh);
        if layer.residual && layer.use_sc {
            lin_apply_t(&layer.skip, w, &gh_next, n, species, &mut gh);
        }
        gh_next = gh; // layer 0's input is the (constant) embedding
    }
    // edge vectors -> forces
    let bw = &w[d.bessel_off..d.bessel_off + nb];
    let mut forces = vec![[0.0; 3]; n];
    for e in 0..ne {
        let v = geom.vec[e];
        let len = geom.len[e];
        let inv = 1.0 / len.max(1e-12);
        let u = [v[0] * inv, v[1] * inv, v[2] * inv];
        // spherical harmonics: gradient w.r.t. u, projected on the tangent plane
        let gy = &g_sh[e * n_sh..(e + 1) * n_sh];
        let mut gu = [0.0; 3];
        for term in d.sh_terms {
            let g = gy[term.comp] * term.coef;
            if g == 0.0 {
                continue;
            }
            let pw = [term.pow[0] as i32, term.pow[1] as i32, term.pow[2] as i32];
            for c in 0..3 {
                if pw[c] == 0 {
                    continue;
                }
                let mut val = pw[c] as f64;
                for k in 0..3 {
                    let pk = if k == c { pw[k] - 1 } else { pw[k] };
                    val *= u[k].powi(pk);
                }
                gu[c] += g * val;
            }
        }
        let gdot = gu[0] * u[0] + gu[1] * u[1] + gu[2] * u[2];
        let mut gv = [
            (gu[0] - gdot * u[0]) * inv,
            (gu[1] - gdot * u[1]) * inv,
            (gu[2] - gdot * u[2]) * inv,
        ];
        // radial features
        let (cut, dcut) = poly_cutoff(len, d.r_max, d.cutoff_p);
        let mut glen = 0.0;
        for k in 0..nb {
            let (sn, cs) = (bw[k] * len).sin_cos();
            let b = d.bessel_prefactor * sn / len;
            let db = d.bessel_prefactor * (bw[k] * cs / len - sn / (len * len));
            let df = if d.cutoff_on_features {
                db * cut + b * dcut
            } else {
                db
            };
            glen += g_feat[e * nb + k] * df;
        }
        glen += g_cut[e] * dcut;
        for c in 0..3 {
            gv[c] += glen * u[c];
        }
        // v = r_recv - r_send + shift
        let s = edges.sender[e] as usize;
        let r = edges.receiver[e] as usize;
        for c in 0..3 {
            forces[r][c] -= gv[c];
            forces[s][c] += gv[c];
        }
    }
    forces
}
