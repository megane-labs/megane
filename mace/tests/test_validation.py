"""Physical validation of the Rust kernels (run in CI):

* energies are invariant and forces covariant under random rotations and
  translations (cell rotated with the atoms for periodic systems), and
  invariant under a permutation of the atoms;
* a short NVE run through the ASE calculator conserves energy.
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import model_params, systems_for

mace_rs = pytest.importorskip("mace_rs")
pytestmark = pytest.mark.rust


def rust_model(name):
    if name not in mace_rs.available_models():
        pytest.skip(f"{name} not compiled into mace_rs")
    return mace_rs.Model(name)


def run(rm, atoms, dtype="float64"):
    out = rm.compute(
        np.ascontiguousarray(atoms.positions),
        atoms.numbers.tolist(),
        np.asarray(atoms.cell.array, dtype=float).ravel().tolist(),
        [bool(x) for x in atoms.pbc],
        forces=True,
        threads=2,
        dtype=dtype,
    )
    return out["energy"], np.array(out["forces"]).reshape(-1, 3)


def random_rotation(rng):
    q, r = np.linalg.qr(rng.normal(size=(3, 3)))
    q = q @ np.diag(np.sign(np.diag(r)))
    if np.linalg.det(q) < 0:
        q[:, 0] = -q[:, 0]
    return q


@pytest.mark.parametrize("dtype", ["float64", "float32"])
@pytest.mark.parametrize("name", model_params(["rand-l1-res", "rand-l0-plain", "mace-off23-small", "mace-mp-0-small"]))
def test_rotation_translation_invariance(name, dtype):
    rm = rust_model(name)
    rng = np.random.default_rng(42)
    e_tol, f_tol = (1e-12, 1e-10) if dtype == "float64" else (1e-6, 2e-4)
    for sys_name, atoms in systems_for(name).items():
        e0, f0 = run(rm, atoms, dtype)
        for _ in range(3):
            R = random_rotation(rng)
            t = rng.normal(size=3) * 3.0
            b = atoms.copy()
            b.positions = atoms.positions @ R.T + t
            if any(atoms.pbc):
                b.cell = atoms.cell.array @ R.T
            e1, f1 = run(rm, b, dtype)
            assert abs(e1 - e0) <= e_tol * max(1.0, abs(e0)), (sys_name, e0, e1)
            assert np.max(np.abs(f1 - f0 @ R.T)) <= f_tol * max(1.0, np.abs(f0).max()), sys_name


@pytest.mark.parametrize("name", model_params(["rand-l1-plain", "mace-mp-0-medium"]))
def test_permutation_invariance(name):
    rm = rust_model(name)
    rng = np.random.default_rng(3)
    for sys_name, atoms in systems_for(name).items():
        e0, f0 = run(rm, atoms)
        perm = rng.permutation(len(atoms))
        e1, f1 = run(rm, atoms[perm])
        assert abs(e1 - e0) <= 1e-12 * max(1.0, abs(e0)), sys_name
        assert np.max(np.abs(f1 - f0[perm])) <= 1e-10 * max(1.0, np.abs(f0).max()), sys_name


def nve_run(model, dtype, steps=400, dt_fs=0.5, seed=0):
    from ase import units
    from ase.md.velocitydistribution import MaxwellBoltzmannDistribution, Stationary
    from ase.md.verlet import VelocityVerlet
    from mace_codegen import systems
    from mace_rs.calculator import MaceRsCalculator

    atoms = systems.water_box(32, seed=seed)
    atoms.calc = MaceRsCalculator(model, threads=0, dtype=dtype)
    MaxwellBoltzmannDistribution(atoms, temperature_K=300, rng=np.random.default_rng(seed))
    Stationary(atoms)
    dyn = VelocityVerlet(atoms, timestep=dt_fs * units.fs)
    etot = []
    dyn.attach(lambda: etot.append(atoms.get_total_energy()), interval=1)
    dyn.run(steps)
    etot = np.array(etot)
    n = len(atoms)
    t_ps = np.arange(len(etot)) * dt_fs * 1e-3
    slope = np.polyfit(t_ps, etot, 1)[0]  # eV / ps
    return {
        "fluct_per_atom": float((etot.max() - etot.min()) / n),
        "drift_per_atom_per_ps": float(slope / n),
        "steps": steps,
        "rebuilds": atoms.calc.session.rebuilds,
    }


@pytest.mark.slow
@pytest.mark.parametrize("dtype", ["float64", "float32"])
# Physical models only: an untrained random model has no stable minimum, its
# "water" flies apart (measured: 150 list rebuilds in 400 steps).
@pytest.mark.parametrize("name", model_params(["mace-off23-small", "mace-mp-0-small"]))
def test_nve_conserves_energy(name, dtype):
    rust_model(name)
    r = nve_run(name, dtype)
    # 0.2 ps of 300 K water at 0.5 fs: the total energy must neither wander
    # nor drift (measured 0.6-1.3 meV/atom and < 0.7 meV/atom/ps, see docs/validation.md).
    assert r["fluct_per_atom"] < 5e-3, r
    assert abs(r["drift_per_atom_per_ps"]) < 5e-3, r
