"""Extract a :class:`~mace_codegen.spec.ModelSpec` from a mace-torch model.

Nothing about layouts or normalisation constants is assumed. Each piece is
either *measured* or *read and then verified*:

* linear maps (``o3.Linear`` and ``skip_tp``, a tensor product with the
  one-hot element attributes) are probed with identity inputs; the measured
  matrix must have exact ``W (x) I_{2l+1}`` block structure in the mul_ir
  layout, which pins the layout down at the same time;
* the channel-wise tensor product ``conv_tp`` is probed with one-hot node
  features, one-hot spherical harmonics and one-hot weights, giving each
  path's coupling tensor with all e3nn normalisation folded in;
* the spherical harmonics are fitted by least squares with homogeneous
  polynomials of the normalised edge vector (exact to round-off);
* ``reshape_irreps`` is probed with an ``arange`` input;
* radial MLP weights, U matrices and product-basis weights are read from the
  module and the reconstructed function is compared against the module on
  random inputs.

Every check's worst residual is stored in ``spec.source["checks"]``.
"""

from __future__ import annotations

import hashlib
import math
from typing import Callable

import numpy as np

from . import spec as S

_BLOCK_TOL = 1e-13
_MODULE_TOL = 1e-13


class ExtractionError(RuntimeError):
    pass


def _irreps(irreps) -> list[S.Irrep]:
    return [S.Irrep(int(mul), int(ir.l), int(ir.p)) for mul, ir in irreps]


class _Checks:
    def __init__(self):
        self.values = {
            "sh_fit_residual": 0.0,
            "max_block_residual": 0.0,
            "max_module_error": 0.0,
        }
        self.log: list[str] = []

    def record(self, key: str, value: float, what: str, tol: float):
        self.values[key] = max(self.values[key], float(value))
        self.log.append(f"{what}: {value:.3e}")
        if not value <= tol:
            raise ExtractionError(f"{what}: residual {value:.3e} exceeds {tol:.1e}")


def _rel(a, b) -> float:
    """Max abs difference relative to the reference's scale (floor 1)."""
    a, b = np.asarray(a), np.asarray(b)
    return float(np.max(np.abs(a - b)) / max(1.0, float(np.max(np.abs(b)))))


def _torch_fn(module, *extra):
    import torch

    def fn(*arrays):
        with torch.no_grad():
            args = [torch.tensor(a, dtype=torch.float64) for a in arrays] + list(extra)
            return module(*args).detach().numpy()

    return fn


# ---------------------------------------------------------------------------
# Linear maps


def _block_linear_from_matrix(M, irreps_in, irreps_out, checks, what):
    off_in, off_out = S.irreps_offsets(irreps_in), S.irreps_offsets(irreps_out)
    scale = max(1.0, float(np.max(np.abs(M)))) if M.size else 1.0
    paths, weights = [], []
    for a, ia in enumerate(irreps_in):
        for b, ib in enumerate(irreps_out):
            sub = M[off_in[a] : off_in[a] + ia.dim, off_out[b] : off_out[b] + ib.dim]
            if ia.ir != ib.ir:
                # e3nn never couples different irreps: the block must be exactly 0.
                if np.any(sub != 0.0):
                    raise ExtractionError(f"{what}: {ia} -> {ib} block is not zero")
                continue
            d = 2 * ia.l + 1
            sub = sub.reshape(ia.mul, d, ib.mul, d)
            W = sub[:, 0, :, 0].copy()
            recon = np.einsum("uw,mn->umwn", W, np.eye(d))
            checks.record(
                "max_block_residual",
                float(np.max(np.abs(sub - recon))) / scale,
                f"{what} block {ia}->{ib}",
                _BLOCK_TOL,
            )
            if np.any(W != 0.0):
                paths.append((a, b))
                weights.append(W)
    return paths, weights


def _expand(irreps) -> list[tuple[int, int]]:
    """One (l, p) entry per channel: equal iff the flat layouts are equal."""
    return [(i.l, i.p) for i in irreps for _ in range(i.mul)]


