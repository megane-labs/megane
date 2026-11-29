"""Phase 3: forces from the hand-written backward pass match mace-torch's
autograd forces to 1e-8 eV/A and agree with finite differences."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import load_torch_model, model_params, systems_for

mace_rs = pytest.importorskip("mace_rs")
pytestmark = pytest.mark.rust

FORCE_TOL = 1e-8  # eV/A, max abs error


def rust_model(name):
    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled into mace_rs")
    return mace_rs.Model(name)


def rust_compute(rm, atoms, forces=True, method="compute_generic"):
    return getattr(rm, method)(
        np.ascontiguousarray(atoms.positions),
        atoms.numbers.tolist(),
        np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
        [bool(x) for x in atoms.pbc],
        forces=forces,
    )


@pytest.mark.parametrize("name", model_params())
def test_forces_match_torch(name):
    from mace_codegen.torchref import build_graph, run_torch

    model = load_torch_model(name)
    rm = rust_model(name)
    for sys_name, atoms in systems_for(name).items():
        g = build_graph(atoms, rm.r_max)
        out_t, _ = run_torch(model, atoms, g, capture=False, compute_force=True)
        out = rust_compute(rm, atoms)
        f = np.array(out["forces"]).reshape(-1, 3)
        err = np.max(np.abs(f - out_t["forces"]))
        assert err < FORCE_TOL, (sys_name, err, np.max(np.abs(out_t["forces"])))
        assert abs(out["energy"] - out_t["energy"]) / abs(out_t["energy"]) < 1e-10


def finite_difference(rm, atoms, idx, h=1e-3):
    """4-point central difference of the interaction energy (E0 excluded so
    that round-off of the large constant does not swamp the difference)."""
    grads = []
    for i, c in idx:
        vals = []
        for step in (2, 1, -1, -2):
            a = atoms.copy()
            a.positions[i, c] += step * h
            vals.append(rust_compute(rm, a, forces=False)["interaction_energy"])
        e2, e1, em1, em2 = vals
        grads.append((8 * (e1 - em1) - (e2 - em2)) / (12 * h))
    return -np.array(grads)


@pytest.mark.parametrize("name", model_params(["rand-l0-plain", "rand-l1-res", "rand-l1-res-p6", "mace-off23-small", "mace-mp-0-medium"]))
def test_forces_match_finite_differences(name):
    rm = rust_model(name)
    rng = np.random.default_rng(0)
    for sys_name, atoms in systems_for(name).items():
        n = len(atoms)
        idx = [(int(i), int(c)) for i, c in zip(rng.integers(0, n, 6), rng.integers(0, 3, 6))]
        f = np.array(rust_compute(rm, atoms)["forces"]).reshape(-1, 3)
        fd = finite_difference(rm, atoms, idx)
        an = np.array([f[i, c] for i, c in idx])
        # h=1e-3 with a 4-point stencil: truncation O(h^4) ~ 1e-10..1e-8
        assert np.max(np.abs(an - fd)) < 1e-6 * max(1.0, np.max(np.abs(an))), (sys_name, an, fd)


@pytest.mark.parametrize("name", model_params(["rand-l1-plain", "mace-mp-0-small"]))
def test_forces_sum_to_zero(name):
    """Translation invariance: the net force vanishes."""
    rm = rust_model(name)
    for atoms in systems_for(name).values():
        f = np.array(rust_compute(rm, atoms)["forces"]).reshape(-1, 3)
        assert np.max(np.abs(f.sum(axis=0))) < 1e-10 * max(1.0, np.abs(f).max() * len(atoms))
