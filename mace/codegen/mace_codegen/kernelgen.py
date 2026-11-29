"""Generate a model-specialised Rust kernel (``kernel.rs``) from a ModelSpec.

Data layout inside the kernel ("block-major, channel-minor"): every irreps
block of every per-node quantity is its own array ``[N][2l+1][K]``. With this
layout all equivariant linear maps are plain GEMMs over ``N*(2l+1)`` rows,
the e3nn ``reshape_irreps`` disappears (the interaction output already is
``A[ell][channel]``) and the channel-wise tensor product and symmetric
contraction are elementwise over contiguous channels.

What is specialised (baked into the code as constants):

* spherical harmonics: the fitted polynomial, monomials shared;
* conv_tp: per path, only the non-zero Clebsch-Gordan entries;
* symmetric contraction: only the non-zero entries of the U tensors after
  symmetrising over their (interchangeable) ``i`` indices, as straight-line
  polynomial code over the needed monomials ``A_a``, ``A_a A_b``,
  ``A_a A_b A_c`` (``unroll=True``) or as a static term table walked by a
  loop (``unroll=False``; see docs/unrolling.md for the measurement);
* every dimension and weight offset (``const_dims=False`` reads the channel
  count through ``black_box`` to measure what constant dimensions buy).
"""

from __future__ import annotations

import itertools
from collections import defaultdict

import numpy as np

from . import spec as S
from .rustgen import f64

CHUNK = 8  # channels per contraction step (one AVX-512 f64 vector)

# Per-atom, per-element linear map (skip_tp), split over atoms.
PNODE = """$(#[$m])*
#[allow(clippy::too_many_arguments)]
unsafe fn pnode_gemm(par: &Par, n: usize, d: usize, src: &[f64], we: &[f64], species: &[usize], dst: &mut [f64]) {
    let k = K_;
    let parts = if par.parts() <= 1 || n * d * k * k < 1 << 20 { 1 } else { par.parts().min(n) };
    let b = split_even(n, parts);
    let dp = SyncPtr::new(dst);
    par.run(parts, |p| {
        for i in b[p]..b[p + 1] {
            gemm::<I>(d, k, k, &src[i * d * k..], k, &we[species[i] * k * k..], k, unsafe { dp.slice(i * d * k, d * k) }, k);
        }
    });
}

/// Scale every block in place, split over threads.
$(#[$m])*
unsafe fn pscale(par: &Par, blocks: &mut [Buf<F>], f: f64) {
    for blk in blocks.iter_mut() {
        let n = blk.len();
        let parts = if par.parts() <= 1 || n < 1 << 16 { 1 } else { par.parts() };
        let b = split_even(n, parts);
        let p = SyncPtr::new(&mut blk[..]);
        par.run(parts, |q| {
            for v in unsafe { p.slice(b[q], b[q + 1] - b[q]) }.iter_mut() {
                *v *= f;
            }
        });
    }
}
"""

import re as _re


def _postprocess(text: str) -> str:
    """Pooled buffers, parallel per-atom linears and scaling (see S6 in
    docs/phase4-optimizations.md)."""
    n_vec = len(_re.findall(r"vec!\[0\.0_f64x?; [^\[\]]*\]", text))
    text = _re.sub(r"vec!\[0\.0_f64x; ([^\[\]]*)\]", r"buf::<f64x>(\1)", text)
    text = _re.sub(r"vec!\[0\.0_f64; ([^\[\]]*)\]", r"buf::<F>(\1)", text)
    text = text.replace("Vec<Vec<f64>>", "Vec<Buf<F>>").replace("&[Vec<f64>]", "&[Buf<F>]").replace("&mut [Vec<f64>]", "&mut [Buf<F>]")
    text = text.replace("} else { Vec::new() };", "} else { buf::<F>(0) };")
    text = text.replace(".zip(y) { *p += q; }", ".zip(y.iter()) { *p += q; }").replace("dst.iter_mut().zip(src) {", "dst.iter_mut().zip(src.iter()) {")
    pat = _re.compile(
        r"for i in 0\.\.n \{ gemm::<I>\((\d+), k, k, &([\w]+\[\d+\])\[i \* \d+ \* k\.\.\], k, &(w|wt)\[(\d+) \+ species\[i\] \* k \* k\.\.\], k, &mut ([\w]+\[\d+\])\[i \* \d+ \* k\.\.\], k\); \}"
    )
    n_node = len(pat.findall(text))
    text = pat.sub(r"pnode_gemm(&par, n, \1, &\2, &\3[\4..], species, &mut \5);", text)
    spat = _re.compile(r"for blk in (\w+)\.iter_mut\(\) \{ for v in blk\.iter_mut\(\) \{ \*v \*= ([0-9.e\-+]+)_f64; \} \}")
    n_scale = len(spat.findall(text))
    text = spat.sub(r"pscale(&par, &mut \1, \2_f64);", text)
    # Element type: inside the per-ISA macro body every f64 becomes F except
    # the quantities marked f64x (timers, energies, geometry, forces).
    a0 = text.index("macro_rules! kernel_body {")
    a1 = text.index("\n#[cfg(target_arch", a0)
    body = text[a0:a1]
    body = _re.sub(r"(\d)_f64(?!x)\b", r"\1", body)
    body = _re.sub(r"\bf64\b(?!x)", "F", body)
    text = text[:a0] + body + text[a1:]
    text = text.replace("f64x", "f64")
    return text.replace("// stats:", f"// postprocess: {n_vec} pooled buffers, {n_node} parallel per-atom linears, {n_scale} parallel scalings\n// stats:", 1)

# Row-parallel GEMM; defined inside the per-ISA macro body so that the
# closures run by the thread pool inherit the target features.
PGEMM = """$(#[$m])*
#[allow(clippy::too_many_arguments)]
unsafe fn pgemm(par: &Par, m: usize, n: usize, kk: usize, a: &[f64], lda: usize, b: &[f64], ldb: usize, c: &mut [f64], ldc: usize) {
    let parts = if par.parts() <= 1 || m * n * kk < 1 << 20 { 1 } else { par.parts().min(m) };
    if parts == 1 {
        gemm::<I>(m, n, kk, a, lda, b, ldb, c, ldc);
        return;
    }
    let bounds = split_even(m, parts);
    let cp = SyncPtr::new(c);
    par.run(parts, |p| {
        let (r0, r1) = (bounds[p], bounds[p + 1]);
        if r1 > r0 {
            let cs = unsafe { cp.slice(r0 * ldc, (r1 - r0 - 1) * ldc + n) };
            gemm::<I>(r1 - r0, n, kk, &a[r0 * lda..], lda, b, ldb, cs, ldc);
        }
    });
}
"""


def _blocks(irreps):
    return [(i.l, 2 * i.l + 1) for i in irreps]


def _model_k(spec: S.ModelSpec) -> int:
    ks = {spec.embedding.shape[1]}
    for layer in spec.layers:
        for irreps in (layer.irreps_in, layer.target_irreps, layer.hidden_irreps_out, layer.tp.irreps_out):
            ks |= {i.mul for i in irreps}
    if len(ks) != 1:
        raise ValueError(f"kernel generator needs one channel count, got {sorted(ks)}")
    (k,) = ks
    if k % CHUNK:
        raise ValueError(f"channel count {k} is not a multiple of {CHUNK}")
    return k


class Terms:
    """Symmetrised sparse form of one layer's symmetric contraction."""

    def __init__(self, layer: S.Layer, rel_tol=1e-13):
        self.n_ell = sum(2 * i.l + 1 for i in layer.target_irreps)
        self.monos: list[tuple[int, ...]] = [(j,) for j in range(self.n_ell)]
        self.index: dict[tuple[int, ...], int] = {m: i for i, m in enumerate(self.monos)}
        # outputs[L_idx][M] = list of (nu, k, [(mono_idx, coef)])
        self.outputs = []
        self.dropped = 0.0
        for c in layer.contractions:
            d = 2 * c.l + 1
            per_m = [[] for _ in range(d)]
            for nu, U in enumerate(c.u, start=1):
                scale = float(np.max(np.abs(U))) if U.size else 0.0
                n_params = U.shape[-1]
                sym = defaultdict(float)
                nz = np.nonzero(U)
                for idx in zip(*nz):
                    M, ii, kk = idx[0], tuple(sorted(idx[1 : 1 + nu])), idx[-1]
                    sym[(M, ii, kk)] += float(U[idx])
                for M in range(d):
                    for kk in range(n_params):
                        terms = []
                        for (MM, ii, k2), v in sorted(sym.items()):
                            if MM != M or k2 != kk:
                                continue
                            if abs(v) <= rel_tol * scale:
                                self.dropped = max(self.dropped, abs(v) / max(scale, 1e-300))
                                continue
                            terms.append((self._mono(ii), v))
                        if terms:
                            per_m[M].append((nu, kk, terms))
            self.outputs.append(per_m)

    def _mono(self, ii: tuple[int, ...]) -> int:
        if ii in self.index:
            return self.index[ii]
        if len(ii) > 1:
            self._mono(ii[:-1])  # prefix computed first
        self.index[ii] = len(self.monos)
        self.monos.append(ii)
        return self.index[ii]

    @property
    def n_terms(self) -> int:
        return sum(len(t) for per_m in self.outputs for m in per_m for _, _, t in m)


