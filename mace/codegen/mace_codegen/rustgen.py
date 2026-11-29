"""Emit a Rust module (``model.rs`` + ``weights.bin``) from a ModelSpec.

``model.rs`` holds every shape, path table and offset as ``static`` data
(``mace_runtime::desc`` types) and is pulled into the runtime crate with
``include!`` by its build script. Large dense weights go into
``weights.bin`` (little-endian f64, read through ``include_bytes!``): as
source literals the 4.7 M parameters of MACE-MP-0 medium would be ~120 MB
of Rust and take minutes to compile.
"""

from __future__ import annotations

import hashlib
import os
import json
from pathlib import Path

import numpy as np

from . import spec as S


class Blob:
    def __init__(self):
        self.parts: list[np.ndarray] = []
        self.size = 0
        self._by_id: dict[int, tuple[int, np.ndarray]] = {}
        self.flushed_subnormals = 0

    def add(self, arr: np.ndarray) -> int:
        a = np.ascontiguousarray(arr, dtype="<f8").ravel().copy()
        # Some checkpoints (MACE-MP-0 small) contain subnormal float64
        # weights (down to ~6e-320). Their contribution is ~1e-308 relative
        # to O(1) sums, i.e. invisible in double precision, but every FMA
        # that touches one takes a microcode assist on x86 (measured: the
        # layer-1 linear of MACE-MP-0 small ran 200x slower). Flush them.
        sub = (a != 0.0) & (np.abs(a) < np.finfo(np.float64).tiny)
        if os.environ.get("MACE_CODEGEN_KEEP_SUBNORMALS"):  # for the A/B measurement only
            sub[:] = False
        self.flushed_subnormals += int(sub.sum())
        a[sub] = 0.0
        off = self.size
        self.parts.append(a)
        self.size += a.size
        self._by_id[id(arr)] = (off, arr)  # keep arr alive so ids stay unique
        return off

    def offset_of(self, arr: np.ndarray) -> int:
        return self._by_id[id(arr)][0]

    def bytes(self) -> bytes:
        return b"".join(p.tobytes() for p in self.parts)


def f64(x: float) -> str:
    x = float(x)
    if not np.isfinite(x):
        raise ValueError(f"non-finite constant {x}")
    r = repr(x)
    if "e" not in r and "." not in r:
        r += ".0"
    return f"{r}_f64"


def _irreps(irreps: list[S.Irrep]) -> str:
    return "&[" + ", ".join(f"Irrep {{ mul: {i.mul}, l: {i.l}, p: {i.p} }}" for i in irreps) + "]"


def _usizes(xs) -> str:
    return "&[" + ", ".join(str(int(x)) for x in xs) + "]"


def _block_linear(lin: S.BlockLinear, blob: Blob) -> str:
    paths = []
    for (a, b), W in zip(lin.paths, lin.weights):
        paths.append(f"LinPath {{ a: {a}, b: {b}, w_off: {blob.add(W)} }}")
    return (
        "BlockLinear { "
        f"irreps_in: {_irreps(lin.irreps_in)}, irreps_out: {_irreps(lin.irreps_out)}, "
        f"paths: &[{', '.join(paths)}], per_element: {str(lin.per_element).lower()} }}"
    )


def _conv_tp(tp: S.ConvTP, blob: Blob) -> str:
    paths = [
        f"TpPath {{ i1: {p.i_in1}, i2: {p.i_in2}, io: {p.i_out}, cg_off: {blob.add(p.cg)}, w_off: {p.weight_offset} }}"
        for p in tp.paths
    ]
    return (
        "ConvTp { "
        f"irreps_in1: {_irreps(tp.irreps_in1)}, irreps_in2: {_irreps(tp.irreps_in2)}, "
        f"irreps_out: {_irreps(tp.irreps_out)}, paths: &[{', '.join(paths)}], weight_numel: {tp.weight_numel} }}"
    )


def _mlp(m: S.RadialMLP, blob: Blob) -> str:
    if m.act != "silu":
        raise ValueError(m.act)
    dims = [m.weights[0].shape[0]] + [w.shape[1] for w in m.weights]
    offs = [blob.add(w) for w in m.weights]
    return f"Mlp {{ dims: {_usizes(dims)}, w_off: {_usizes(offs)}, act_scale: {f64(m.act_scale)} }}"


def _contraction(c: S.Contraction, blob: Blob) -> str:
    n_params = [u.shape[-1] for u in c.u]
    u_off = [blob.add(u) for u in c.u]
    w_off = [blob.add(w) for w in c.w]
    return (
        f"Contraction {{ l: {c.l}, correlation: {c.correlation}, n_params: {_usizes(n_params)}, "
        f"u_off: {_usizes(u_off)}, w_off: {_usizes(w_off)} }}"
    )


def _readout(ro: S.Readout, blob: Blob) -> str:
    l2 = "None" if ro.linear2 is None else f"Some({_block_linear(ro.linear2, blob)})"
    if ro.linear2 is not None and ro.act != "silu":
        raise ValueError(ro.act)
    return f"Readout {{ linear1: {_block_linear(ro.linear1, blob)}, act_scale: {f64(ro.act_scale)}, linear2: {l2} }}"


