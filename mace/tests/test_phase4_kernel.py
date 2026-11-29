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


@pytest.mark.parametrize("name", model_params(["rand-l1-res", "mace-mp-0-small"]))
def test_session_reuses_neighbor_list(name):
    """A skin list reused along a trajectory gives the fresh-list results."""
    rust_model(name)
    from mace_codegen import systems

    atoms = systems.water_box(27, seed=9)
    sess = mace_rs.Session(name, skin=0.8)
    rm = mace_rs.Model(name)
    rng = np.random.default_rng(1)
    for _ in range(12):
        atoms.positions += rng.normal(scale=0.04, size=atoms.positions.shape)
        a, b = run(sess, atoms), run(rm, atoms)
        assert a["n_edges"] == b["n_edges"]
        assert abs(a["energy"] - b["energy"]) <= 1e-12 * abs(b["energy"])
        assert np.max(np.abs(np.array(a["forces"]) - np.array(b["forces"]))) < 1e-12
    assert sess.reuses > 0 and sess.rebuilds >= 1


@pytest.mark.parametrize("name", model_params(["rand-l0-plain", "rand-l1-res", "mace-off23-small", "mace-mp-0-medium"]))
def test_threads_agree(name):
    """Results for 1, 2 and 4 threads agree to round-off, and repeated runs
    with the same thread count are bit-identical (static partitions)."""
    rm = rust_model(name)
    from mace_codegen import systems

    atoms = systems.water_box(27, seed=10)
    ref = run(rm, atoms, threads=1)
    for th in (2, 4):
        a, b = run(rm, atoms, threads=th), run(rm, atoms, threads=th)
        assert a["energy"] == b["energy"] and a["forces"] == b["forces"]
        assert abs(a["energy"] - ref["energy"]) <= 1e-12 * abs(ref["energy"])
        fa, fr = np.array(a["forces"]), np.array(ref["forces"])
        assert np.max(np.abs(fa - fr)) <= 1e-12 * max(1.0, np.max(np.abs(fr)))


def _variant_params():
    """Generator variants compiled in: ``MODEL@tag`` (``mace-codegen generate
    --name MODEL@tag`` with optimisation flags switched off, e.g.
    ``--no-unroll``). Every flag keeps a code path alive; CI compiles
    ``@tab`` / ``@plain`` variants of random models so none of them rots."""
    names = [n for n in mace_rs.available_models() if "@" in n]
    return names or [pytest.param("none", marks=pytest.mark.skip(reason="no generator variants compiled in"))]


@pytest.mark.parametrize("name", _variant_params())
@pytest.mark.parametrize("dtype", ["float64", "float32"])
def test_generator_variant_matches_generic(name, dtype):
    rm = mace_rs.Model(name)
    e_tol, f_tol = (1e-12, 1e-12) if dtype == "float64" else (5e-6, 2e-4)
    for sys_name, atoms in systems_for(name.split("@")[0]).items():
        a, b = run(rm, atoms, dtype=dtype), run(rm, atoms, "compute_generic")
        n = len(atoms)
        if dtype == "float64":
            assert abs(a["energy"] - b["energy"]) <= e_tol * abs(b["energy"]), sys_name
        else:
            assert abs(a["energy"] - b["energy"]) / n <= e_tol, sys_name
        fa, fb = np.array(a["forces"]), np.array(b["forces"])
        assert np.max(np.abs(fa - fb)) <= f_tol * max(1.0, np.max(np.abs(fb))), sys_name
