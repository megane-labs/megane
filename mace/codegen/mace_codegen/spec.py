"""Framework-neutral description of a trained MACE model.

A :class:`ModelSpec` holds every number the forward pass needs, in plain
NumPy float64 arrays, with all normalisation constants already folded into
the arrays they multiply. It is produced from a torch model by
:mod:`mace_codegen.extract`, consumed by the NumPy reference
(:mod:`mace_codegen.reference`) and by the Rust generator
(:mod:`mace_codegen.rustgen`). Nothing downstream imports torch.

Feature layout convention (checked against e3nn during extraction, never
assumed): a feature vector is the concatenation over irreps blocks
``(mul, l, p)`` of a ``[mul, 2l+1]`` row-major array ("mul_ir").
"""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import numpy as np

SPEC_VERSION = 1


@dataclasses.dataclass
class Irrep:
    mul: int
    l: int  # noqa: E741 - the angular momentum is called l everywhere
    p: int  # parity, +1 (even) or -1 (odd)

    @property
    def dim(self) -> int:
        return self.mul * (2 * self.l + 1)

    @property
    def ir(self) -> tuple[int, int]:
        return (self.l, self.p)

    def __str__(self) -> str:
        return f"{self.mul}x{self.l}{'e' if self.p == 1 else 'o'}"


def irreps_dim(irreps: list[Irrep]) -> int:
    return sum(i.dim for i in irreps)


def irreps_offsets(irreps: list[Irrep]) -> list[int]:
    out, off = [], 0
    for i in irreps:
        out.append(off)
        off += i.dim
    return out


@dataclasses.dataclass
class BlockLinear:
    """Equivariant linear map: ``y_b[w, m] = sum_{(a,b)} sum_u x_a[u, m] W[u, w]``.

    ``paths[k] = (a, b)`` connects input block ``a`` to output block ``b``
    (same irrep), ``weights[k]`` is ``[mul_a, mul_b]``. When ``per_element``
    is set the map depends on the atom's element and ``weights[k]`` is
    ``[n_elem, mul_a, mul_b]`` (this is how ``skip_tp`` — a tensor product
    with the one-hot element attributes — is represented).
    """

    irreps_in: list[Irrep]
    irreps_out: list[Irrep]
    paths: list[tuple[int, int]]
    weights: list[np.ndarray]
    per_element: bool = False


@dataclasses.dataclass
class TPPath:
    i_in1: int  # block of the node features
    i_in2: int  # block of the spherical harmonics
    i_out: int  # block of the (unsimplified) output
    # out[u, k] = w[u] * sum_{i,j} cg[i, j, k] x1[u, i] x2[j], all e3nn
    # normalisation (Wigner-3j, path weight, irrep normalisation) included.
    cg: np.ndarray  # [2l1+1, 2l2+1, 2l3+1]
    weight_offset: int  # w[u] = weights[weight_offset + u]


@dataclasses.dataclass
class ConvTP:
    """Channel-wise ("uvu") tensor product with per-edge weights."""

    irreps_in1: list[Irrep]
    irreps_in2: list[Irrep]
    irreps_out: list[Irrep]
    paths: list[TPPath]
    weight_numel: int


@dataclasses.dataclass
class RadialMLP:
    """``x -> act(x W_0) -> ... -> x W_last``.

    ``weights[i]`` already includes e3nn's ``1/sqrt(fan_in)`` factor.
    ``act_scale`` is the normalize2mom constant: hidden layers apply
    ``act_scale * act(x W_i)``.
    """

    weights: list[np.ndarray]
    act: str  # "silu"
    act_scale: float


@dataclasses.dataclass
class Contraction:
    """One output irrep of the symmetric contraction (MACE eq. 10-11).

    ``u[nu-1]`` has shape ``[2L+1, n_ell, ..., n_ell (nu times), n_params]``
    and ``w[nu-1]`` has shape ``[n_elem, n_params, n_feat]``:

        B[b, c, M] = sum_nu sum_k w_nu[e_b, k, c]
                     sum_{i_1..i_nu} U_nu[M, i_1, .., i_nu, k] prod_j A[b, c, i_j]
    """

    l: int  # noqa: E741
    p: int
    correlation: int
    u: list[np.ndarray]
    w: list[np.ndarray]


@dataclasses.dataclass
class Readout:
    """Linear readout (``w2 is None``) or ``w2 . act_scale*act(w1 . x)``.

    Weights act on the scalar block only (all other blocks have no path).
    """

    linear1: BlockLinear
    act: str | None = None
    act_scale: float = 1.0
    linear2: BlockLinear | None = None