class KernelGen:
    def __init__(self, spec: S.ModelSpec, offsets: dict, const_dims: bool = True, unroll: bool = True, fuse_last: bool = True, elem_fact: bool = True):
        self.spec = spec
        self.fuse_last = fuse_last
        self.elem_fact = elem_fact
        self.off = offsets  # weight offsets computed by rustgen (same blob)
        self.const_dims = const_dims
        self.unroll = unroll
        self.K = _model_k(spec)
        self.lines: list[str] = []
        self.terms = [Terms(layer) for layer in spec.layers]
        self.tr: dict = {}
        self.wt_len = 0

    # -- small helpers -------------------------------------------------
    def kdecl(self) -> str:
        if self.const_dims:
            return "let k: usize = K_;"
        return "let k: usize = std::hint::black_box(K_);"

    # -- spherical harmonics --------------------------------------------
    def gen_sh(self) -> str:
        spec = self.spec
        monos = set()
        comps = []  # (comp, [(coef, (a,b,c))])
        off = 0
        for l, (mono, coef) in enumerate(zip(spec.sh_monomials, spec.sh_coeffs)):  # noqa: E741
            for m in range(2 * l + 1):
                terms = [(coef[m, j], tuple(int(x) for x in mono[j])) for j in range(mono.shape[0]) if coef[m, j] != 0.0]
                comps.append((off + m, terms))
                for _, p in terms:
                    monos.add(p)
            off += 2 * l + 1
        nsh = off

        def mono_name(p):
            return "one" if p == (0, 0, 0) else f"m{p[0]}{p[1]}{p[2]}"

        def mono_defs(needed):
            out = ["let one = 1.0_f64;"]
            done = {(0, 0, 0)}
            for deg in range(1, 1 + max((sum(p) for p in needed), default=0)):
                for p in sorted(x for x in needed if sum(x) == deg):
                    pass
            # build all monomials up to the needed degree by chains x, y, z
            allp = set()
            for p in needed:
                a, b, c = p
                for i in range(a + 1):
                    allp.add((i, 0, 0))
                for j in range(b + 1):
                    allp.add((a, j, 0))
                for kk in range(c + 1):
                    allp.add((a, b, kk))
            for p in sorted(allp, key=lambda q: (sum(q), q)):
                if p in done:
                    continue
                a, b, c = p
                if c > 0:
                    prev, v = (a, b, c - 1), "z"
                elif b > 0:
                    prev, v = (a, b - 1, c), "y"
                else:
                    prev, v = (a - 1, b, c), "x"
                out.append(f"let {mono_name(p)} = {mono_name(prev)} * {v};")
                done.add(p)
            return out

        fwd = [
            "#[inline(always)]",
            "fn sh<T: Real>(u: [f64; 3], out: &mut [T]) {",
            "    let (x, y, z) = (u[0], u[1], u[2]);",
            "    let _ = (x, y, z);",
        ]
        fwd += ["    " + s for s in mono_defs(monos)]
        for comp, terms in comps:
            expr = " + ".join(f"{f64(c)} * {mono_name(p)}" for c, p in terms) or "0.0"
            fwd.append(f"    out[{comp}] = T::from_f64({expr});")
        fwd.append("}")

        # gradient wrt u: d/dx x^a y^b z^c = a x^(a-1) y^b z^c
        grad_terms = {0: defaultdict(list), 1: defaultdict(list), 2: defaultdict(list)}
        gmonos = set()
        for comp, terms in comps:
            for c, p in terms:
                for ax in range(3):
                    if p[ax] == 0:
                        continue
                    q = list(p)
                    q[ax] -= 1
                    q = tuple(q)
                    grad_terms[ax][comp].append((c * p[ax], q))
                    gmonos.add(q)
        bwd = [
            "#[inline(always)]",
            "fn sh_grad<T: Real>(u: [f64; 3], g: &[T]) -> [f64; 3] {",
            "    let (x, y, z) = (u[0], u[1], u[2]);",
            "    let _ = (x, y, z);",
        ]
        bwd += ["    " + s for s in mono_defs(gmonos)]
        for ax in range(3):
            parts = []
            for comp, lst in sorted(grad_terms[ax].items()):
                inner = " + ".join(f"{f64(c)} * {mono_name(q)}" for c, q in lst)
                parts.append(f"g[{comp}].to_f64() * ({inner})")
            bwd.append(f"    let g{ax} = {' + '.join(parts) or '0.0'};")
        bwd.append("    [g0, g1, g2]")
        bwd.append("}")
        return "\n".join(fwd + [""] + bwd), nsh

    # -- tensor product ---------------------------------------------------
    # -- transposed copies of matrices used by the backward pass ----------
    def T(self, src_off: int, rows: int, cols: int, count: int = 1) -> int:
        """Offset in `wt` of the transpose of `count` [rows x cols] matrices."""
        key = (src_off, rows, cols, count)
        if key not in self.tr:
            self.tr[key] = self.wt_len
            self.wt_len += rows * cols * count
        return self.tr[key]

    # -- tensor product ---------------------------------------------------
    def gen_tp(self, t: int) -> str:
        layer = self.spec.layers[t]
        tp = layer.tp
        n_in = len(tp.irreps_in1)
        n_out = len(tp.irreps_out)
        sig_x = ", ".join(f"x{b}: &[f64]" for b in range(n_in))
        sig_gx = ", ".join(f"gx{b}: &mut [f64]" for b in range(n_in))
        sig_o = ", ".join(f"o{p}: &mut [f64]" for p in range(n_out))
        sig_g = ", ".join(f"g{p}: &[f64]" for p in range(n_out))
        fwd = [
            "$(#[$m])*",
            "#[allow(clippy::too_many_arguments, unused_variables)]",
            f"unsafe fn l{t}_tp_fwd(tw: &[f64], y: &[f64], {sig_x}, {sig_o}) {{",
            f"    {self.kdecl()}",
            "    let wd = I::W;",
        ]
        bwd = [
            "$(#[$m])*",
            "#[allow(clippy::too_many_arguments, unused_variables, unused_mut)]",
            f"unsafe fn l{t}_tp_bwd(tw: &[f64], gtw: &mut [f64], y: &[f64], gy: &mut [f64], {sig_x}, {sig_gx}, {sig_g}) {{",
            f"    {self.kdecl()}",
            "    let wd = I::W;",
        ]
        off2 = S.irreps_offsets(tp.irreps_in2)
        for pi, p in enumerate(tp.paths):
            i1, i2, io = tp.irreps_in1[p.i_in1], tp.irreps_in2[p.i_in2], tp.irreps_out[p.i_out]
            d1, d2, d3 = 2 * i1.l + 1, 2 * i2.l + 1, 2 * io.l + 1
            cg = p.cg
            scale = float(np.max(np.abs(cg)))
            nzs = [(a, b, c, float(cg[a, b, c])) for a in range(d1) for b in range(d2) for c in range(d3) if abs(cg[a, b, c]) > 1e-14 * scale]
            g_expr = defaultdict(list)
            for a, b, c, v in nzs:
                g_expr[(a, c)].append(f"{f64(v)} * y[{off2[p.i_in2] + b}]")
            pairs = sorted(g_expr)
            gdefs = [f"        let g_{a}_{c} = I::splat({' + '.join(g_expr[(a, c)])});" for (a, c) in pairs]
            woff = p.weight_offset
            head = [
                f"        let w = &tw[{woff}..{woff} + k];",
                f"        let x = &x{p.i_in1}[..{d1} * k];",
            ]
            fwd.append(f"    // path {pi}: {i1} x {i2} -> {io}, {len(nzs)} non-zero CG")
            fwd.append("    {")
            fwd += gdefs + head
            fwd.append(f"        let o = &mut o{p.i_out}[..{d3} * k];")
            fwd.append("        let (wp, xp, op) = (w.as_ptr(), x.as_ptr(), o.as_mut_ptr());")
            fwd.append("        let mut u = 0;")
            fwd.append("        while u < k {")
            fwd.append("            let wv = I::load(wp.add(u));")
            for a in range(d1):
                fwd.append(f"            let xa{a} = I::load(xp.add({a} * k + u));")
            for c in range(d3):
                terms = [a for a in range(d1) if (a, c) in g_expr]
                if not terms:
                    continue
                expr = f"I::mul(g_{terms[0]}_{c}, xa{terms[0]})"
                for a in terms[1:]:
                    expr = f"I::fma(g_{a}_{c}, xa{a}, {expr})"
                fwd.append(f"            {{ let q = op.add({c} * k + u); I::store(q, I::fma(wv, {expr}, I::load(q))); }}")
            fwd.append("            u += wd;")
            fwd.append("        }")
            fwd.append("    }")
            # backward
            bwd.append(f"    // path {pi}: {i1} x {i2} -> {io}")
            bwd.append("    {")
            bwd += gdefs + head
            bwd.append(f"        let gw = &mut gtw[{woff}..{woff} + k];")
            bwd.append(f"        let gx = &mut gx{p.i_in1}[..{d1} * k];")
            bwd.append(f"        let g = &g{p.i_out}[..{d3} * k];")
            bwd.append("        let (wp, xp, gwp, gxp, gp) = (w.as_ptr(), x.as_ptr(), gw.as_mut_ptr(), gx.as_mut_ptr(), g.as_ptr());")
            for a, c in pairs:
                bwd.append(f"        let mut q_{a}_{c} = I::zero();")
            bwd.append("        let mut u = 0;")
            bwd.append("        while u < k {")
            bwd.append("            let wv = I::load(wp.add(u));")
            for a in range(d1):
                bwd.append(f"            let xa{a} = I::load(xp.add({a} * k + u));")
            for c in range(d3):
                bwd.append(f"            let gc{c} = I::load(gp.add({c} * k + u));")
            # gw += sum_c g_c * (sum_a G_ac x_a)
            gw_expr = "I::load(gwp.add(u))"
            for c in range(d3):
                terms = [a for a in range(d1) if (a, c) in g_expr]
                if not terms:
                    continue
                t_expr = f"I::mul(g_{terms[0]}_{c}, xa{terms[0]})"
                for a in terms[1:]:
                    t_expr = f"I::fma(g_{a}_{c}, xa{a}, {t_expr})"
                gw_expr = f"I::fma(gc{c}, {t_expr}, {gw_expr})"
            bwd.append(f"            I::store(gwp.add(u), {gw_expr});")
            for a in range(d1):
                terms = [c for c in range(d3) if (a, c) in g_expr]
                if not terms:
                    continue
                s_expr = f"I::mul(g_{a}_{terms[0]}, gc{terms[0]})"
                for c in terms[1:]:
                    s_expr = f"I::fma(g_{a}_{c}, gc{c}, {s_expr})"
                bwd.append(f"            {{ let q = gxp.add({a} * k + u); I::store(q, I::fma(wv, {s_expr}, I::load(q))); }}")
            for a in sorted({a for a, _ in pairs}):
                bwd.append(f"            let wx{a} = I::mul(wv, xa{a});")
            for a, c in pairs:
                bwd.append(f"            q_{a}_{c} = I::fma(wx{a}, gc{c}, q_{a}_{c});")
            bwd.append("            u += wd;")
            bwd.append("        }")
            for a, c in pairs:
                bwd.append(f"        let q_{a}_{c} = I::hsum(q_{a}_{c});")
            gy_terms = defaultdict(list)
            for a, b, c, v in nzs:
                gy_terms[off2[p.i_in2] + b].append(f"{f64(v)} * q_{a}_{c}")
            for j, e in sorted(gy_terms.items()):
                bwd.append(f"        gy[{j}] += {' + '.join(e)};")
            bwd.append("    }")
        fwd.append("}")
        bwd.append("}")
        return "\n".join(fwd + [""] + bwd)

    # -- symmetric contraction -------------------------------------------
    def gen_contraction(self, t: int) -> tuple[str, str]:
        """Returns (module-level statics, macro-body functions)."""
        layer = self.spec.layers[t]
        T = self.terms[t]
        tgt = layer.target_irreps
        ell_map = []
        for b, ir in enumerate(tgt):
            for m in range(2 * ir.l + 1):
                ell_map.append((b, m))
        nmono = len(T.monos)
        nb_out = len(layer.contractions)
        woffs = self.off["contraction_w"][t]
        np_of = [[u.shape[-1] for u in c.u] for c in layer.contractions]
        sig_a = ", ".join(f"a{b}: &[f64]" for b in range(len(tgt)))
        sig_ga = ", ".join(f"ga{b}: &mut [f64]" for b in range(len(tgt)))
        sig_b = ", ".join(f"b{L}: &mut [f64]" for L in range(nb_out))
        sig_gb = ", ".join(f"gb{L}: &[f64]" for L in range(nb_out))
        C = CHUNK
        maxw = max(woffs[L][nu - 1] + self.spec.n_elem * np_of[L][nu - 1] * self.K for L in range(nb_out) for nu in range(1, len(np_of[L]) + 1))

        def mono_code(prefix):
            out = []
            for j, (b, m) in enumerate(ell_map):
                out.append(f"{prefix}mono[{j}] = I::cload(a{b}[{m} * k + c0..][..{C}].as_ptr());")
            for idx in range(T.n_ell, nmono):
                ii = T.monos[idx]
                pre = T.index[ii[:-1]]
                out.append(f"{prefix}mono[{idx}] = I::cmul(mono[{pre}], mono[{ii[-1]}]);")
            return out

        head = [
            f"    {self.kdecl()}",
            f"    assert!(w.len() >= {maxw});",
            "    let wq = w.as_ptr();",
        ]
        fwd = [
            "$(#[$m])*",
            "#[allow(clippy::too_many_arguments, unused_variables)]",
            f"unsafe fn l{t}_contract_fwd(w: &[f64], e: usize, {sig_a}, {sig_b}) {{",
            *head,
            f"    let mut mono = [I::czero(); {nmono}];",
            f"    for c0 in (0..k).step_by({C}) {{",
        ]
        fwd += mono_code("        ")
        bwd = [
            "$(#[$m])*",
            "#[allow(clippy::too_many_arguments, unused_variables)]",
            f"unsafe fn l{t}_contract_bwd(w: &[f64], e: usize, {sig_a}, {sig_ga}, {sig_gb}) {{",
            *head,
            f"    let mut mono = [I::czero(); {nmono}];",
            f"    let mut gm = [I::czero(); {nmono}];",
            f"    for c0 in (0..k).step_by({C}) {{",
        ]
        bwd += mono_code("        ")
        bwd.append("        for g in gm.iter_mut() { *g = I::czero(); }")
        statics = []
        for L, per_m in enumerate(T.outputs):
            for M, groups in enumerate(per_m):
                fwd.append(f"        // output L{L} M{M}")
                fwd.append("        let mut acc = I::czero();")
                bwd.append(f"        let gbv = I::cload(gb{L}[{M} * k + c0..][..{C}].as_ptr());")
                for nu, kk, terms in groups:
                    npar = np_of[L][nu - 1]
                    wexpr = f"I::cload(wq.add({woffs[L][nu - 1]} + (e * {npar} + {kk}) * k + c0))"
                    if self.unroll:
                        fwd.append("        {")
                        fwd.append("            let mut p = I::czero();")
                        for mi, v in terms:
                            fwd.append(f"            p = I::caxpy(p, {f64(v)}, mono[{mi}]);")
                        fwd.append(f"            acc = I::cfma(acc, p, {wexpr});")
                        fwd.append("        }")
                        bwd.append("        {")
                        bwd.append(f"            let gp = I::cmul(gbv, {wexpr});")
                        for mi, v in terms:
                            bwd.append(f"            gm[{mi}] = I::caxpy(gm[{mi}], {f64(v)}, gp);")
                        bwd.append("        }")
                    else:
                        name = f"L{t}_T{len(statics)}"
                        statics.append(f"static {name}: [(u16, f64); {len(terms)}] = [" + ", ".join(f"({mi}, {f64(v)})" for mi, v in terms) + "];")
                        fwd.append("        {")
                        fwd.append("            let mut p = I::czero();")
                        fwd.append(f"            for &(mi, v) in {name}.iter() {{ p = I::caxpy(p, F::from_f64(v), mono[mi as usize]); }}")
                        fwd.append(f"            acc = I::cfma(acc, p, {wexpr});")
                        fwd.append("        }")
                        bwd.append("        {")
                        bwd.append(f"            let gp = I::cmul(gbv, {wexpr});")
                        bwd.append(f"            for &(mi, v) in {name}.iter() {{ let g = &mut gm[mi as usize]; *g = I::caxpy(*g, F::from_f64(v), gp); }}")
                        bwd.append("        }")
                fwd.append(f"        I::cstore(b{L}[{M} * k + c0..][..{C}].as_mut_ptr(), acc);")
        for idx in range(nmono - 1, T.n_ell - 1, -1):
            ii = T.monos[idx]
            pre = T.index[ii[:-1]]
            last = ii[-1]
            bwd.append(f"        {{ let g = gm[{idx}]; gm[{pre}] = I::cfma(gm[{pre}], g, mono[{last}]); gm[{last}] = I::cfma(gm[{last}], g, mono[{pre}]); }}")
        for j, (b, m) in enumerate(ell_map):
            bwd.append(f"        {{ let q = ga{b}[{m} * k + c0..][..{C}].as_mut_ptr(); I::cstore(q, I::cadd(I::cload(q), gm[{j}])); }}")
        fwd.append("    }")
        fwd.append("}")
        bwd.append("    }")
        bwd.append("}")
        return "\n".join(statics), "\n".join(fwd + [""] + bwd)

    # -- radial MLP -------------------------------------------------------
    def gen_mlp(self, t: int) -> tuple[str, str]:
        layer = self.spec.layers[t]
        r = layer.radial
        offs = self.off["radial"][t]
        dims = [r.weights[0].shape[0]] + [w.shape[1] for w in r.weights]
        hid = dims[1:-1]
        outer = f"const L{t}_HID: usize = {2 * sum(hid)};  // per edge: [pre, act] of every hidden layer"
        L = ["$(#[$m])*", "#[allow(clippy::needless_range_loop)]"]
        L.append(f"unsafe fn l{t}_mlp_fwd(w: &[f64], f: &[f64], m: usize, out: &mut [f64], act: &mut [f64]) {{")
        L.append(f"    // dims {dims}")
        pos = 0
        for li in range(len(hid)):
            din, dout = dims[li], dims[li + 1]
            L.append(f"    let base = m * {2 * pos};")
            L.append(f"    for v in act[base..base + m * {dout}].iter_mut() {{ *v = 0.0; }}")
            if li == 0:
                L.append(f"    gemm::<I>(m, {dout}, {din}, f, {din}, &w[{offs[li]}..], {dout}, &mut act[base..base + m * {dout}], {dout});")
            else:
                pb = 2 * (pos - dims[li])
                L.append(f"    {{ let (src, dst) = act.split_at_mut(base); let src = &src[m * {pb} + m * {din}..m * {pb} + 2 * m * {din}];")
                L.append(f"      gemm::<I>(m, {dout}, {din}, src, {din}, &w[{offs[li]}..], {dout}, &mut dst[..m * {dout}], {dout}); }}")
            L.append(f"    {{ let (pre, post) = act[base..base + m * {2 * dout}].split_at_mut(m * {dout});")
            L.append(f"      crate::simd::silu_scaled::<I>(pre, post, {f64(r.act_scale)}); }}")
            pos += dout
        din, dout = dims[-2], dims[-1]
        pb = 2 * (pos - din)
        L.append("    for v in out.iter_mut() { *v = 0.0; }")
        L.append(f"    gemm::<I>(m, {dout}, {din}, &act[m * {pb} + m * {din}..m * {pb} + 2 * m * {din}], {din}, &w[{offs[-1]}..], {dout}, out, {dout});")
        L.append("}")
        L += ["$(#[$m])*", "#[allow(clippy::needless_range_loop)]"]
        L.append(f"unsafe fn l{t}_mlp_bwd(w: &[f64], wt: &[f64], act: &[f64], gout: &[f64], m: usize, gf: &mut [f64]) {{")
        maxh = max(hid)
        L.append(f"    let mut ga = vec![0.0_f64; m * {maxh}];")
        L.append(f"    let mut gz = vec![0.0_f64; m * {maxh}];")
        din, dout = dims[-2], dims[-1]
        L.append(f"    gemm::<I>(m, {din}, {dout}, gout, {dout}, &wt[{self.T(offs[-1], din, dout)}..], {din}, &mut ga[..m * {din}], {din});")
        starts, p0 = [], 0
        for h in hid:
            starts.append(p0)
            p0 += h
        for li in range(len(hid) - 1, -1, -1):
            h = hid[li]
            base = 2 * starts[li]
            L.append(f"    crate::simd::silu_grad_scaled::<I>(&act[m * {base}..m * {base} + m * {h}], &ga[..m * {h}], &mut gz[..m * {h}], {f64(r.act_scale)});")
            din_l = dims[li]
            tr = self.T(offs[li], din_l, h)
            if li > 0:
                L.append(f"    for v in ga[..m * {din_l}].iter_mut() {{ *v = 0.0; }}")
                L.append(f"    gemm::<I>(m, {din_l}, {h}, &gz[..m * {h}], {h}, &wt[{tr}..], {din_l}, &mut ga[..m * {din_l}], {din_l});")
            else:
                L.append(f"    gemm::<I>(m, {din_l}, {h}, &gz[..m * {h}], {h}, &wt[{tr}..], {din_l}, gf, {din_l});")
        L.append("}")
        # hidden layers only (the element-factorised layer applies the last
        # linear layer per node instead of per edge)
        L += ["$(#[$m])*", "#[allow(clippy::needless_range_loop, dead_code)]"]
        L.append(f"unsafe fn l{t}_mlp_hidden_fwd(w: &[f64], f: &[f64], m: usize, act: &mut [f64]) {{")
        pos = 0
        for li in range(len(hid)):
            din, dout = dims[li], dims[li + 1]
            L.append(f"    let base = m * {2 * pos};")
            L.append(f"    for v in act[base..base + m * {dout}].iter_mut() {{ *v = 0.0; }}")
            if li == 0:
                L.append(f"    gemm::<I>(m, {dout}, {din}, f, {din}, &w[{offs[li]}..], {dout}, &mut act[base..base + m * {dout}], {dout});")
            else:
                pb = 2 * (pos - dims[li])
                L.append(f"    {{ let (src, dst) = act.split_at_mut(base); let src = &src[m * {pb} + m * {din}..m * {pb} + 2 * m * {din}];")
                L.append(f"      gemm::<I>(m, {dout}, {din}, src, {din}, &w[{offs[li]}..], {dout}, &mut dst[..m * {dout}], {dout}); }}")
            L.append(f"    {{ let (pre, post) = act[base..base + m * {2 * dout}].split_at_mut(m * {dout});")
            L.append(f"      crate::simd::silu_scaled::<I>(pre, post, {f64(r.act_scale)}); }}")
            pos += dout
        L.append("}")
        L += ["$(#[$m])*", "#[allow(clippy::needless_range_loop, dead_code)]"]
        L.append(f"unsafe fn l{t}_mlp_hidden_bwd(w: &[f64], wt: &[f64], act: &[f64], gh: &[f64], m: usize, gf: &mut [f64]) {{")
        L.append(f"    let mut ga = vec![0.0_f64; m * {maxh}];")
        L.append(f"    let mut gz = vec![0.0_f64; m * {maxh}];")
        L.append(f"    ga[..m * {hid[-1]}].copy_from_slice(&gh[..m * {hid[-1]}]);")
        for li in range(len(hid) - 1, -1, -1):
            h = hid[li]
            base = 2 * starts[li]
            L.append(f"    crate::simd::silu_grad_scaled::<I>(&act[m * {base}..m * {base} + m * {h}], &ga[..m * {h}], &mut gz[..m * {h}], {f64(r.act_scale)});")
            din_l = dims[li]
            tr = self.T(offs[li], din_l, h)
            if li > 0:
                L.append(f"    for v in ga[..m * {din_l}].iter_mut() {{ *v = 0.0; }}")
                L.append(f"    gemm::<I>(m, {din_l}, {h}, &gz[..m * {h}], {h}, &wt[{tr}..], {din_l}, &mut ga[..m * {din_l}], {din_l});")
            else:
                L.append(f"    gemm::<I>(m, {din_l}, {h}, &gz[..m * {h}], {h}, &wt[{tr}..], {din_l}, gf, {din_l});")
        L.append("}")
        hlast = hid[-1]
        outer += f"\nconst L{t}_HPOS: usize = {2 * (sum(hid) - hlast) + hlast};  // last hidden activation: act[m * HPOS..]"
        outer += f"\nconst L{t}_HW: usize = {hlast};"
        return outer, "\n".join(L)

    # -- readout ----------------------------------------------------------
    def gen_readout(self, t: int) -> str:
        ro = self.spec.readouts[t]
        layer = self.spec.layers[t]
        hb = _blocks(layer.hidden_irreps_out)
        offs1 = self.off["readout1"][t]
        L = []
        if ro.linear2 is None:
            ((pa, _),) = ro.linear1.paths
            assert hb[pa][0] == 0
            wo = offs1[0]
            L += ["$(#[$m])*", f"unsafe fn readout_{t}_fwd(w: &[f64], h: &[Vec<f64>], n: usize, out: &mut [f64]) {{"]
            L.append(f"    {self.kdecl()}")
            L.append(f"    let wr = &w[{wo}..{wo} + k];")
            L.append(f"    for i in 0..n {{ out[i] += h[{pa}][i * k..(i + 1) * k].iter().zip(wr).map(|(a, b)| a * b).sum::<f64>(); }}")
            L.append("}")
            L += ["$(#[$m])*", f"unsafe fn readout_{t}_bwd(w: &[f64], _wt: &[f64], _h: &[Vec<f64>], n: usize, s: f64, gh: &mut [Vec<f64>]) {{"]
            L.append(f"    {self.kdecl()}")
            L.append(f"    let wr = &w[{wo}..{wo} + k];")
            L.append(f"    for i in 0..n {{ for (g, q) in gh[{pa}][i * k..(i + 1) * k].iter_mut().zip(wr) {{ *g += s * q; }} }}")
            L.append("}")
        else:
            ((pa, _),) = ro.linear1.paths
            hid = ro.linear1.irreps_out[0].mul
            wo1 = offs1[0]
            wo2 = self.off["readout2"][t][0]
            L += ["$(#[$m])*", f"unsafe fn readout_{t}_fwd(w: &[f64], h: &[Vec<f64>], n: usize, out: &mut [f64]) {{"]
            L.append(f"    {self.kdecl()}")
            L.append(f"    let mut z = vec![0.0_f64; n * {hid}];")
            L.append(f"    gemm::<I>(n, {hid}, k, &h[{pa}], k, &w[{wo1}..], {hid}, &mut z, {hid});")
            L.append(f"    for i in 0..n {{ let mut s = 0.0; for q in 0..{hid} {{ s += {f64(ro.act_scale)} * silu(z[i * {hid} + q]) * w[{wo2} + q]; }} out[i] += s; }}")
            L.append("}")
            L += ["$(#[$m])*", f"unsafe fn readout_{t}_bwd(w: &[f64], wt: &[f64], h: &[Vec<f64>], n: usize, s: f64, gh: &mut [Vec<f64>]) {{"]
            L.append(f"    {self.kdecl()}")
            L.append(f"    let mut z = vec![0.0_f64; n * {hid}];")
            L.append(f"    gemm::<I>(n, {hid}, k, &h[{pa}], k, &w[{wo1}..], {hid}, &mut z, {hid});")
            L.append(f"    for q in 0..n * {hid} {{ let (_, g) = silu_and_grad(z[q]); z[q] = s * w[{wo2} + q % {hid}] * {f64(ro.act_scale)} * g; }}")
            L.append(f"    gemm::<I>(n, k, {hid}, &z, {hid}, &wt[{self.T(wo1, self.K, hid)}..], k, &mut gh[{pa}], k);")
            L.append("}")
        return "\n".join(L)

    def gen_fused_last(self, t: int) -> list[str]:
        """Last interaction layer, forward and backward fused per receiver block.

        Everything after the message sum of the last layer (linear, contraction,
        product, readout) is local to the receiving atom, so as soon as all
        edges into a block of receivers have been processed, their energies
        *and* the gradients w.r.t. their messages are known. The edge backward
        then runs right away on the TP weights still in cache: the radial MLP
        of the last layer is evaluated once instead of twice. Receivers are
        processed in blocks (`rb`, chosen so the block's TP weights take about
        4 MB) so that the node-local linears are GEMMs over `rb (2l+1)` rows
        instead of matrix-vector products that re-read every weight per atom.
        """
        spec, off = self.spec, self.off
        layer = spec.layers[t]
        ib = _blocks(layer.irreps_in)
        hb = _blocks(layer.hidden_irreps_out)
        tb = _blocks(layer.target_irreps)
        mb = _blocks(layer.tp.irreps_out)
        ub = _blocks(layer.linear_up.irreps_out)
        cb = [2 * c.l + 1 for c in layer.contractions]
        numel = layer.tp.weight_numel
        escale = spec.scale if spec.model_class == "ScaleShiftMACE" else 1.0
        inv_avg = f64(1.0 / layer.avg_num_neighbors)
        L = []
        a = L.append

        def blk(name, ds):
            a(f"        let mut {name}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; rb * {d} * k]' for d in ds)}];")

        def zero(name):
            a(f"            for b in {name}.iter_mut() {{ for v in b.iter_mut() {{ *v = 0.0; }} }}")

        a(f"        // ---- layer {t}: fused forward + backward, one block of receivers at a time")
        a(f"        let avg_deg = (ne as f64x / n.max(1) as f64x).max(1.0);")
        a(f"        let rb = ((fused_block_bytes() / (avg_deg * {numel} as f64x * 8.0)) as usize).clamp(1, 64);")
        a(f"        let mut ghup: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in ub)}];")
        a(f"        let mut gh_out: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in hb)}];")
        a("        let parts = split_by_offsets(offsets, n, par.parts());")
        a("        let nparts = parts.len() - 1;")
        a(f"        let mut ghup_parts: Vec<Vec<Vec<f64>>> = (1..nparts).map(|_| vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in ub)}]).collect();")
        a("        let mut ghup_pp: Vec<Vec<SyncPtr<F>>> = vec![ptrs(&mut ghup)];")
        a("        for g in ghup_parts.iter_mut() { ghup_pp.push(ptrs(g)); }")
        a("        let gh_out_p = ptrs(&mut gh_out);")
        a("        let (ni_p, gys_p, gfs_p, gcut_p) = (SyncPtr::new(&mut node_inter), SyncPtr::new(&mut gys), SyncPtr::new(&mut gfs), SyncPtr::new(&mut gcut));")
        a("        let mut tparts = vec![0.0_f64x; nparts * 4];")
        a("        let tparts_p = SyncPtr::new(&mut tparts);")
        a("        par.run(nparts, |pi| {")
        a("        let mut ghup_me: Vec<&mut [f64]> = ghup_pp[pi].iter().map(|p| unsafe { p.all() }).collect();")
        a("        let (plo, phi) = (parts[pi], parts[pi + 1]);")
        a("        let mut max_be = 0;")
        a("        { let mut i0 = plo; while i0 < phi { let i1 = (i0 + rb).min(phi); max_be = max_be.max(offsets[i1] - offsets[i0]); i0 = i1; } }")
        blk("mi", [d for _, d in mb])
        blk("ti", [d for _, d in tb])
        blk("bi", cb)
        blk("hi", [d for _, d in hb])
        blk("ghi", [d for _, d in hb])
        blk("gbi", cb)
        blk("gti", [d for _, d in tb])
        blk("gmi", [d for _, d in mb])
        a("        let mut eb = vec![0.0_f64; rb];")
        a(f"        let mut tw = vec![0.0_f64; max_be * {numel}];")
        a(f"        let mut gtw = vec![0.0_f64; max_be * {numel}];")
        a(f"        let mut act = vec![0.0_f64; max_be * L{t}_HID];")
        a("        let mut gf = vec![0.0_f64; max_be * NB];")
        a(f"        let mut twe = [0.0_f64; {numel}];")
        a("        let (mut t_mlp, mut t_tp, mut t_node, mut t_mlpb) = (0.0_f64x, 0.0_f64x, 0.0_f64x, 0.0_f64x);")
        a("        let mut i0 = plo;")
        a("        while i0 < phi {")
        a("            let i1 = (i0 + rb).min(phi);")
        a("            let nbk = i1 - i0;")
        a("            let (e_lo, e_hi) = (offsets[i0], offsets[i1]);")
        a("            let m = e_hi - e_lo;")
        a("            let c0 = now();")
        a(f"            if m > 0 {{ l{t}_mlp_fwd(w, &fs[e_lo * NB..e_hi * NB], m, &mut tw[..m * {numel}], &mut act[..m * L{t}_HID]); }}")
        a("            let c1 = now();")
        zero("mi")
        xs = ", ".join(f"&hup_{t}[{b}][s * {d} * k..(s + 1) * {d} * k]" for b, (_, d) in enumerate(ub))
        a("            for i in i0..i1 {")
        a("                let r = i - i0;")
        a("                for e in offsets[i]..offsets[i + 1] {")
        a("                    let s = sender[e] as usize;")
        a("                    let j = e - e_lo;")
        a(f"                    twe.copy_from_slice(&tw[j * {numel}..(j + 1) * {numel}]);")
        a("                    if !CUT_ON_FEATS { let c = tc[e]; for v in twe.iter_mut() { *v *= c; } }")
        a(f"                    let [{', '.join(f'm{p}' for p in range(len(mb)))}] = &mut mi[..] else {{ unreachable!() }};")
        os_ = ", ".join(f"&mut m{p}[r * {d} * k..(r + 1) * {d} * k]" for p, (_, d) in enumerate(mb))
        a(f"                    l{t}_tp_fwd(&twe, &ys[e * NSH..(e + 1) * NSH], {xs}, {os_});")
        a("                }")
        a("            }")
        a("            let c2 = now();")
        # node-local forward over the block
        zero("ti")
        for (pa, pb), wo in zip(layer.linear.paths, off["linear"][t]):
            d = mb[pa][1]
            a(f"            gemm::<I>(nbk * {d}, k, k, &mi[{pa}], k, &w[{wo}..], k, &mut ti[{pb}], k);")
        a(f"            for b in ti.iter_mut() {{ for v in b.iter_mut() {{ *v *= {inv_avg}; }} }}")
        if layer.kind == "plain":
            a(f"            {{ let mut sk: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; rb * {d} * k]' for _, d in tb)}];")
            for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                d = tb[pa][1]
                a(f"              for r in 0..nbk {{ gemm::<I>({d}, k, k, &ti[{pa}][r * {d} * k..], k, &w[{wo} + species[i0 + r] * k * k..], k, &mut sk[{pb}][r * {d} * k..], k); }}")
            a("              ti = sk; }")
        zero("bi")
        a("            for r in 0..nbk {")
        a(f"                let [{', '.join(f'b{x}' for x in range(len(cb)))}] = &mut bi[..] else {{ unreachable!() }};")
        ins = ", ".join(f"&ti[{b}][r * {d} * k..(r + 1) * {d} * k]" for b, (_, d) in enumerate(tb))
        outs = ", ".join(f"&mut b{x}[r * {d} * k..(r + 1) * {d} * k]" for x, d in enumerate(cb))
        a(f"                l{t}_contract_fwd(w, species[i0 + r], {ins}, {outs});")
        a("            }")
        zero("hi")
        for (pa, pb), wo in zip(layer.product_linear.paths, off["product_linear"][t]):
            d = cb[pa]
            a(f"            gemm::<I>(nbk * {d}, k, k, &bi[{pa}], k, &w[{wo}..], k, &mut hi[{pb}], k);")
        if layer.kind == "residual" and layer.use_sc:
            for b, (_, d) in enumerate(hb):
                a(f"            for (p, q) in hi[{b}][..nbk * {d} * k].iter_mut().zip(&sc_{t}[{b}][i0 * {d} * k..i1 * {d} * k]) {{ *p += q; }}")
        a("            for v in eb.iter_mut() { *v = 0.0; }")
        a(f"            readout_{t}_fwd(w, &hi, nbk, &mut eb);")
        a("            for r in 0..nbk { unsafe { *ni_p.at(i0 + r) += eb[r]; } }")
        # node-local backward
        zero("ghi")
        a(f"            readout_{t}_bwd(w, wt, &hi, nbk, {f64(escale)}, &mut ghi);")
        for b, (_, d) in enumerate(hb):
            a(f"            unsafe {{ gh_out_p[{b}].slice(i0 * {d} * k, nbk * {d} * k) }}.copy_from_slice(&ghi[{b}][..nbk * {d} * k]);")
        zero("gbi")
        for (pa, pb), wo in zip(layer.product_linear.paths, off["product_linear"][t]):
            d = cb[pa]
            a(f"            gemm::<I>(nbk * {d}, k, k, &ghi[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut gbi[{pa}], k);")
        zero("gti")
        a("            for r in 0..nbk {")
        a(f"                let [{', '.join(f'g{b}' for b in range(len(tb)))}] = &mut gti[..] else {{ unreachable!() }};")
        gouts = ", ".join(f"&mut g{b}[r * {d} * k..(r + 1) * {d} * k]" for b, (_, d) in enumerate(tb))
        gbs = ", ".join(f"&gbi[{x}][r * {d} * k..(r + 1) * {d} * k]" for x, d in enumerate(cb))
        a(f"                l{t}_contract_bwd(w, species[i0 + r], {ins}, {gouts}, {gbs});")
        a("            }")
        if layer.kind == "plain":
            a(f"            {{ let mut sk: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; rb * {d} * k]' for _, d in tb)}];")
            for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                d = tb[pa][1]
                a(f"              for r in 0..nbk {{ gemm::<I>({d}, k, k, &gti[{pb}][r * {d} * k..], k, &wt[{self.T(wo, self.K, self.K, spec.n_elem)} + species[i0 + r] * k * k..], k, &mut sk[{pa}][r * {d} * k..], k); }}")
            a("              gti = sk; }")
        a(f"            for b in gti.iter_mut() {{ for v in b.iter_mut() {{ *v *= {inv_avg}; }} }}")
        zero("gmi")
        for (pa, pb), wo in zip(layer.linear.paths, off["linear"][t]):
            d = mb[pa][1]
            a(f"            gemm::<I>(nbk * {d}, k, k, &gti[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut gmi[{pa}], k);")
        a("            let c3 = now();")
        # edge backward over the block
        a("            if m > 0 {")
        a(f"              for v in gtw[..m * {numel}].iter_mut() {{ *v = 0.0; }}")
        a("              for i in i0..i1 {")
        a("                let r = i - i0;")
        a("                for e in offsets[i]..offsets[i + 1] {")
        a("                  let s = sender[e] as usize;")
        a("                  let j = e - e_lo;")
        a(f"                  twe.copy_from_slice(&tw[j * {numel}..(j + 1) * {numel}]);")
        a("                  if !CUT_ON_FEATS { let c = tc[e]; for v in twe.iter_mut() { *v *= c; } }")
        a(f"                  let gtwe = &mut gtw[j * {numel}..(j + 1) * {numel}];")
        a(f"                  let [{', '.join(f'gu{b}' for b in range(len(ub)))}] = &mut ghup_me[..] else {{ unreachable!() }};")
        gxs = ", ".join(f"&mut gu{b}[s * {d} * k..(s + 1) * {d} * k]" for b, (_, d) in enumerate(ub))
        gs = ", ".join(f"&gmi[{p}][r * {d} * k..(r + 1) * {d} * k]" for p, (_, d) in enumerate(mb))
        a(f"                  l{t}_tp_bwd(&twe, gtwe, &ys[e * NSH..(e + 1) * NSH], unsafe {{ gys_p.slice(e * NSH, NSH) }}, {xs}, {gxs}, {gs});")
        a("                  if !CUT_ON_FEATS {")
        a(f"                      let raw = &tw[j * {numel}..(j + 1) * {numel}];")
        a("                      unsafe { *gcut_p.at(e) += gtwe.iter().zip(raw).map(|(p, q)| p * q).sum::<f64>(); }")
        a("                      let c = tc[e]; for v in gtwe.iter_mut() { *v *= c; }")
        a("                  }")
        a("                }")
        a("              }")
        a("              let c4 = now();")
        a("              t_tp += c4 - c3;")
        a("              for v in gf[..m * NB].iter_mut() { *v = 0.0; }")
        a(f"              l{t}_mlp_bwd(w, wt, &act[..m * L{t}_HID], &gtw[..m * {numel}], m, &mut gf[..m * NB]);")
        a("              for (x, y) in unsafe { gfs_p.slice(e_lo * NB, m * NB) }.iter_mut().zip(&gf[..m * NB]) { *x += y; }")
        a("              t_mlpb += now() - c4;")
        a("            }")
        a("            t_mlp += c1 - c0;")
        a("            t_tp += c2 - c1;")
        a("            t_node += c3 - c2;")
        a("            i0 = i1;")
        a("        }")
        a("        unsafe { let tp = tparts_p.slice(pi * 4, 4); tp[0] = t_mlp; tp[1] = t_tp; tp[2] = t_node; tp[3] = t_mlpb; }")
        a("        });")
        a("        for g in ghup_parts.iter() { for (dst, src) in ghup.iter_mut().zip(g) { for (x, y) in dst.iter_mut().zip(src) { *x += y; } } }")
        a("        let tsum = |c: usize| (0..nparts).map(|p| tparts[p * 4 + c]).sum::<f64x>();")
        a(f"        tm.push(\"l{t}.fused.mlp_fwd (cpu)\", tsum(0));")
        a(f"        tm.push(\"l{t}.fused.tp (cpu)\", tsum(1));")
        a(f"        tm.push(\"l{t}.fused.node (cpu)\", tsum(2));")
        a(f"        tm.push(\"l{t}.fused.mlp_bwd (cpu)\", tsum(3));")
        a(f"        let mut ghn: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in ib)}];")
        for (pa, pb), wo in zip(layer.linear_up.paths, off["linear_up"][t]):
            d = ib[pa][1]
            a(f"        pgemm(&par, n * {d}, k, k, &ghup[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut ghn[{pa}], k);")
        if layer.kind == "residual" and layer.use_sc:
            for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                d = ib[pa][1]
                a(f"        for i in 0..n {{ gemm::<I>({d}, k, k, &gh_out[{pb}][i * {d} * k..], k, &wt[{self.T(wo, self.K, self.K, spec.n_elem)} + species[i] * k * k..], k, &mut ghn[{pa}][i * {d} * k..], k); }}")
        a("        gh_fused = ghn;")
        a(f"        tm.lap(\"l{t}.fused\");")
        return L

    def can_factorise(self, t: int) -> bool:
        layer = self.spec.layers[t]
        return (
            self.elem_fact
            and t == 0
            and all(i.l == 0 for i in layer.irreps_in)
            and all(layer.tp.irreps_in1[p.i_in1].l == 0 for p in layer.tp.paths)
        )

    def _l0_paths(self, t):
        layer = self.spec.layers[t]
        tp = layer.tp
        off2 = S.irreps_offsets(tp.irreps_in2)
        out = []
        for p in tp.paths:
            io = tp.irreps_out[p.i_out]
            d2, d3 = 2 * tp.irreps_in2[p.i_in2].l + 1, 2 * io.l + 1
            scale = float(np.max(np.abs(p.cg)))
            g = []
            for c in range(d3):
                terms = [(off2[p.i_in2] + b, float(p.cg[0, b, c])) for b in range(d2) if abs(p.cg[0, b, c]) > 1e-14 * scale]
                g.append(terms)
            out.append((p.i_out, d3, p.weight_offset, g))
        return out

    def gen_factorised_fwd(self, t: int) -> list[str]:
        """Layer 0 with element-only input features h_z: per path p,
        msg_i[p, m, u] = sum_{z,q} S_i[z, q, p, m] (W3[q, p, u] x_z[u]),
        S_i[z, q, p, m] = sum_{e -> i, z_s = z} c_e H_e[q] G_e[p, m]; the
        last radial layer becomes one GEMM per path over all nodes."""
        layer = self.spec.layers[t]
        numel = layer.tp.weight_numel
        w3 = self.off["radial"][t][-1]
        paths = self._l0_paths(t)
        L = []
        a = L.append
        a(f"    // ---- layer {t}: element-factorised messages")
        a(f"    let mut zloc_{t} = [usize::MAX; {self.spec.n_elem}];")
        a("    let mut reps: Vec<usize> = Vec::new();")
        a(f"    for i in 0..n {{ let z = species[i]; if zloc_{t}[z] == usize::MAX {{ zloc_{t}[z] = reps.len(); reps.push(i); }} }}")
        a(f"    let zq = reps.len() * L{t}_HW;")
        a(f"    let mut bm_{t}: Vec<Vec<f64>> = vec![{', '.join('vec![0.0_f64; zq * k]' for _ in paths)}];")
        for pi, (_, d3, woff, _) in enumerate(paths):
            a(f"    for (zi, &ri) in reps.iter().enumerate() {{ let x = &hup_{t}[0][ri * k..(ri + 1) * k];")
            a(f"      for q in 0..L{t}_HW {{ let src = &w[{w3} + q * {numel} + {woff}..][..k]; let dst = &mut bm_{t}[{pi}][(zi * L{t}_HW + q) * k..][..k];")
            a("        for u in 0..k { dst[u] = src[u] * x[u]; } } }")
        a("    {")
        a("        let rb = 64usize;")
        a("        let parts = split_by_offsets(offsets, n, par.parts());")
        a("        let nparts = parts.len() - 1;")
        a("        let msg_p = ptrs(&mut msg);")
        a("        let mut tparts = vec![0.0_f64x; nparts * 2];")
        a("        let tparts_p = SyncPtr::new(&mut tparts);")
        a(f"        let bm = &bm_{t};")
        a(f"        let zl = &zloc_{t};")
        a("        par.run(nparts, |pi| {")
        a("        let (plo, phi) = (parts[pi], parts[pi + 1]);")
        a("        let mut max_be = 0;")
        a("        { let mut i0 = plo; while i0 < phi { let i1 = (i0 + rb).min(phi); max_be = max_be.max(offsets[i1] - offsets[i0]); i0 = i1; } }")
        a(f"        let mut sp: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; rb * {d3} * zq]' for _, d3, _, _ in paths)}];")
        a(f"        let mut act = vec![0.0_f64; max_be * L{t}_HID];")
        a("        let (mut t_mlp, mut t_tp) = (0.0_f64x, 0.0_f64x);")
        a("        let mut i0 = plo;")
        a("        while i0 < phi {")
        a("            let i1 = (i0 + rb).min(phi);")
        a("            let nbk = i1 - i0;")
        a("            let (e_lo, e_hi) = (offsets[i0], offsets[i1]);")
        a("            let m = e_hi - e_lo;")
        a("            let c0 = now();")
        a(f"            if m > 0 {{ l{t}_mlp_hidden_fwd(w, &fs[e_lo * NB..e_hi * NB], m, &mut act[..m * L{t}_HID]); }}")
        a("            let c1 = now();")
        for pi, (_, d3, _, _) in enumerate(paths):
            a(f"            for v in sp[{pi}][..nbk * {d3} * zq].iter_mut() {{ *v = 0.0; }}")
        a(f"            let hpos = m * L{t}_HPOS;")
        a("            for i in i0..i1 {")
        a("                let r = i - i0;")
        a("                for e in offsets[i]..offsets[i + 1] {")
        a("                    let j = e - e_lo;")
        a("                    let zi = zl[species[sender[e] as usize]];")
        a("                    let c = tc[e];")
        a(f"                    let h = &act[hpos + j * L{t}_HW..hpos + (j + 1) * L{t}_HW];")
        a("                    let y = &ys[e * NSH..(e + 1) * NSH];")
        for pi, (_, d3, _, g) in enumerate(paths):
            for c, terms in enumerate(g):
                if not terms:
                    continue
                expr = " + ".join(f"{f64(v)} * y[{yi}]" for yi, v in terms)
                a(f"                    crate::simd::axpy::<I>(&mut sp[{pi}][(r * {d3} + {c}) * zq + zi * L{t}_HW..][..L{t}_HW], c * ({expr}), h);")
        a("                }")
        a("            }")
        for pi, (io, d3, _, _) in enumerate(paths):
            a(f"            gemm::<I>(nbk * {d3}, k, zq, &sp[{pi}], zq, &bm[{pi}], k, unsafe {{ msg_p[{io}].slice(i0 * {d3} * k, nbk * {d3} * k) }}, k);")
        a("            t_mlp += c1 - c0;")
        a("            t_tp += now() - c1;")
        a("            i0 = i1;")
        a("        }")
        a("        unsafe { let tp = tparts_p.slice(pi * 2, 2); tp[0] = t_mlp; tp[1] = t_tp; }")
        a("        });")
        a(f"        tm.push(\"l{t}.fwd.edges.mlp (cpu)\", (0..nparts).map(|p| tparts[2 * p]).sum::<f64x>());")
        a(f"        tm.push(\"l{t}.fwd.edges.factorised (cpu)\", (0..nparts).map(|p| tparts[2 * p + 1]).sum::<f64x>());")
        a("    }")
        return L

    def gen_factorised_bwd(self, t: int) -> list[str]:
        layer = self.spec.layers[t]
        paths = self._l0_paths(t)
        L = []
        a = L.append
        a(f"    // ---- layer {t}: backward of the element-factorised messages (input is constant: no dE/dh)")
        a("    {")
        a(f"        let zq = bm_{t}[0].len() / k;")
        a(f"        let mut bmt: Vec<Vec<f64>> = vec![{', '.join('vec![0.0_f64; k * zq]' for _ in paths)}];")
        for pi in range(len(paths)):
            a(f"        for x in 0..zq {{ for u in 0..k {{ bmt[{pi}][u * zq + x] = bm_{t}[{pi}][x * k + u]; }} }}")
        a("        let rb = 64usize;")
        a("        let parts = split_by_offsets(offsets, n, par.parts());")
        a("        let nparts = parts.len() - 1;")
        a("        let (gys_p, gfs_p, gcut_p) = (SyncPtr::new(&mut gys), SyncPtr::new(&mut gfs), SyncPtr::new(&mut gcut));")
        a("        let mut tparts = vec![0.0_f64x; nparts * 3];")
        a("        let tparts_p = SyncPtr::new(&mut tparts);")
        a(f"        let zl = &zloc_{t};")
        a("        let bmt = &bmt;")
        a("        par.run(nparts, |pi| {")
        a("        let (plo, phi) = (parts[pi], parts[pi + 1]);")
        a("        let mut max_be = 0;")
        a("        { let mut i0 = plo; while i0 < phi { let i1 = (i0 + rb).min(phi); max_be = max_be.max(offsets[i1] - offsets[i0]); i0 = i1; } }")
        a(f"        let mut gsp: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; rb * {d3} * zq]' for _, d3, _, _ in paths)}];")
        a(f"        let mut act = vec![0.0_f64; max_be * L{t}_HID];")
        a(f"        let mut gh = vec![0.0_f64; max_be * L{t}_HW];")
        a("        let mut gf = vec![0.0_f64; max_be * NB];")
        a("        let (mut t_mlp, mut t_tp, mut t_mlpb) = (0.0_f64x, 0.0_f64x, 0.0_f64x);")
        a("        let mut i0 = plo;")
        a("        while i0 < phi {")
        a("            let i1 = (i0 + rb).min(phi);")
        a("            let nbk = i1 - i0;")
        a("            let (e_lo, e_hi) = (offsets[i0], offsets[i1]);")
        a("            let m = e_hi - e_lo;")
        a("            if m == 0 { i0 = i1; continue; }")
        a("            let c0 = now();")
        a(f"            l{t}_mlp_hidden_fwd(w, &fs[e_lo * NB..e_hi * NB], m, &mut act[..m * L{t}_HID]);")
        a("            let c1 = now();")
        for pi, (io, d3, _, _) in enumerate(paths):
            a(f"            for v in gsp[{pi}][..nbk * {d3} * zq].iter_mut() {{ *v = 0.0; }}")
            a(f"            gemm::<I>(nbk * {d3}, zq, k, &gmsg[{io}][i0 * {d3} * k..], k, &bmt[{pi}], zq, &mut gsp[{pi}], zq);")
        a(f"            for v in gh[..m * L{t}_HW].iter_mut() {{ *v = 0.0; }}")
        a(f"            let hpos = m * L{t}_HPOS;")
        a("            for i in i0..i1 {")
        a("                let r = i - i0;")
        a("                for e in offsets[i]..offsets[i + 1] {")
        a("                    let j = e - e_lo;")
        a("                    let zi = zl[species[sender[e] as usize]];")
        a("                    let c = tc[e];")
        a(f"                    let h = &act[hpos + j * L{t}_HW..hpos + (j + 1) * L{t}_HW];")
        a(f"                    let ghe = &mut gh[j * L{t}_HW..(j + 1) * L{t}_HW];")
        a("                    let (y, gy) = (&ys[e * NSH..(e + 1) * NSH], unsafe { gys_p.slice(e * NSH, NSH) });")
        a("                    let mut gc: F = 0.0;")
        for pi, (_, d3, _, g) in enumerate(paths):
            for c, terms in enumerate(g):
                if not terms:
                    continue
                expr = " + ".join(f"{f64(v)} * y[{yi}]" for yi, v in terms)
                a("                    {")
                a(f"                        let gs = &gsp[{pi}][(r * {d3} + {c}) * zq + zi * L{t}_HW..][..L{t}_HW];")
                a(f"                        let gval = {expr};")
                a("                        let dpm = crate::simd::dot::<I>(gs, h);")
                a("                        gc += gval * dpm;")
                a("                        crate::simd::axpy::<I>(ghe, c * gval, gs);")
                a("                        let gg = c * dpm;")
                for yi, v in terms:
                    a(f"                        gy[{yi}] += {f64(v)} * gg;")
                a("                    }")
        a("                    if !CUT_ON_FEATS { unsafe { *gcut_p.at(e) += gc; } }")
        a("                }")
        a("            }")
        a("            let c2 = now();")
        a("            for v in gf[..m * NB].iter_mut() { *v = 0.0; }")
        a(f"            l{t}_mlp_hidden_bwd(w, wt, &act[..m * L{t}_HID], &gh[..m * L{t}_HW], m, &mut gf[..m * NB]);")
        a("            for (x, y) in unsafe { gfs_p.slice(e_lo * NB, m * NB) }.iter_mut().zip(&gf[..m * NB]) { *x += y; }")
        a("            t_mlp += c1 - c0;")
        a("            t_tp += c2 - c1;")
        a("            t_mlpb += now() - c2;")
        a("            i0 = i1;")
        a("        }")
        a("        unsafe { let tp = tparts_p.slice(pi * 3, 3); tp[0] = t_mlp; tp[1] = t_tp; tp[2] = t_mlpb; }")
        a("        });")
        a(f"        tm.push(\"l{t}.bwd.edges.mlp_recompute (cpu)\", (0..nparts).map(|p| tparts[3 * p]).sum::<f64x>());")
        a(f"        tm.push(\"l{t}.bwd.edges.factorised (cpu)\", (0..nparts).map(|p| tparts[3 * p + 1]).sum::<f64x>());")
        a(f"        tm.push(\"l{t}.bwd.edges.mlp_bwd (cpu)\", (0..nparts).map(|p| tparts[3 * p + 2]).sum::<f64x>());")
        a("    }")
        a(f"    tm.lap(\"l{t}.bwd.edges\");")
        return L

    def gen_compute(self) -> str:
        spec, off = self.spec, self.off
        L = []
        a = L.append
        a("/// Energy (and forces) on a receiver-grouped edge list.")
        a("$(#[$m])*")
        a("#[allow(clippy::too_many_arguments, unused_variables, unused_mut, non_snake_case)]")
        a("pub unsafe fn compute(w64: &[f64x], pos: &[[f64x; 3]], species: &[usize], offsets: &[usize], sender: &[u32], shifts: &[[f64x; 3]], want_forces: bool, threads: usize) -> KernelOut {")
        a(f"    {self.kdecl()}")
        a("    let mut tm = Timer::new();")
        a("    let par = Par::new(threads);")
        a("    let w: &[F] = <F as Wts>::w();")
        a("    let wt: &[F] = <F as Wts>::wt();")
        a("    let n = pos.len();")
        a("    let ne = sender.len();")
        a("    let bw = &w64[BESSEL_OFF..BESSEL_OFF + NB];")
        a("    // edge geometry")
        a("    let mut ev = vec![0.0_f64x; ne * 3];")
        a("    let mut el = vec![0.0_f64x; ne];")
        a("    let mut ys = vec![0.0_f64; ne * NSH];")
        a("    let mut fs = vec![0.0_f64; ne * NB];")
        a("    let mut tc: Vec<F> = vec![F::ONE; ne];")
        a("    {")
        a("        let parts = split_by_offsets(offsets, n, par.parts());")
        a("        let (evp, elp, ysp, fsp, tcp) = (SyncPtr::new(&mut ev), SyncPtr::new(&mut el), SyncPtr::new(&mut ys), SyncPtr::new(&mut fs), SyncPtr::new(&mut tc));")
        a("        par.run(parts.len() - 1, |pi| {")
        a("            for i in parts[pi]..parts[pi + 1] {")
        a("                for e in offsets[i]..offsets[i + 1] {")
        a("                    let s = sender[e] as usize;")
        a("                    let v = [pos[i][0] - pos[s][0] + shifts[e][0], pos[i][1] - pos[s][1] + shifts[e][1], pos[i][2] - pos[s][2] + shifts[e][2]];")
        a("                    let r = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();")
        a("                    let inv = 1.0 / r.max(1e-12);")
        a("                    sh([v[0] * inv, v[1] * inv, v[2] * inv], unsafe { ysp.slice(e * NSH, NSH) });")
        a("                    let (u, _) = radial_features(r, bw, BESSEL_PREF, R_MAX, CUT_P, CUT_ON_FEATS, unsafe { fsp.slice(e * NB, NB) }, None);")
        a("                    unsafe {")
        a("                        if !CUT_ON_FEATS { *tcp.at(e) = u as F; }")
        a("                        evp.slice(3 * e, 3).copy_from_slice(&v);")
        a("                        *elp.at(e) = r;")
        a("                    }")
        a("                }")
        a("            }")
        a("        });")
        a("    }")
        a("    tm.lap(\"geometry\");")
        a("    let mut maxdeg = 0;")
        a("    for i in 0..n { maxdeg = maxdeg.max(offsets[i + 1] - offsets[i]); }")
        a("    // embedding")
        a("    let mut h_0: Vec<Vec<f64>> = vec![vec![0.0_f64; n * k]];")
        a("    for i in 0..n { h_0[0][i * k..(i + 1) * k].copy_from_slice(&w[EMB_OFF + species[i] * k..EMB_OFF + (species[i] + 1) * k]); }")
        a("    let mut node_inter = vec![0.0_f64; n];")
        a("    let mut gys = if want_forces { vec![0.0_f64; ne * NSH] } else { Vec::new() };")
        a("    let mut gfs = if want_forces { vec![0.0_f64; ne * NB] } else { Vec::new() };")
        a("    let mut gcut = if want_forces { vec![0.0_f64; ne] } else { Vec::new() };")
        a("    let mut gh_fused: Vec<Vec<f64>> = Vec::new();")
        nl = len(spec.layers)
        for t, layer in enumerate(spec.layers):
            a(f"    // ================= layer {t} forward")
            ib = _blocks(layer.irreps_in)
            hb = _blocks(layer.hidden_irreps_out)
            tb = _blocks(layer.target_irreps)
            mb = _blocks(layer.tp.irreps_out)
            a(f"    let h = &h_{t};")
            a(f"    let mut sc_{t}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in _blocks(layer.skip.irreps_out))}];")
            if layer.kind == "residual":
                for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                    d = ib[pa][1]
                    a(f"    for i in 0..n {{ gemm::<I>({d}, k, k, &h[{pa}][i * {d} * k..], k, &w[{wo} + species[i] * k * k..], k, &mut sc_{t}[{pb}][i * {d} * k..], k); }}")
            a(f"    let mut hup_{t}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in _blocks(layer.linear_up.irreps_out))}];")
            for (pa, pb), wo in zip(layer.linear_up.paths, off["linear_up"][t]):
                d = ib[pa][1]
                a(f"    pgemm(&par, n * {d}, k, k, &h[{pa}], k, &w[{wo}..], k, &mut hup_{t}[{pb}], k);")
            a(f"    let mut msg: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in mb)}];")
            a(f"    tm.lap(\"l{t}.fwd.node_pre\");")
            fused_here = self.fuse_last and t == nl - 1
            if fused_here:
                a("    if want_forces {")
                L.extend(self.gen_fused_last(t))
                a("    } else {")
            numel = layer.tp.weight_numel
            if self.can_factorise(t):
                L.extend(self.gen_factorised_fwd(t))
            a("    {")
            a(f"        let mut tw = vec![0.0_f64; if {str(self.can_factorise(t)).lower()} {{ 0 }} else {{ maxdeg * {numel} }}];")
            a(f"        let mut act = vec![0.0_f64; if {str(self.can_factorise(t)).lower()} {{ 0 }} else {{ maxdeg * L{t}_HID }}];")
            a("        let (mut t_mlp, mut t_tp) = (0.0_f64x, 0.0_f64x);")
            a(f"        for i in 0..(if {str(self.can_factorise(t)).lower()} {{ 0 }} else {{ n }}) {{")
            a("            let (e0, e1) = (offsets[i], offsets[i + 1]);")
            a("            let m = e1 - e0;")
            a("            if m == 0 { continue; }")
            a("            let c0 = now();")
            a(f"            l{t}_mlp_fwd(w, &fs[e0 * NB..e1 * NB], m, &mut tw[..m * {numel}], &mut act[..m * L{t}_HID]);")
            a("            let c1 = now();")
            a("            t_mlp += c1 - c0;")
            a("            for e in e0..e1 {")
            a("                let s = sender[e] as usize;")
            a(f"                let twe = &mut tw[(e - e0) * {numel}..(e - e0 + 1) * {numel}];")
            a("                if !CUT_ON_FEATS { let c = tc[e]; for v in twe.iter_mut() { *v *= c; } }")
            xs = ", ".join(f"&hup_{t}[{b}][s * {d} * k..(s + 1) * {d} * k]" for b, (_, d) in enumerate(_blocks(layer.linear_up.irreps_out)))
            # split msg into disjoint mutable rows
            a(f"                let [{', '.join(f'm{p}' for p in range(len(mb)))}] = &mut msg[..] else {{ unreachable!() }};")
            os_ = ", ".join(f"&mut m{p}[i * {d} * k..(i + 1) * {d} * k]" for p, (_, d) in enumerate(mb))
            a(f"                l{t}_tp_fwd(twe, &ys[e * NSH..(e + 1) * NSH], {xs}, {os_});")
            a("            }")
            a("            t_tp += now() - c1;")
            a("        }")
            if not self.can_factorise(t):
                a(f"        tm.push(\"l{t}.fwd.edges.mlp\", t_mlp);")
                a(f"        tm.push(\"l{t}.fwd.edges.tp\", t_tp);")
            a("    }")
            a(f"    tm.lap(\"l{t}.fwd.edges\");")
            # linear to target
            a(f"    let mut tgt_{t}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in tb)}];")
            for (pa, pb), wo in zip(layer.linear.paths, off["linear"][t]):
                d = mb[pa][1]
                a(f"    pgemm(&par, n * {d}, k, k, &msg[{pa}], k, &w[{wo}..], k, &mut tgt_{t}[{pb}], k);")
            a(f"    for blk in tgt_{t}.iter_mut() {{ for v in blk.iter_mut() {{ *v *= {f64(1.0 / layer.avg_num_neighbors)}; }} }}")
            if layer.kind == "plain":
                a(f"    {{ let mut sk: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in tb)}];")
                for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                    d = tb[pa][1]
                    a(f"      for i in 0..n {{ gemm::<I>({d}, k, k, &tgt_{t}[{pa}][i * {d} * k..], k, &w[{wo} + species[i] * k * k..], k, &mut sk[{pb}][i * {d} * k..], k); }}")
                a(f"      tgt_{t} = sk; }}")
            a(f"    tm.lap(\"l{t}.fwd.linear\");")
            # contraction
            cb = [2 * c.l + 1 for c in layer.contractions]
            a(f"    let mut bb_{t}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for d in cb)}];")
            a("    {")
            a("        let parts = split_by_offsets(offsets, n, par.parts());")
            a(f"        let bbp = ptrs(&mut bb_{t});")
            a(f"        let tg = &tgt_{t};")
            a("        par.run(parts.len() - 1, |pi| {")
            a("            for i in parts[pi]..parts[pi + 1] {")
            as_ = ", ".join(f"&tg[{b}][i * {d} * k..(i + 1) * {d} * k]" for b, (_, d) in enumerate(tb))
            bs_ = ", ".join(f"unsafe {{ bbp[{L_}].slice(i * {d} * k, {d} * k) }}" for L_, d in enumerate(cb))
            a(f"                l{t}_contract_fwd(w, species[i], {as_}, {bs_});")
            a("            }")
            a("        });")
            a("    }")
            a(f"    tm.lap(\"l{t}.fwd.contraction\");")
            a(f"    let mut h_{t + 1}: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in hb)}];")
            for (pa, pb), wo in zip(layer.product_linear.paths, off["product_linear"][t]):
                d = cb[pa]
                a(f"    pgemm(&par, n * {d}, k, k, &bb_{t}[{pa}], k, &w[{wo}..], k, &mut h_{t + 1}[{pb}], k);")
            if layer.kind == "residual" and layer.use_sc:
                a(f"    for (x, y) in h_{t + 1}.iter_mut().zip(&sc_{t}) {{ for (p, q) in x.iter_mut().zip(y) {{ *p += q; }} }}")
            # readout
            a(f"    readout_{t}_fwd(w, &h_{t + 1}, n, &mut node_inter);")
            a(f"    tm.lap(\"l{t}.fwd.product_readout\");")
            if fused_here:
                a("    }")
        # energies
        a("    let mut node_energy: Vec<f64x> = vec![0.0; n];")
        a("    let (mut e0s, mut es) = (0.0_f64x, 0.0_f64x);")
        a("    for i in 0..n {")
        a("        let e0 = w64[E0_OFF + species[i]];")
        if spec.model_class == "ScaleShiftMACE":
            a(f"        let inter = {f64(spec.scale)}x * (node_inter[i] as f64x) + {f64(spec.shift)}x;")
        else:
            a("        let inter = node_inter[i] as f64x;")
        a("        node_energy[i] = e0 + inter;")
        a("        e0s += e0;")
        a("        es += inter;")
        a("    }")
        a("    let mut out = KernelOut { energy: e0s + es, interaction_energy: es, node_energy, forces: None, timings: Vec::new() };")
        a("    if !want_forces { out.timings = tm.laps; return out; }")
        escale = spec.scale if spec.model_class == "ScaleShiftMACE" else 1.0
        # backward
        a("    // ================= backward")
        last_hb = _blocks(spec.layers[-1].hidden_irreps_out)
        if self.fuse_last:
            a("    let mut gh = gh_fused;")
            first_bwd = nl - 2
        else:
            a(f"    let mut gh: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in last_hb)}];")
            first_bwd = nl - 1
        for t in range(first_bwd, -1, -1):
            layer = spec.layers[t]
            ib = _blocks(layer.irreps_in)
            hb = _blocks(layer.hidden_irreps_out)
            tb = _blocks(layer.target_irreps)
            mb = _blocks(layer.tp.irreps_out)
            cb = [2 * c.l + 1 for c in layer.contractions]
            numel = layer.tp.weight_numel
            a(f"    // ---- layer {t} backward")
            a(f"    readout_{t}_bwd(w, wt, &h_{t + 1}, n, {f64(escale)}, &mut gh);")
            a(f"    let mut gbb: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for d in cb)}];")
            for (pa, pb), wo in zip(layer.product_linear.paths, off["product_linear"][t]):
                d = cb[pa]
                a(f"    pgemm(&par, n * {d}, k, k, &gh[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut gbb[{pa}], k);")
            a(f"    tm.lap(\"l{t}.bwd.readout_product\");")
            a(f"    let mut gtgt: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in tb)}];")
            a("    {")
            a("        let parts = split_by_offsets(offsets, n, par.parts());")
            a("        let gtp = ptrs(&mut gtgt);")
            a(f"        let (tg, gbr) = (&tgt_{t}, &gbb);")
            a("        par.run(parts.len() - 1, |pi| {")
            a("            for i in parts[pi]..parts[pi + 1] {")
            as_ = ", ".join(f"&tg[{b}][i * {d} * k..(i + 1) * {d} * k]" for b, (_, d) in enumerate(tb))
            gas_ = ", ".join(f"unsafe {{ gtp[{b}].slice(i * {d} * k, {d} * k) }}" for b, (_, d) in enumerate(tb))
            gbs_ = ", ".join(f"&gbr[{L_}][i * {d} * k..(i + 1) * {d} * k]" for L_, d in enumerate(cb))
            a(f"                l{t}_contract_bwd(w, species[i], {as_}, {gas_}, {gbs_});")
            a("            }")
            a("        });")
            a("    }")
            if layer.kind == "plain":
                a(f"    {{ let mut sk: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in tb)}];")
                for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                    d = tb[pa][1]
                    a(f"      for i in 0..n {{ gemm::<I>({d}, k, k, &gtgt[{pb}][i * {d} * k..], k, &wt[{self.T(wo, self.K, self.K, self.spec.n_elem)} + species[i] * k * k..], k, &mut sk[{pa}][i * {d} * k..], k); }}")
                a("      gtgt = sk; }")
            a(f"    for blk in gtgt.iter_mut() {{ for v in blk.iter_mut() {{ *v *= {f64(1.0 / layer.avg_num_neighbors)}; }} }}")
            a(f"    tm.lap(\"l{t}.bwd.contraction\");")
            a(f"    let mut gmsg: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in mb)}];")
            for (pa, pb), wo in zip(layer.linear.paths, off["linear"][t]):
                d = mb[pa][1]
                a(f"    pgemm(&par, n * {d}, k, k, &gtgt[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut gmsg[{pa}], k);")
            a(f"    tm.lap(\"l{t}.bwd.linear\");")
            ub = _blocks(layer.linear_up.irreps_out)
            if self.can_factorise(t):
                L.extend(self.gen_factorised_bwd(t))
                continue
            a(f"    let mut ghup: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in ub)}];")
            a("    {")
            a(f"        let mut tw = vec![0.0_f64; maxdeg * {numel}];")
            a(f"        let mut gtw = vec![0.0_f64; maxdeg * {numel}];")
            a(f"        let mut act = vec![0.0_f64; maxdeg * L{t}_HID];")
            a("        let mut gf = vec![0.0_f64; maxdeg * NB];")
            a("        let (mut t_mlp, mut t_tp, mut t_mlpb) = (0.0_f64x, 0.0_f64x, 0.0_f64x);")
            a("        for i in 0..n {")
            a("            let (e0, e1) = (offsets[i], offsets[i + 1]);")
            a("            let m = e1 - e0;")
            a("            if m == 0 { continue; }")
            a("            let c0 = now();")
            a(f"            l{t}_mlp_fwd(w, &fs[e0 * NB..e1 * NB], m, &mut tw[..m * {numel}], &mut act[..m * L{t}_HID]);")
            a("            let c1 = now();")
            a("            t_mlp += c1 - c0;")
            a(f"            for v in gtw[..m * {numel}].iter_mut() {{ *v = 0.0; }}")
            a("            for e in e0..e1 {")
            a("                let s = sender[e] as usize;")
            a("                let j = e - e0;")
            a(f"                let mut twe = [0.0_f64; {numel}];")
            a(f"                twe.copy_from_slice(&tw[j * {numel}..(j + 1) * {numel}]);")
            a("                if !CUT_ON_FEATS { let c = tc[e]; for v in twe.iter_mut() { *v *= c; } }")
            a(f"                let gtwe = &mut gtw[j * {numel}..(j + 1) * {numel}];")
            xs = ", ".join(f"&hup_{t}[{b}][s * {d} * k..(s + 1) * {d} * k]" for b, (_, d) in enumerate(ub))
            a(f"                let [{', '.join(f'gu{b}' for b in range(len(ub)))}] = &mut ghup[..] else {{ unreachable!() }};")
            gxs = ", ".join(f"&mut gu{b}[s * {d} * k..(s + 1) * {d} * k]" for b, (_, d) in enumerate(ub))
            gs = ", ".join(f"&gmsg[{p}][i * {d} * k..(i + 1) * {d} * k]" for p, (_, d) in enumerate(mb))
            a(f"                l{t}_tp_bwd(&twe, gtwe, &ys[e * NSH..(e + 1) * NSH], &mut gys[e * NSH..(e + 1) * NSH], {xs}, {gxs}, {gs});")
            a("                if !CUT_ON_FEATS {")
            a(f"                    let raw = &tw[j * {numel}..(j + 1) * {numel}];")
            a("                    gcut[e] += gtwe.iter().zip(raw).map(|(p, q)| p * q).sum::<f64>();")
            a("                    let c = tc[e]; for v in gtwe.iter_mut() { *v *= c; }")
            a("                }")
            a("            }")
            a("            let c2 = now();")
            a("            t_tp += c2 - c1;")
            a(f"            for v in gf[..m * NB].iter_mut() {{ *v = 0.0; }}")
            a(f"            l{t}_mlp_bwd(w, wt, &act[..m * L{t}_HID], &gtw[..m * {numel}], m, &mut gf[..m * NB]);")
            a("            t_mlpb += now() - c2;")
            a("            for (x, y) in gfs[e0 * NB..e1 * NB].iter_mut().zip(&gf[..m * NB]) { *x += y; }")
            a("        }")
            a(f"        tm.push(\"l{t}.bwd.edges.mlp_recompute\", t_mlp);")
            a(f"        tm.push(\"l{t}.bwd.edges.tp\", t_tp);")
            a(f"        tm.push(\"l{t}.bwd.edges.mlp_bwd\", t_mlpb);")
            a("    }")
            a(f"    tm.lap(\"l{t}.bwd.edges\");")
            a(f"    let mut ghn: Vec<Vec<f64>> = vec![{', '.join(f'vec![0.0_f64; n * {d} * k]' for _, d in ib)}];")
            for (pa, pb), wo in zip(layer.linear_up.paths, off["linear_up"][t]):
                d = ib[pa][1]
                a(f"    pgemm(&par, n * {d}, k, k, &ghup[{pb}], k, &wt[{self.T(wo, self.K, self.K)}..], k, &mut ghn[{pa}], k);")
            if layer.kind == "residual" and layer.use_sc:
                for (pa, pb), wo in zip(layer.skip.paths, off["skip"][t]):
                    d = ib[pa][1]
                    a(f"    for i in 0..n {{ gemm::<I>({d}, k, k, &gh[{pb}][i * {d} * k..], k, &wt[{self.T(wo, self.K, self.K, self.spec.n_elem)} + species[i] * k * k..], k, &mut ghn[{pa}][i * {d} * k..], k); }}")
            a("    gh = ghn;")
            a(f"    tm.lap(\"l{t}.bwd.node_pre\");")
        # forces
        a("    // ================= edge vectors -> forces")
        a("    let mut forces = vec![[0.0_f64x; 3]; n];")
        a("    let mut gvs = vec![0.0_f64x; ne * 3];")
        a("    {")
        a("    let parts = split_by_offsets(offsets, n, par.parts());")
        a("    let gvp = SyncPtr::new(&mut gvs);")
        a("    par.run(parts.len() - 1, |pi| {")
        a("    let mut df = [0.0_f64x; NB];")
        a("    let mut f = [0.0_f64x; NB];")
        a("    for i in parts[pi]..parts[pi + 1] {")
        a("        for e in offsets[i]..offsets[i + 1] {")
        a("            let v = [ev[3 * e], ev[3 * e + 1], ev[3 * e + 2]];")
        a("            let r = el[e];")
        a("            let inv = 1.0 / r.max(1e-12);")
        a("            let uu = [v[0] * inv, v[1] * inv, v[2] * inv];")
        a("            let gu = sh_grad(uu, &gys[e * NSH..(e + 1) * NSH]);")
        a("            let (_, du) = radial_features(r, bw, BESSEL_PREF, R_MAX, CUT_P, CUT_ON_FEATS, &mut f, Some(&mut df));")
        a("            let mut glen = (gcut[e] as f64x) * du;")
        a("            for q in 0..NB { glen += (gfs[e * NB + q] as f64x) * df[q]; }")
        a("            let gv = edge_vector_grad(uu, inv, gu, glen);")
        a("            unsafe { gvp.slice(3 * e, 3).copy_from_slice(&gv); }")
        a("        }")
        a("    }")
        a("    });")
        a("    }")
        a("    for i in 0..n {")
        a("        for e in offsets[i]..offsets[i + 1] {")
        a("            let s = sender[e] as usize;")
        a("            for c in 0..3 { forces[i][c] -= gvs[3 * e + c]; forces[s][c] += gvs[3 * e + c]; }")
        a("        }")
        a("    }")
        a("    tm.lap(\"forces\");")
        a("    out.forces = Some(forces);")
        a("    out.timings = tm.laps;")
        a("    out")
        a("}")
        return "\n".join(L)

    def generate(self) -> str:
        spec = self.spec
        sh_code, nsh = self.gen_sh()
        outer, body = [], []
        for t in range(len(spec.layers)):
            mlp_outer, mlp_body = self.gen_mlp(t)
            c_static, c_body = self.gen_contraction(t)
            outer += [mlp_outer, c_static]
            body += [mlp_body, "", self.gen_tp(t), "", c_body, "", self.gen_readout(t), ""]
        body.append(PGEMM)
        body.append(PNODE)
        body.append(self.gen_compute())
        regions = sorted(self.tr.items(), key=lambda kv: kv[1])
        reg = ", ".join(f"({s}, {r}, {c}, {n}, {d})" for (s, r, c, n), d in regions)
        stats = {
            "contraction_terms": [T.n_terms for T in self.terms],
            "monomials": [len(T.monos) for T in self.terms],
            "dropped_rel": max(T.dropped for T in self.terms),
            "transposed_f64": self.wt_len,
        }
        sig = "w: &[f64], pos: &[[f64; 3]], species: &[usize], offsets: &[usize], sender: &[u32], shifts: &[[f64; 3]], want_forces: bool, threads: usize"
        args = "w, pos, species, offsets, sender, shifts, want_forces, threads"
        parts = [
            f"// @generated by mace-codegen (kernel) from `{spec.name}`. Do not edit.",
            f"// const_dims={self.const_dims} unroll={self.unroll}",
            f"// stats: {stats}",
            "use crate::kern::*;",
            "use crate::simd::{gemm, Isa, IsaKind, Real};",
            "",
            f"const K_: usize = {self.K};",
            f"const NB: usize = {spec.bessel_weights.size};",
            f"const NSH: usize = {nsh};",
            f"const R_MAX: f64 = {f64(spec.r_max)};",
            f"const CUT_P: i32 = {spec.cutoff_p};",
            f"const CUT_ON_FEATS: bool = {str(spec.cutoff_on_features).lower()};",
            f"const BESSEL_PREF: f64 = {f64(spec.bessel_prefactor)};",
            f"const BESSEL_OFF: usize = {self.off['bessel']};",
            f"const E0_OFF: usize = {self.off['e0']};",
            f"const EMB_OFF: usize = {self.off['embedding']};",
            "",
            sh_code,
            "",
            *outer,
            "",
            "/// (src offset, rows, cols, count, dst offset) of every matrix the backward pass uses transposed.",
            f"static WT_REGIONS: &[(usize, usize, usize, usize, usize)] = &[{reg}];",
            f"const WT_LEN: usize = {self.wt_len};",
            "",
            "fn wt() -> &'static [f64] {",
            "    static WT: std::sync::OnceLock<Vec<f64>> = std::sync::OnceLock::new();",
            "    WT.get_or_init(|| build_transposed(super::weights(), WT_REGIONS, WT_LEN))",
            "}",
            "",
            "/// Weights (and their transposed copies) in the kernel's element type.",
            "trait Wts: Sized + 'static {",
            "    fn w() -> &'static [Self];",
            "    fn wt() -> &'static [Self];",
            "}",
            "impl Wts for f64 {",
            "    fn w() -> &'static [f64] { super::weights() }",
            "    fn wt() -> &'static [f64] { wt() }",
            "}",
            "impl Wts for f32 {",
            "    fn w() -> &'static [f32] {",
            "        static W: std::sync::OnceLock<Vec<f32>> = std::sync::OnceLock::new();",
            "        W.get_or_init(|| to_f32_flushed(super::weights()))",
            "    }",
            "    fn wt() -> &'static [f32] {",
            "        static W: std::sync::OnceLock<Vec<f32>> = std::sync::OnceLock::new();",
            "        W.get_or_init(|| to_f32_flushed(wt()))",
            "    }",
            "}",
            "",
            "macro_rules! kernel_body {",
            "    ($(#[$m:meta])*) => {",
            *body,
            "    };",
            "}",
            "",
            "#[cfg(target_arch = \"x86_64\")]",
            "mod k_avx512 {",
            "    use super::*;",
            "    type I = crate::simd::Avx512;",
            "    type F = f64;",
            "    kernel_body!(#[target_feature(enable = \"avx512f,avx512dq,avx2,fma\")]);",
            "}",
            "#[cfg(target_arch = \"x86_64\")]",
            "mod k_avx512_f32 {",
            "    use super::*;",
            "    type I = crate::simd::Avx512F32;",
            "    type F = f32;",
            "    kernel_body!(#[target_feature(enable = \"avx512f,avx512dq,avx2,fma\")]);",
            "}",
            "#[cfg(target_arch = \"x86_64\")]",
            "mod k_avx2 {",
            "    use super::*;",
            "    type I = crate::simd::Avx2;",
            "    type F = f64;",
            "    kernel_body!(#[target_feature(enable = \"avx2,fma\")]);",
            "}",
            "#[cfg(target_arch = \"x86_64\")]",
            "mod k_avx2_f32 {",
            "    use super::*;",
            "    type I = crate::simd::Avx2F32;",
            "    type F = f32;",
            "    kernel_body!(#[target_feature(enable = \"avx2,fma\")]);",
            "}",
            "mod k_scalar {",
            "    use super::*;",
            "    type I = crate::simd::Scalar;",
            "    type F = f64;",
            "    kernel_body!();",
            "}",
            "mod k_scalar_f32 {",
            "    use super::*;",
            "    type I = crate::simd::ScalarF32;",
            "    type F = f32;",
            "    kernel_body!();",
            "}",
            "#[cfg(all(target_arch = \"wasm32\", target_feature = \"simd128\"))]",
            "mod k_wasm {",
            "    use super::*;",
            "    type I = crate::simd::Wasm128;",
            "    type F = f64;",
            "    kernel_body!();",
            "}",
            "#[cfg(all(target_arch = \"wasm32\", target_feature = \"simd128\"))]",
            "mod k_wasm_f32 {",
            "    use super::*;",
            "    type I = crate::simd::Wasm128F32;",
            "    type F = f32;",
            "    kernel_body!();",
            "}",
            "",
            "/// Dispatch on precision and the best instruction set (`crate::simd::detect`).",
            "#[allow(unreachable_patterns)]",
            f"pub fn compute({sig}, precision: Precision) -> KernelOut {{",
            "    match (precision, crate::simd::detect()) {",
            "        #[cfg(target_arch = \"x86_64\")]",
            f"        (Precision::F64, IsaKind::Avx512) => unsafe {{ k_avx512::compute({args}) }},",
            "        #[cfg(target_arch = \"x86_64\")]",
            f"        (Precision::F32, IsaKind::Avx512) => unsafe {{ k_avx512_f32::compute({args}) }},",
            "        #[cfg(target_arch = \"x86_64\")]",
            f"        (Precision::F64, IsaKind::Avx2) => unsafe {{ k_avx2::compute({args}) }},",
            "        #[cfg(target_arch = \"x86_64\")]",
            f"        (Precision::F32, IsaKind::Avx2) => unsafe {{ k_avx2_f32::compute({args}) }},",
            "        #[cfg(all(target_arch = \"wasm32\", target_feature = \"simd128\"))]",
            f"        (Precision::F64, _) => unsafe {{ k_wasm::compute({args}) }},",
            "        #[cfg(all(target_arch = \"wasm32\", target_feature = \"simd128\"))]",
            f"        (Precision::F32, _) => unsafe {{ k_wasm_f32::compute({args}) }},",
            f"        (Precision::F32, _) => unsafe {{ k_scalar_f32::compute({args}) }},",
            f"        _ => unsafe {{ k_scalar::compute({args}) }},",
            "    }",
            "}",
        ]
        return _postprocess("\n".join(parts) + "\n")


def contraction_dense_equivalent(layer: S.Layer):
    """For tests: rebuild the symmetrised dense U from the term list."""
    T = Terms(layer)
    out = []
    for c, per_m in zip(layer.contractions, T.outputs):
        us = [np.zeros_like(u) for u in c.u]
        for M, groups in enumerate(per_m):
            for nu, kk, terms in groups:
                for mi, v in terms:
                    ii = T.monos[mi]
                    perms = set(itertools.permutations(ii))
                    for p in perms:
                        us[nu - 1][(M,) + p + (kk,)] += v / len(perms)
        out.append(us)
    return out
