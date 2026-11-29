"""Phase 4, S7: f32 kernels. The precision loss is measured and reported in
docs/phase4-optimizations.md (scripts/report_f32.py); these tests guard it
with ~10x headroom over the worst case measured on the test systems."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import load_torch_model, model_params, systems_for

mace_rs = pytest.importorskip("mace_rs")
pytestmark = pytest.mark.rust

E_PER_ATOM_TOL = 5e-6  # eV / atom   (measured worst: 4.9e-7)
F_ABS_TOL = 2e-4  # eV / A       (measured worst: 2.1e-5)


def run(rm, atoms, dtype, threads=1):
    return rm.compute(
        np.ascontiguousarray(atoms.positions),
        atoms.numbers.tolist(),
        np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
        [bool(x) for x in atoms.pbc],
        forces=True,
        threads=threads,
        dtype=dtype,
    )


@pytest.mark.parametrize("name", model_params())
def test_f32_close_to_torch_f64(name):
    from mace_codegen.torchref import build_graph, run_torch

    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled in")
    rm = mace_rs.Model(name)
    model = load_torch_model(name)
    for sys_name, atoms in systems_for(name).items():
        out_t, _ = run_torch(model, atoms, build_graph(atoms, rm.r_max), capture=False)
        b = run(rm, atoms, "float32")
        assert abs(b["energy"] - out_t["energy"]) / len(atoms) < E_PER_ATOM_TOL, sys_name
        fb = np.array(b["forces"]).reshape(-1, 3)
        assert np.max(np.abs(fb - out_t["forces"])) < F_ABS_TOL, sys_name


@pytest.mark.parametrize("name", model_params(["rand-l1-res", "mace-mp-0-small"]))
def test_f32_threads_and_dtype_argument(name):
    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled in")
    rm = mace_rs.Model(name)
    from mace_codegen import systems

    atoms = systems.water_box(27, seed=12)
    a, b = run(rm, atoms, "float32", 1), run(rm, atoms, "float32", 4)
    assert abs(a["energy"] - b["energy"]) / len(atoms) < 1e-6
    with pytest.raises(ValueError):
        run(rm, atoms, "float16")