def _layer(layer: S.Layer, blob: Blob) -> str:
    n_ell = sum(2 * i.l + 1 for i in layer.target_irreps)
    cons = ", ".join(_contraction(c, blob) for c in layer.contractions)
    return (
        "Layer {\n"
        f"        residual: {str(layer.kind == 'residual').lower()},\n"
        f"        irreps_in: {_irreps(layer.irreps_in)},\n"
        f"        linear_up: {_block_linear(layer.linear_up, blob)},\n"
        f"        tp: {_conv_tp(layer.tp, blob)},\n"
        f"        radial: {_mlp(layer.radial, blob)},\n"
        f"        linear: {_block_linear(layer.linear, blob)},\n"
        f"        avg_num_neighbors: {f64(layer.avg_num_neighbors)},\n"
        f"        skip: {_block_linear(layer.skip, blob)},\n"
        f"        target_irreps: {_irreps(layer.target_irreps)},\n"
        f"        n_ell: {n_ell},\n"
        f"        contractions: &[{cons}],\n"
        f"        product_linear: {_block_linear(layer.product_linear, blob)},\n"
        f"        use_sc: {str(layer.use_sc).lower()},\n"
        f"        hidden_out: {_irreps(layer.hidden_irreps_out)},\n"
        "    }"
    )


def kernel_offsets(spec: S.ModelSpec, blob: Blob) -> dict:
    o = blob.offset_of
    return {
        "e0": o(spec.e0),
        "bessel": o(spec.bessel_weights),
        "embedding": o(spec.embedding),
        "skip": [[o(w) for w in layer.skip.weights] for layer in spec.layers],
        "linear_up": [[o(w) for w in layer.linear_up.weights] for layer in spec.layers],
        "linear": [[o(w) for w in layer.linear.weights] for layer in spec.layers],
        "product_linear": [[o(w) for w in layer.product_linear.weights] for layer in spec.layers],
        "radial": [[o(w) for w in layer.radial.weights] for layer in spec.layers],
        "contraction_w": [[[o(w) for w in c.w] for c in layer.contractions] for layer in spec.layers],
        "readout1": [[o(w) for w in ro.linear1.weights] for ro in spec.readouts],
        "readout2": [[o(w) for w in ro.linear2.weights] if ro.linear2 is not None else [] for ro in spec.readouts],
    }


def generate(spec: S.ModelSpec, out_dir: str | Path, const_dims: bool = True, unroll: bool = True, fuse_last: bool = True, elem_fact: bool = True) -> Path:
    """Write ``<out_dir>/{model.rs,kernel.rs,weights.bin}``; returns the directory."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    blob = Blob()
    e0_off = blob.add(spec.e0)
    bessel_off = blob.add(spec.bessel_weights)
    emb_off = blob.add(spec.embedding)
    sh_terms = []
    off = 0
    for l, (mono, coef) in enumerate(zip(spec.sh_monomials, spec.sh_coeffs)):  # noqa: E741
        for m in range(2 * l + 1):
            for k in range(mono.shape[0]):
                if coef[m, k] != 0.0:
                    a, b, c = (int(x) for x in mono[k])
                    sh_terms.append(f"ShTerm {{ comp: {off + m}, coef: {f64(coef[m, k])}, pow: [{a}, {b}, {c}] }}")
        off += 2 * l + 1
    layers = ",\n    ".join(_layer(layer, blob) for layer in spec.layers)
    readouts = ",\n    ".join(_readout(ro, blob) for ro in spec.readouts)
    data = blob.bytes()
    src = f"""// @generated by mace-codegen from model `{spec.name}`. Do not edit.
// source state sha256: {spec.source.get("state_sha256", "")}
// weight blob sha256:  {hashlib.sha256(data).hexdigest()}
// subnormal weights flushed to zero: {blob.flushed_subnormals}
use crate::desc::*;

pub const N_WEIGHTS: usize = {blob.size};

static BLOB: &Aligned<[u8]> = &Aligned {{ bytes: *include_bytes!("weights.bin") }};

pub fn weights() -> &'static [f64] {{
    weights_from_bytes(&BLOB.bytes, N_WEIGHTS)
}}

pub static MODEL: ModelDesc = ModelDesc {{
    name: {json.dumps(spec.name)},
    scale_shift: {str(spec.model_class == "ScaleShiftMACE").lower()},
    z_table: &[{", ".join(str(z) for z in spec.z_table)}],
    e0_off: {e0_off},
    r_max: {f64(spec.r_max)},
    n_bessel: {spec.bessel_weights.size},
    bessel_off: {bessel_off},
    bessel_prefactor: {f64(spec.bessel_prefactor)},
    cutoff_p: {spec.cutoff_p},
    cutoff_on_features: {str(spec.cutoff_on_features).lower()},
    sh_lmax: {spec.sh_lmax},
    sh_terms: &[
        {(","+chr(10)+"        ").join(sh_terms)}
    ],
    n_feat0: {spec.embedding.shape[1]},
    embedding_off: {emb_off},
    layers: &[
    {layers}
    ],
    readouts: &[
    {readouts}
    ],
    scale: {f64(spec.scale)},
    shift: {f64(spec.shift)},
    n_weights: N_WEIGHTS,
    source_sha256: {json.dumps(spec.source.get("state_sha256", ""))},
}};
"""
    from .kernelgen import KernelGen

    kernel = KernelGen(spec, kernel_offsets(spec, blob), const_dims=const_dims, unroll=unroll, fuse_last=fuse_last, elem_fact=elem_fact).generate()
    (out / "weights.bin").write_bytes(data)
    (out / "model.rs").write_text(src)
    (out / "kernel.rs").write_text(kernel)
    return out