def probe_block_linear(fn: Callable, irreps_in, irreps_out, checks, what) -> S.BlockLinear:
    dim_in = S.irreps_dim(irreps_in)
    M = fn(np.eye(dim_in))
    assert M.shape == (dim_in, S.irreps_dim(irreps_out)), (what, M.shape)
    paths, weights = _block_linear_from_matrix(M, irreps_in, irreps_out, checks, what)
    lin = S.BlockLinear(list(irreps_in), list(irreps_out), paths, weights)
    # Verify on random input (also catches any non-linear behaviour).
    x = np.random.default_rng(0).normal(size=(7, dim_in))
    err = _rel(apply_block_linear(lin, x), fn(x))
    checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
    return lin


def probe_element_linear(module, irreps_in, irreps_out, n_elem, checks, what) -> S.BlockLinear:
    """``skip_tp(x, one_hot(e))`` as a per-element BlockLinear."""
    dim_in = S.irreps_dim(irreps_in)
    eye = np.eye(dim_in)
    mats = []
    fn = _torch_fn(module)
    for e in range(n_elem):
        attrs = np.zeros((dim_in, n_elem))
        attrs[:, e] = 1.0
        mats.append(fn(eye, attrs))
    paths_all: dict[tuple[int, int], list[np.ndarray]] = {}
    off_in, off_out = S.irreps_offsets(irreps_in), S.irreps_offsets(irreps_out)
    for e, M in enumerate(mats):
        paths, weights = _block_linear_from_matrix(M, irreps_in, irreps_out, checks, f"{what}[e={e}]")
        for p, w in zip(paths, weights):
            paths_all.setdefault(p, [None] * n_elem)[e] = w
    paths = sorted(paths_all)
    weights = []
    for a, b in paths:
        stack = [
            w if w is not None else np.zeros((irreps_in[a].mul, irreps_out[b].mul))
            for w in paths_all[(a, b)]
        ]
        weights.append(np.stack(stack))
    del off_in, off_out
    lin = S.BlockLinear(list(irreps_in), list(irreps_out), paths, weights, per_element=True)
    rng = np.random.default_rng(1)
    x = rng.normal(size=(11, dim_in))
    species = rng.integers(0, n_elem, size=11)
    attrs = np.zeros((11, n_elem))
    attrs[np.arange(11), species] = 1.0
    err = _rel(apply_block_linear(lin, x, species), fn(x, attrs))
    checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
    return lin


def apply_block_linear(lin: S.BlockLinear, x: np.ndarray, species=None) -> np.ndarray:
    off_in, off_out = S.irreps_offsets(lin.irreps_in), S.irreps_offsets(lin.irreps_out)
    out = np.zeros((x.shape[0], S.irreps_dim(lin.irreps_out)))
    for (a, b), W in zip(lin.paths, lin.weights):
        ia, ib = lin.irreps_in[a], lin.irreps_out[b]
        d = 2 * ia.l + 1
        xa = x[:, off_in[a] : off_in[a] + ia.dim].reshape(-1, ia.mul, d)
        if lin.per_element:
            y = np.einsum("num,nuw->nwm", xa, W[species])
        else:
            y = np.einsum("num,uw->nwm", xa, W)
        out[:, off_out[b] : off_out[b] + ib.dim] += y.reshape(x.shape[0], -1)
    return out


# ---------------------------------------------------------------------------
# Tensor product


