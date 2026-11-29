"""Print Phase 3 force errors (Rust generic engine vs mace-torch, and vs finite differences)."""

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "codegen")]

import mace_rs  # noqa: E402
from conftest import load_torch_model, systems_for  # noqa: E402
from mace_codegen.torchref import build_graph, run_torch  # noqa: E402
from test_phase3_forces import finite_difference, rust_compute  # noqa: E402

method = "compute_generic"
for name in sys.argv[1:] or mace_rs.available_models():
    model, rm = load_torch_model(name), mace_rs.Model(name)
    worst, fmax, fd_worst = 0.0, 0.0, 0.0
    rng = np.random.default_rng(1)
    for atoms in systems_for(name).values():
        g = build_graph(atoms, rm.r_max)
        ot, _ = run_torch(model, atoms, g, capture=False, compute_force=True)
        f = np.array(rust_compute(rm, atoms, method=method)["forces"]).reshape(-1, 3)
        worst = max(worst, np.abs(f - ot["forces"]).max())
        fmax = max(fmax, np.abs(ot["forces"]).max())
        idx = [(int(i), int(c)) for i, c in zip(rng.integers(0, len(atoms), 3), rng.integers(0, 3, 3))]
        fd = finite_difference(rm, atoms, idx)
        fd_worst = max(fd_worst, np.max(np.abs(np.array([f[i, c] for i, c in idx]) - fd)))
    print(f"{name:20s} max|F-F_torch| {worst:.1e} eV/A (max|F| {fmax:.1f})   max|F-F_fd| {fd_worst:.1e}")
