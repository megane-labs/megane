"""Phase 2: Rust (f64) energies match mace-torch to 1e-10 relative, and the
Rust neighbour list produces exactly mace-torch's edge set."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import load_torch_model, model_params, systems_for

mace_rs = pytest.importorskip("mace_rs")
pytestmark = pytest.mark.rust

REL_TOL = 1e-10


def rust_model(name):
    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled into mace_rs (run mace-codegen test-models)")
    return mace_rs.Model(name)


def edge_set(sender, receiver, unit_shifts):
    us = np.asarray(unit_shifts, dtype=np.int64).reshape(-1, 3)
    return sorted(zip(np.asarray(sender).tolist(), np.asarray(receiver).tolist(), map(tuple, us.tolist())))


def _systems():
    from mace_codegen import systems

    out = {
        "molecule": systems.random_molecule(30, seed=11),
        "water": systems.water_box(8, seed=4),
        "water27": systems.water_box(27, seed=5),
        "triclinic": systems.triclinic_crystal(seed=5),
        "srtio3": systems.srtio3((2, 2, 2), rattle=0.05, seed=6),
    }
    slab = systems.srtio3((2, 2, 3), rattle=0.05, seed=7)
    slab.pbc = (True, True, False)
    slab.positions += np.array([0.3, -0.2, 7.0])  # outside the cell along z
    out["slab"] = slab
    wire = systems.water_box(8, seed=8)
    wire.pbc = (False, True, False)
    out["wire"] = wire
    return out


@pytest.mark.parametrize("cutoff", [4.5, 6.0])
def test_neighbor_list_matches_mace(cutoff):
    from mace_codegen.torchref import build_graph

    for name, atoms in _systems().items():
        g = build_graph(atoms, cutoff)
        ref = edge_set(g["edge_index"][0], g["edge_index"][1], g["unit_shifts"])
        s, r, us = mace_rs.neighbor_list(
            np.ascontiguousarray(atoms.positions),
            np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
            [bool(x) for x in atoms.pbc],
            cutoff,
        )
        got = edge_set(s, r, us)
        assert len(got) == len(ref), name
        assert got == ref, name


@pytest.mark.parametrize("name", model_params())
def test_generic_energy_matches_torch(name):
    from mace_codegen.torchref import build_graph, run_torch, species_index

    model = load_torch_model(name)
    rm = rust_model(name)
    assert rm.z_table == model.atomic_numbers.tolist()
    for sys_name, atoms in systems_for(name).items():
        g = build_graph(atoms, rm.r_max)
        out_t, _ = run_torch(model, atoms, g, capture=False, compute_force=False)
        e, node_e = rm.energy_graph(
            np.ascontiguousarray(atoms.positions),
            species_index(model, atoms.numbers).tolist(),
            g["edge_index"][0].tolist(),
            g["edge_index"][1].tolist(),
            np.ascontiguousarray(g["shifts"]),
        )
        rel = abs(e - out_t["energy"]) / abs(out_t["energy"])
        assert rel < REL_TOL, (sys_name, e, out_t["energy"], rel)
        node_err = np.max(np.abs(np.array(node_e) - out_t["node_energy"])) / np.max(np.abs(out_t["node_energy"]))
        assert node_err < REL_TOL, (sys_name, node_err)


@pytest.mark.parametrize("name", model_params(["rand-l1-res", "mace-off23-small", "mace-mp-0-small"]))
def test_end_to_end_energy(name):
    """Rust neighbour list + Rust energy vs mace-torch's own pipeline."""
    from mace_codegen.torchref import build_graph, run_torch

    model = load_torch_model(name)
    rm = rust_model(name)
    for sys_name, atoms in systems_for(name).items():
        g = build_graph(atoms, rm.r_max)
        out_t, _ = run_torch(model, atoms, g, capture=False, compute_force=False)
        out = rm.compute_generic(
            np.ascontiguousarray(atoms.positions),
            atoms.numbers.tolist(),
            np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
            [bool(x) for x in atoms.pbc],
            forces=False,
        )
        e, n_edges = out["energy"], out["n_edges"]
        assert n_edges == g["edge_index"].shape[1], sys_name
        assert abs(e - out_t["energy"]) / abs(out_t["energy"]) < REL_TOL, sys_name