def probe_conv_tp(tp, checks, what) -> S.ConvTP:
    irr1, irr2, irro = _irreps(tp.irreps_in1), _irreps(tp.irreps_in2), _irreps(tp.irreps_out)
    off1, off2, offo = S.irreps_offsets(irr1), S.irreps_offsets(irr2), S.irreps_offsets(irro)
    dim1, dim2, dimo = S.irreps_dim(irr1), S.irreps_dim(irr2), S.irreps_dim(irro)
    numel = int(tp.weight_numel)
    fn = _torch_fn(tp)
    paths = []
    w_off = 0
    for ins in tp.instructions:
        if ins.connection_mode != "uvu" or not ins.has_weight:
            raise ExtractionError(f"{what}: unsupported instruction {ins}")
        i1, i2, io = irr1[ins.i_in1], irr2[ins.i_in2], irro[ins.i_out]
        if i2.mul != 1 or i1.mul != io.mul:
            raise ExtractionError(f"{what}: unexpected multiplicities {i1} {i2} {io}")
        d1, d2, d3 = 2 * i1.l + 1, 2 * i2.l + 1, 2 * io.l + 1
        n = d1 * d2
        x1, x2, w = np.zeros((n, dim1)), np.zeros((n, dim2)), np.zeros((n, numel))
        for m1 in range(d1):
            for m2 in range(d2):
                b = m1 * d2 + m2
                x1[b, off1[ins.i_in1] + m1] = 1.0  # channel u = 0
                x2[b, off2[ins.i_in2] + m2] = 1.0
                w[b, w_off] = 1.0
        out = fn(x1, x2, w)
        cg = out[:, offo[ins.i_out] : offo[ins.i_out] + d3].reshape(d1, d2, d3).copy()
        rest = out.copy()
        rest[:, offo[ins.i_out] : offo[ins.i_out] + d3] = 0.0
        if np.any(rest != 0.0):
            raise ExtractionError(f"{what}: probe of {ins} leaked into other outputs")
        paths.append(S.TPPath(int(ins.i_in1), int(ins.i_in2), int(ins.i_out), cg, w_off))
        w_off += int(np.prod(ins.path_shape))
    if w_off != numel:
        raise ExtractionError(f"{what}: weights {w_off} != weight_numel {numel}")
    conv = S.ConvTP(irr1, irr2, irro, paths, numel)
    rng = np.random.default_rng(2)
    a, b, ww = rng.normal(size=(9, dim1)), rng.normal(size=(9, dim2)), rng.normal(size=(9, numel))
    err = _rel(apply_conv_tp(conv, a, b, ww), fn(a, b, ww))
    checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
    del dimo
    return conv


def apply_conv_tp(tp: S.ConvTP, x1, x2, w) -> np.ndarray:
    off1, off2, offo = S.irreps_offsets(tp.irreps_in1), S.irreps_offsets(tp.irreps_in2), S.irreps_offsets(tp.irreps_out)
    out = np.zeros((x1.shape[0], S.irreps_dim(tp.irreps_out)))
    for p in tp.paths:
        i1, i2, io = tp.irreps_in1[p.i_in1], tp.irreps_in2[p.i_in2], tp.irreps_out[p.i_out]
        a = x1[:, off1[p.i_in1] : off1[p.i_in1] + i1.dim].reshape(-1, i1.mul, 2 * i1.l + 1)
        b = x2[:, off2[p.i_in2] : off2[p.i_in2] + i2.dim]
        ww = w[:, p.weight_offset : p.weight_offset + i1.mul]
        y = np.einsum("eu,eui,ej,ijk->euk", ww, a, b, p.cg)
        out[:, offo[p.i_out] : offo[p.i_out] + io.dim] += y.reshape(x1.shape[0], -1)
    return out


# ---------------------------------------------------------------------------
# Radial MLP


def _act_name(f) -> str:
    import torch

    if f is torch.nn.functional.silu or isinstance(f, torch.nn.SiLU):
        return "silu"
    raise ExtractionError(f"unsupported activation {f!r}")


def activation(name: str, x: np.ndarray) -> np.ndarray:
    if name == "silu":
        return x / (1.0 + np.exp(-x))
    raise ValueError(name)


