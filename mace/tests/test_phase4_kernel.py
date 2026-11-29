"""Phase 4: the specialised generated kernels give the same energies and
forces as mace-torch (same gates as Phases 2-3) and as the generic engine."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import load_torch_model, model_params, systems_for

mace_rs = pytest.importorskip("mace_rs")
pytestmark = pytest.mark.rust


def rust_model(name):
    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled into mace_rs")
    return mace_rs.Model(name)


def run(rm, atoms, method="compute", **kw):
    return getattr(rm, method)(
        np.ascontiguousarray(atoms.positions),
        atoms.numbers.tolist(),
        np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
        [bool(x) for x in atoms.pbc],
        forces=True,
        **kw,
    )


@pytest.mark.parametrize("name", model_params())
def test_kernel_matches_torch(name):
    from mace_codegen.torchref import build_graph, run_torch

    model = load_torch_model(name)
    rm = rust_model(name)
    for sys_name, atoms in systems_for(name).items():
        out_t, _ = run_torch(model, atoms, build_graph(atoms, rm.r_max), capture=False)
        out = run(rm, atoms)
        assert abs(out["energy"] - out_t["energy"]) / abs(out_t["energy"]) < 1e-10, sys_name
        f = np.array(out["forces"]).reshape(-1, 3)
        assert np.max(np.abs(f - out_t["forces"])) < 1e-8, sys_name
        assert np.max(np.abs(np.array(out["node_energy"]) - out_t["node_energy"])) < 1e-10 * np.max(np.abs(out_t["node_energy"]))


@pytest.mark.parametrize("name", model_params())
def test_kernel_matches_generic(name):
    rm = rust_model(name)
    for sys_name, atoms in systems_for(name).items():
        a, b = run(rm, atoms), run(rm, atoms, "compute_generic")
        assert abs(a["energy"] - b["energy"]) <= 1e-12 * abs(b["energy"]), sys_name
        fa, fb = np.array(a["forces"]), np.array(b["forces"])
        assert np.max(np.abs(fa - fb)) <= 1e-12 * max(1.0, np.max(np.abs(fb))), sys_name
