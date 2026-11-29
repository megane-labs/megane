"""Run a mace-torch model on an explicit graph and capture its intermediates.

The graph (edge_index, shifts) is built once by :func:`build_graph` with
mace-torch's own neighbour search and fed unchanged to torch, the NumPy
reference and the Rust kernels, so every comparison sees identical edges.
"""

from __future__ import annotations

from typing import Any

import numpy as np


def load_model(path):
    import torch

    model = torch.load(path, map_location="cpu", weights_only=False)
    return model.double().eval()


def build_graph(atoms, r_max: float):
    """Edges exactly as mace-torch builds them (matscipy, self-edges removed)."""
    from mace.data.neighborhood import get_neighborhood

    pbc = tuple(bool(x) for x in atoms.pbc)
    cell = np.array(atoms.cell.array, dtype=float)
    edge_index, shifts, unit_shifts, cell_out = get_neighborhood(
        positions=atoms.positions, cutoff=r_max, pbc=pbc, cell=cell
    )
    return {
        "edge_index": edge_index.astype(np.int64),
        "shifts": shifts,
        "unit_shifts": unit_shifts,
        "cell": cell_out,
    }


def species_index(model, numbers) -> np.ndarray:
    z = model.atomic_numbers.tolist()
    lut = {int(v): i for i, v in enumerate(z)}
    try:
        return np.array([lut[int(n)] for n in numbers], dtype=np.int64)
    except KeyError as exc:  # pragma: no cover - error path
        raise ValueError(f"element {exc} not supported by the model ({z})") from exc


def make_data(model, atoms, graph) -> dict[str, Any]:
    import torch

    n = len(atoms)
    species = species_index(model, atoms.numbers)
    n_elem = len(model.atomic_numbers)
    node_attrs = np.zeros((n, n_elem))
    node_attrs[np.arange(n), species] = 1.0
    t = lambda a, dt=torch.float64: torch.tensor(np.asarray(a), dtype=dt)  # noqa: E731
    return {
        "positions": t(atoms.positions),
        "node_attrs": t(node_attrs),
        "edge_index": t(graph["edge_index"], torch.int64),
        "shifts": t(graph["shifts"]),
        "unit_shifts": t(graph["unit_shifts"]),
        "cell": t(graph["cell"]).reshape(1, 3, 3),
        "batch": torch.zeros(n, dtype=torch.int64),
        "ptr": torch.tensor([0, n], dtype=torch.int64),
        "weight": torch.ones(1, dtype=torch.float64),
    }


def _np(x):
    return None if x is None else x.detach().cpu().numpy().copy()


def run_torch(model, atoms, graph, capture: bool = True, compute_force: bool = True):
    """Forward (+ autograd forces) with forward hooks on every sub-module.

    Returns ``(outputs, intermediates)``; intermediate keys match
    :func:`mace_codegen.reference.forward`.
    """
    import torch

    acts: dict[str, np.ndarray] = {}
    handles = []

    def hook(name, index=None):
        def fn(_module, _inputs, output):
            out = output if index is None else output[index]
            if out is not None:
                acts[name] = _np(out)

        return fn

    if capture:
        reg = lambda mod, name, index=None: handles.append(  # noqa: E731
            mod.register_forward_hook(hook(name, index))
        )
        reg(model.node_embedding, "node_feats_0")
        reg(model.spherical_harmonics, "edge_attrs")
        reg(model.radial_embedding, "edge_feats", 0)
        for i, (inter, prod) in enumerate(zip(model.interactions, model.products)):
            reg(inter.linear_up, f"l{i}.linear_up")
            reg(inter.conv_tp_weights, f"l{i}.tp_weights")
            reg(inter.conv_tp, f"l{i}.mji")
            reg(inter.linear, f"l{i}.linear")
            reg(inter.skip_tp, f"l{i}.skip_tp")
            reg(inter, f"l{i}.inter_out", 0)
            reg(inter, f"l{i}.sc", 1)
            reg(prod.symmetric_contractions, f"l{i}.contraction")
            reg(prod, f"l{i}.node_feats")
        for i, readout in enumerate(model.readouts):
            reg(readout, f"readout{i}")
    try:
        data = make_data(model, atoms, graph)
        out = model(data, compute_force=compute_force, training=False)
    finally:
        for h in handles:
            h.remove()
    outputs = {
        "energy": float(out["energy"].detach()[0]),
        "node_energy": _np(out["node_energy"]),
        "forces": _np(out["forces"]) if compute_force else None,
    }
    return outputs, acts
