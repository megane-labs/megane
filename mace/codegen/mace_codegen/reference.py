"""NumPy forward pass of a MACE model, using only a :class:`ModelSpec`.

This is the executable definition the Rust kernels are tested against
(Phase 1 checks it against mace-torch module by module).
"""

from __future__ import annotations

import numpy as np

from . import spec as S
from .extract import (
    activation,
    apply_block_linear,
    apply_contractions,
    apply_conv_tp,
    apply_radial_mlp,
    bessel,
    eval_spherical_harmonics,
    poly_cutoff,
    reshape_features,
)


def forward(spec: S.ModelSpec, positions, species, edge_index, shifts) -> dict:
    positions = np.asarray(positions, dtype=np.float64)
    species = np.asarray(species, dtype=np.int64)
    sender, receiver = np.asarray(edge_index[0]), np.asarray(edge_index[1])
    n = positions.shape[0]
    acts: dict[str, np.ndarray] = {}

    vec = positions[receiver] - positions[sender] + np.asarray(shifts)
    length = np.linalg.norm(vec, axis=1, keepdims=True)
    Y = eval_spherical_harmonics(spec, vec)
    acts["edge_attrs"] = Y
    radial = bessel(spec, length)
    cut = poly_cutoff(length, spec.r_max, spec.cutoff_p)
    if spec.cutoff_on_features:
        edge_feats, tp_cut = radial * cut, None
    else:
        edge_feats, tp_cut = radial, cut
    acts["edge_feats"] = edge_feats

    h = spec.embedding[species]
    acts["node_feats_0"] = h
    node_e0 = spec.e0[species]
    feats_per_layer = []
    for t, layer in enumerate(spec.layers):
        sc = None
        if layer.kind == "residual":
            sc = apply_block_linear(layer.skip, h, species)
            acts[f"l{t}.skip_tp"] = sc
            acts[f"l{t}.sc"] = sc
        hup = apply_block_linear(layer.linear_up, h)
        acts[f"l{t}.linear_up"] = hup
        w = apply_radial_mlp(layer.radial, edge_feats)
        acts[f"l{t}.tp_weights"] = w
        if tp_cut is not None:
            w = w * tp_cut
        mji = apply_conv_tp(layer.tp, hup[sender], Y, w)
        acts[f"l{t}.mji"] = mji
        msg = np.zeros((n, mji.shape[1]))
        np.add.at(msg, receiver, mji)
        lin = apply_block_linear(layer.linear, msg)
        acts[f"l{t}.linear"] = lin
        msg = lin / layer.avg_num_neighbors
        if layer.kind == "plain":
            msg = apply_block_linear(layer.skip, msg, species)
            acts[f"l{t}.skip_tp"] = msg
        A = reshape_features(msg, layer.target_irreps)
        acts[f"l{t}.inter_out"] = A
        B = apply_contractions(layer.contractions, A, species)
        acts[f"l{t}.contraction"] = B
        h = apply_block_linear(layer.product_linear, B)
        if layer.use_sc and sc is not None:
            h = h + sc
        acts[f"l{t}.node_feats"] = h
        feats_per_layer.append(h)

    node_inter = np.zeros(n)
    for i, ro in enumerate(spec.readouts):
        y = apply_block_linear(ro.linear1, feats_per_layer[i])
        if ro.linear2 is not None:
            y = apply_block_linear(ro.linear2, ro.act_scale * activation(ro.act, y))
        acts[f"readout{i}"] = y
        node_inter = node_inter + y[:, 0]
    if spec.model_class == "ScaleShiftMACE":
        node_inter = spec.scale * node_inter + spec.shift
    node_energy = node_e0 + node_inter
    energy = float(np.sum(node_e0) + np.sum(node_inter))
    return {"energy": energy, "node_energy": node_energy, "intermediates": acts}