def read_radial_mlp(mlp, checks, what) -> S.RadialMLP:
    n_layers = len(mlp.hs) - 1
    layers = [getattr(mlp, f"layer{i}") for i in range(n_layers)]
    weights, act, act_scale = [], None, None
    carry = 1.0  # post-activation sqrt(var_out) folded into the next layer
    for i, layer in enumerate(layers):
        W = layer.weight.detach().numpy().astype(np.float64)
        if layer.act is not None:
            if i == n_layers - 1:
                raise ExtractionError(f"{what}: activation on the output layer")
            a = layer.act
            name = _act_name(a.f)
            cst = 1.0 if a._is_id else float(a.cst)
            if act is None:
                act, act_scale = name, cst
            elif (act, act_scale) != (name, cst):
                raise ExtractionError(f"{what}: mixed activations")
            weights.append(carry * W / math.sqrt(layer.h_in * layer.var_in))
            carry = math.sqrt(layer.var_out)
        else:
            if i != n_layers - 1:
                raise ExtractionError(f"{what}: hidden layer without activation")
            weights.append(carry * W / math.sqrt(layer.h_in * layer.var_in / layer.var_out))
    r = S.RadialMLP(weights, act or "silu", act_scale or 1.0)
    x = np.random.default_rng(3).normal(size=(13, int(mlp.hs[0])))
    err = _rel(apply_radial_mlp(r, x), _torch_fn(mlp)(x))
    checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
    return r


def apply_radial_mlp(r: S.RadialMLP, x: np.ndarray) -> np.ndarray:
    for W in r.weights[:-1]:
        x = r.act_scale * activation(r.act, x @ W)
    return x @ r.weights[-1]


# ---------------------------------------------------------------------------
# Symmetric contraction


def read_contractions(sc, irreps_in, n_elem, checks, what) -> list[S.Contraction]:
    irreps_out = _irreps(sc.irreps_out)
    if len(irreps_out) != len(sc.contractions):
        raise ExtractionError(f"{what}: irreps/contraction count mismatch")
    n_ell = sum(2 * i.l + 1 for i in irreps_in)
    out = []
    for ir, c in zip(irreps_out, sc.contractions):
        d = 2 * ir.l + 1
        us, ws = [], []
        for nu in range(1, c.correlation + 1):
            U = c.U_tensors(nu).detach().numpy().astype(np.float64)
            U = U.reshape((d,) + (n_ell,) * nu + (U.shape[-1],))
            us.append(U)
        # weights_max is nu = correlation; c.weights holds nu = correlation-1 .. 1
        w_by_nu = {c.correlation: c.weights_max}
        for i, w in enumerate(c.weights):
            w_by_nu[c.correlation - 1 - i] = w
        for nu in range(1, c.correlation + 1):
            W = w_by_nu[nu].detach().numpy().astype(np.float64)
            if W.shape[0] != n_elem or W.shape[1] != us[nu - 1].shape[-1]:
                raise ExtractionError(f"{what}: weight shape {W.shape}")
            ws.append(W)
        out.append(S.Contraction(ir.l, ir.p, int(c.correlation), us, ws))
    # verify against the module
    rng = np.random.default_rng(4)
    K = irreps_in[0].mul
    x = rng.normal(size=(6, K, n_ell))
    species = rng.integers(0, n_elem, size=6)
    y = np.zeros((6, n_elem))
    y[np.arange(6), species] = 1.0
    ref = _torch_fn(sc)(x, y)
    mine = apply_contractions(out, x, species)
    err = _rel(mine, ref)
    checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
    return out


def apply_contractions(cs: list[S.Contraction], A: np.ndarray, species) -> np.ndarray:
    """``A: [N, K, n_ell]`` -> concatenated mul_ir output of every irrep."""
    N, K, _ = A.shape
    outs = []
    for c in cs:
        d = 2 * c.l + 1
        res = np.zeros((N, K, d))
        for e in np.unique(species):
            idx = np.nonzero(species == e)[0]
            Ab = A[idx]  # [b, c, i]
            nu = c.correlation
            # main: contract U_nu (last i and k) with weights and features
            UW = np.tensordot(c.u[nu - 1], c.w[nu - 1][e], axes=([-1], [0]))  # [M, i.., c]
            cur = np.einsum("...ic,bci->bc...", UW, Ab)  # [b, c, M, i_1..i_{nu-1}]
            for lower in range(nu - 1, 0, -1):
                UWl = np.tensordot(c.u[lower - 1], c.w[lower - 1][e], axes=([-1], [0]))
                cur = np.moveaxis(UWl, -1, 0)[None] + cur  # [b, c, M, i..]
                cur = np.einsum("bc...i,bci->bc...", cur, Ab)
            res[idx] = cur.reshape(len(idx), K, d)
        outs.append(res.reshape(N, K * d))
    return np.concatenate(outs, axis=1)