@dataclasses.dataclass
class Layer:
    kind: str  # "residual" | "plain" (first-block variants of RealAgnostic*)
    irreps_in: list[Irrep]  # node features entering the block
    linear_up: BlockLinear
    tp: ConvTP
    radial: RadialMLP
    linear: BlockLinear  # irreps_mid -> target_irreps
    avg_num_neighbors: float
    skip: BlockLinear  # per-element; on node feats (residual) or message (plain)
    target_irreps: list[Irrep]  # reshaped to [N, K, sum(2l+1)] before product
    contractions: list[Contraction]  # one per irrep of hidden_irreps_out
    product_linear: BlockLinear
    use_sc: bool
    hidden_irreps_out: list[Irrep]


@dataclasses.dataclass
class ModelSpec:
    name: str
    model_class: str  # "ScaleShiftMACE" | "MACE"
    z_table: list[int]
    e0: np.ndarray  # [n_elem]
    r_max: float
    bessel_weights: np.ndarray  # [n_bessel]
    bessel_prefactor: float
    cutoff_p: int
    # mace-torch "apply_cutoff": True multiplies the Bessel features by the
    # envelope; False leaves them bare and multiplies the TP weights instead.
    cutoff_on_features: bool
    sh_lmax: int
    # For each l: monomial exponents [n_mono, 3] and coefficients
    # [2l+1, n_mono]; Y_lm(r) = sum_k c[m, k] x^a y^b z^c of r/|r|.
    sh_monomials: list[np.ndarray]
    sh_coeffs: list[np.ndarray]
    embedding: np.ndarray  # [n_elem, K]
    layers: list[Layer]
    readouts: list[Readout]
    scale: float = 1.0
    shift: float = 0.0
    source: dict[str, Any] = dataclasses.field(default_factory=dict)

    @property
    def n_elem(self) -> int:
        return len(self.z_table)


# ---------------------------------------------------------------------------
# Serialisation: one .npz with every array + a JSON tree for the rest.

_CLASSES = {
    c.__name__: c
    for c in (
        Irrep,
        BlockLinear,
        TPPath,
        ConvTP,
        RadialMLP,
        Contraction,
        Readout,
        Layer,
        ModelSpec,
    )
}


def _to_tree(obj: Any, arrays: dict[str, np.ndarray], path: str) -> Any:
    if isinstance(obj, np.ndarray):
        key = f"a{len(arrays)}"
        arrays[key] = obj
        return {"__array__": key}
    if dataclasses.is_dataclass(obj):
        return {
            "__class__": type(obj).__name__,
            **{
                f.name: _to_tree(getattr(obj, f.name), arrays, f"{path}.{f.name}")
                for f in dataclasses.fields(obj)
            },
        }
    if isinstance(obj, (list, tuple)):
        return [_to_tree(v, arrays, f"{path}[{i}]") for i, v in enumerate(obj)]
    if isinstance(obj, dict):
        return {k: _to_tree(v, arrays, f"{path}.{k}") for k, v in obj.items()}
    if isinstance(obj, (np.floating, np.integer)):
        return obj.item()
    return obj


def _from_tree(tree: Any, arrays) -> Any:
    if isinstance(tree, dict):
        if "__array__" in tree:
            return np.array(arrays[tree["__array__"]])
        if "__class__" in tree:
            cls = _CLASSES[tree["__class__"]]
            kwargs = {k: _from_tree(v, arrays) for k, v in tree.items() if k != "__class__"}
            if cls is TPPath or cls is BlockLinear:
                if "paths" in kwargs and cls is BlockLinear:
                    kwargs["paths"] = [tuple(p) for p in kwargs["paths"]]
            return cls(**kwargs)
        return {k: _from_tree(v, arrays) for k, v in tree.items()}
    if isinstance(tree, list):
        return [_from_tree(v, arrays) for v in tree]
    return tree


def save_spec(spec: ModelSpec, path: str | Path) -> None:
    arrays: dict[str, np.ndarray] = {}
    tree = _to_tree(spec, arrays, "spec")
    meta = json.dumps({"version": SPEC_VERSION, "tree": tree})
    np.savez_compressed(path, __meta__=np.frombuffer(meta.encode(), dtype=np.uint8), **arrays)


def load_spec(path: str | Path) -> ModelSpec:
    with np.load(path) as data:
        meta = json.loads(bytes(data["__meta__"]).decode())
        if meta["version"] != SPEC_VERSION:
            raise ValueError(f"spec version {meta['version']} != {SPEC_VERSION}")
        return _from_tree(meta["tree"], data)