# ---------------------------------------------------------------------------
# Spherical harmonics


def homogeneous_monomials(l: int) -> np.ndarray:  # noqa: E741
    return np.array(
        [(a, b, l - a - b) for a in range(l, -1, -1) for b in range(l - a, -1, -1)],
        dtype=np.int64,
    )


def eval_monomials(mono: np.ndarray, u: np.ndarray) -> np.ndarray:
    return np.prod(u[:, None, :] ** mono[None, :, :], axis=-1)


def fit_spherical_harmonics(sh, checks):
    import torch

    ls = [ir.l for _, ir in sh.irreps_out]
    lmax = max(ls)
    if ls != list(range(lmax + 1)) or any(m != 1 for m, _ in sh.irreps_out):
        raise ExtractionError(f"unsupported spherical harmonics irreps {sh.irreps_out}")
    rng = np.random.default_rng(5)
    v = rng.normal(size=(5000, 3)) * rng.uniform(0.3, 4.0, size=(5000, 1))
    with torch.no_grad():
        Y = sh(torch.tensor(v)).numpy()
    u = v / np.linalg.norm(v, axis=1, keepdims=True)
    monos, coeffs, off = [], [], 0
    worst = 0.0
    for l in range(lmax + 1):  # noqa: E741
        mono = homogeneous_monomials(l)
        X = eval_monomials(mono, u)
        target = Y[:, off : off + 2 * l + 1]
        coef, *_ = np.linalg.lstsq(X, target, rcond=None)
        # Iterative refinement with extended-precision residuals: a plain
        # float64 lstsq is only good to ~1e-14 here; three rounds bring the
        # coefficients to the noise floor of torch's own rounding.
        Xl = X.astype(np.longdouble)
        for _ in range(3):
            res = (target.astype(np.longdouble) - Xl @ coef.astype(np.longdouble)).astype(np.float64)
            delta, *_ = np.linalg.lstsq(X, res, rcond=None)
            coef = coef + delta
        coef[np.abs(coef) < 1e-12] = 0.0  # exact zeros where a monomial is absent
        worst = max(worst, float(np.max(np.abs(X @ coef - target))))
        monos.append(mono)
        coeffs.append(coef.T.copy())  # [2l+1, n_mono]
        off += 2 * l + 1
    checks.record("sh_fit_residual", worst, "spherical harmonics fit", 1e-14)
    return lmax, monos, coeffs


def eval_spherical_harmonics(spec: S.ModelSpec, vec: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(vec, axis=1, keepdims=True)
    u = vec / np.maximum(n, 1e-12)
    return np.concatenate(
        [eval_monomials(m, u) @ c.T for m, c in zip(spec.sh_monomials, spec.sh_coeffs)], axis=1
    )


# ---------------------------------------------------------------------------
# Radial basis


def bessel(spec_like, r):
    return spec_like.bessel_prefactor * np.sin(spec_like.bessel_weights[None, :] * r) / r


def poly_cutoff(r, r_max, p):
    x = r / r_max
    env = (
        1.0
        - ((p + 1.0) * (p + 2.0) / 2.0) * x**p
        + p * (p + 2.0) * x ** (p + 1)
        - (p * (p + 1.0) / 2) * x ** (p + 2)
    )
    return env * (r < r_max)


# ---------------------------------------------------------------------------
# Whole model


def extract(model, name: str = "model") -> S.ModelSpec:
    import torch
    from mace.modules import blocks, models

    checks = _Checks()
    if isinstance(model, models.ScaleShiftMACE):
        model_class = "ScaleShiftMACE"
    elif type(model) is models.MACE:
        model_class = "MACE"
    else:
        raise ExtractionError(f"unsupported model class {type(model).__name__}")
    heads = getattr(model, "heads", ["Default"]) or ["Default"]
    if len(heads) != 1:
        raise ExtractionError(f"multi-head models are not supported yet (heads={heads})")
    if hasattr(model, "pair_repulsion"):
        raise ExtractionError("ZBL pair repulsion is not supported yet")
    if hasattr(model, "joint_embedding"):
        raise ExtractionError("joint embeddings are not supported")

    z_table = [int(z) for z in model.atomic_numbers.tolist()]
    n_elem = len(z_table)
    eye_e = np.eye(n_elem)
    e0 = _torch_fn(model.atomic_energies_fn)(eye_e)[:, 0].copy()

    # radial embedding
    rad = model.radial_embedding
    if not isinstance(rad.bessel_fn, __import__("mace.modules.radial", fromlist=["x"]).BesselBasis):
        raise ExtractionError(f"unsupported radial basis {rad.bessel_fn}")
    if hasattr(rad, "distance_transform"):
        raise ExtractionError("distance transforms are not supported yet")
    r_max = float(rad.cutoff_fn.r_max)
    if abs(r_max - float(model.r_max)) > 0:
        raise ExtractionError("cutoff r_max differs from model r_max")
    cutoff_p = int(rad.cutoff_fn.p)
    cutoff_on_features = not (hasattr(rad, "apply_cutoff") and not rad.apply_cutoff)
    bw = rad.bessel_fn.bessel_weights.detach().numpy().astype(np.float64).copy()
    pref = float(rad.bessel_fn.prefactor)

    class _R:
        bessel_weights = bw
        bessel_prefactor = pref

    r = np.linspace(0.05, r_max * 1.2, 997)[:, None]
    mine = bessel(_R, r)
    mine_cut = poly_cutoff(r, r_max, cutoff_p)
    if cutoff_on_features:
        mine = mine * mine_cut

    def torch_radial():
        with torch.no_grad():
            dummy = torch.zeros((0,), dtype=torch.int64)
            f, c = rad(torch.tensor(r), None, dummy, model.atomic_numbers)
        return f.numpy().copy(), None if c is None else c.numpy().copy()

    # On three occasions (in ~60 fresh processes, never reproducible on
    # demand) torch returned values off by up to 2e-8 on its *first*
    # evaluation of this module while NumPy matched the exact result.
    # Evaluate twice; if torch disagrees with itself, log it and take a
    # third evaluation as the reference.
    feats, cut = torch_radial()
    feats2, _ = torch_radial()
    if np.any(feats != feats2):
        checks.log.append(
            f"WARNING torch radial embedding not reproducible: max |run1-run2| = {np.max(np.abs(feats - feats2)):.3e}"
        )
        feats, cut = torch_radial()
    if cutoff_on_features:
        if cut is not None:
            raise ExtractionError("cutoff returned although applied to features")
    else:
        checks.record("max_module_error", float(np.max(np.abs(mine_cut - cut))), "cutoff", _MODULE_TOL)
    diff = np.abs(mine - feats)
    worst = np.unravel_index(int(np.argmax(diff)), diff.shape)
    checks.record(
        "max_module_error",
        float(diff[worst]),
        f"radial embedding (worst at r={r[worst[0], 0]:.17g}, basis {worst[1]}: "
        f"numpy {mine[worst]:.17g} torch {feats[worst]:.17g})",
        _MODULE_TOL,
    )

    sh_lmax, sh_monos, sh_coeffs = fit_spherical_harmonics(model.spherical_harmonics, checks)

    emb_irreps = _irreps(model.node_embedding.linear.irreps_out)
    if any(i.l != 0 for i in emb_irreps) or len(emb_irreps) != 1:
        raise ExtractionError(f"unexpected embedding irreps {emb_irreps}")
    embedding = _torch_fn(model.node_embedding)(eye_e)

    layers = []
    for t, (inter, prod) in enumerate(zip(model.interactions, model.products)):
        what = f"layer{t}"
        if type(inter) is blocks.RealAgnosticResidualInteractionBlock:
            kind = "residual"
        elif type(inter) is blocks.RealAgnosticInteractionBlock:
            kind = "plain"
        else:
            raise ExtractionError(f"{what}: unsupported block {type(inter).__name__}")
        if hasattr(inter, "conv_fusion"):
            raise ExtractionError(f"{what}: conv fusion models are not supported")
        irreps_in = _irreps(inter.node_feats_irreps)
        lu = inter.linear_up
        linear_up = probe_block_linear(_torch_fn(lu), irreps_in, _irreps(lu.irreps_out), checks, f"{what}.linear_up")
        tp = probe_conv_tp(inter.conv_tp, checks, f"{what}.conv_tp")
        if [str(i) for i in tp.irreps_in1] != [str(i) for i in linear_up.irreps_out]:
            raise ExtractionError(f"{what}: conv_tp input irreps differ from linear_up output")
        radial = read_radial_mlp(inter.conv_tp_weights, checks, f"{what}.radial")
        lin = inter.linear
        target = _irreps(lin.irreps_out)
        # Older checkpoints store this Linear's input irreps simplified
        # ("256x0e+384x1o+..."), newer ones one block per TP path. The flat
        # mul_ir layout is the same, so probe against the TP's per-path
        # blocks to give every model the same block structure.
        if _expand(_irreps(lin.irreps_in)) != _expand(tp.irreps_out):
            raise ExtractionError(f"{what}: linear input irreps do not match the TP output")
        linear = probe_block_linear(_torch_fn(lin), tp.irreps_out, target, checks, f"{what}.linear")
        sk = inter.skip_tp
        skip = probe_element_linear(sk, _irreps(sk.irreps_in1), _irreps(sk.irreps_out), n_elem, checks, f"{what}.skip_tp")
        if kind == "plain" and [str(i) for i in skip.irreps_in] != [str(i) for i in target]:
            raise ExtractionError(f"{what}: plain skip_tp must act on the message")
        if kind == "residual" and [str(i) for i in skip.irreps_in] != [str(i) for i in irreps_in]:
            raise ExtractionError(f"{what}: residual skip_tp must act on node features")
        _verify_reshape(inter.reshape, target, checks, f"{what}.reshape")
        sc_mod = prod.symmetric_contractions
        if [str(i) for i in _irreps(sc_mod.irreps_in)] != [str(i) for i in target]:
            raise ExtractionError(f"{what}: product input irreps differ from interaction output")
        contractions = read_contractions(sc_mod, target, n_elem, checks, f"{what}.contraction")
        pl = prod.linear
        hidden_out = _irreps(pl.irreps_out)
        product_linear = probe_block_linear(_torch_fn(pl), _irreps(pl.irreps_in), hidden_out, checks, f"{what}.product_linear")
        if kind == "residual" and [str(i) for i in skip.irreps_out] != [str(i) for i in hidden_out]:
            raise ExtractionError(f"{what}: skip_tp output irreps differ from product output")
        if getattr(prod, "use_agnostic_product", False):
            raise ExtractionError(f"{what}: agnostic product is not supported")
        layers.append(
            S.Layer(
                kind=kind,
                irreps_in=irreps_in,
                linear_up=linear_up,
                tp=tp,
                radial=radial,
                linear=linear,
                avg_num_neighbors=float(inter.avg_num_neighbors),
                skip=skip,
                target_irreps=target,
                contractions=contractions,
                product_linear=product_linear,
                use_sc=bool(prod.use_sc),
                hidden_irreps_out=hidden_out,
            )
        )

    readouts = []
    for i, ro in enumerate(model.readouts):
        what = f"readout{i}"
        if type(ro) is blocks.LinearReadoutBlock:
            l1 = probe_block_linear(_torch_fn(ro.linear), _irreps(ro.linear.irreps_in), _irreps(ro.linear.irreps_out), checks, what)
            readouts.append(S.Readout(l1))
        elif type(ro) is blocks.NonLinearReadoutBlock:
            if getattr(ro, "num_heads", 1) != 1:
                raise ExtractionError(f"{what}: multi-head readout")
            l1 = probe_block_linear(_torch_fn(ro.linear_1), _irreps(ro.linear_1.irreps_in), _irreps(ro.linear_1.irreps_out), checks, f"{what}.linear_1")
            acts = ro.non_linearity.acts
            if len(acts) != 1 or acts[0] is None:
                raise ExtractionError(f"{what}: unexpected activation layout")
            a = acts[0]
            act_name = _act_name(a.f)
            cst = 1.0 if a._is_id else float(a.cst)
            l2 = probe_block_linear(_torch_fn(ro.linear_2), _irreps(ro.linear_2.irreps_in), _irreps(ro.linear_2.irreps_out), checks, f"{what}.linear_2")
            readouts.append(S.Readout(l1, act_name, cst, l2))
            x = np.random.default_rng(6).normal(size=(5, S.irreps_dim(l1.irreps_in)))
            err = _rel(apply_readout(readouts[-1], x), _torch_fn(ro)(x))
            checks.record("max_module_error", err, f"{what} random", _MODULE_TOL)
        else:
            raise ExtractionError(f"{what}: unsupported readout {type(ro).__name__}")
    if len(readouts) != len(layers):
        raise ExtractionError("expected one readout per interaction")

    scale, shift = 1.0, 0.0
    if model_class == "ScaleShiftMACE":
        with torch.no_grad():
            vals = model.scale_shift(torch.tensor([0.0, 1.0], dtype=torch.float64), torch.zeros(2, dtype=torch.int64)).numpy()
        shift = float(vals[0])
        scale = float(vals[1] - vals[0])

    digest = hashlib.sha256()
    for p in model.state_dict().values():
        digest.update(p.detach().cpu().numpy().tobytes())
    return S.ModelSpec(
        name=name,
        model_class=model_class,
        z_table=z_table,
        e0=e0,
        r_max=r_max,
        bessel_weights=bw,
        bessel_prefactor=pref,
        cutoff_p=cutoff_p,
        cutoff_on_features=cutoff_on_features,
        sh_lmax=sh_lmax,
        sh_monomials=sh_monos,
        sh_coeffs=sh_coeffs,
        embedding=embedding,
        layers=layers,
        readouts=readouts,
        scale=scale,
        shift=shift,
        source={
            "mace_version": __import__("mace").__version__,
            "state_sha256": digest.hexdigest(),
            "checks": checks.values,
            "check_log": checks.log,
        },
    )


def _verify_reshape(reshape, irreps, checks, what):
    import torch

    K = irreps[0].mul
    if any(i.mul != K for i in irreps):
        raise ExtractionError(f"{what}: reshape needs equal multiplicities, got {irreps}")
    dim = S.irreps_dim(irreps)
    x = np.arange(dim, dtype=np.float64)[None, :]
    with torch.no_grad():
        got = reshape(torch.tensor(x)).numpy()
    expect = reshape_features(x, irreps)
    if got.shape != expect.shape or np.any(got != expect):
        raise ExtractionError(f"{what}: layout differs from [N, K, sum(2l+1)] mul_ir")
    checks.log.append(f"{what}: layout verified")


def reshape_features(x: np.ndarray, irreps) -> np.ndarray:
    """mul_ir flat ``[N, sum mul(2l+1)]`` -> ``[N, K, sum(2l+1)]``."""
    parts, off = [], 0
    for i in irreps:
        d = 2 * i.l + 1
        parts.append(x[:, off : off + i.dim].reshape(x.shape[0], i.mul, d))
        off += i.dim
    return np.concatenate(parts, axis=-1)


def apply_readout(ro: S.Readout, x: np.ndarray) -> np.ndarray:
    y = apply_block_linear(ro.linear1, x)
    if ro.linear2 is None:
        return y
    y = ro.act_scale * activation(ro.act, y)
    return apply_block_linear(ro.linear2, y)
