"""Print the worst Phase 2 (Rust generic engine vs mace-torch) energy error per model."""

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "codegen")]

import mace_rs  # noqa: E402
from conftest import load_torch_model, systems_for  # noqa: E402
from mace_codegen.torchref import build_graph, run_torch, species_index  # noqa: E402

for name in sys.argv[1:] or mace_rs.available_models():
    model, rm = load_torch_model(name), mace_rs.Model(name)
    worst = 0.0
    for atoms in systems_for(name).values():
        g = build_graph(atoms, rm.r_max)
        ot, _ = run_torch(model, atoms, g, capture=False, compute_force=False)
        e, _ = rm.energy_graph(np.ascontiguousarray(atoms.positions), species_index(model, atoms.numbers).tolist(),
                               g["edge_index"][0].tolist(), g["edge_index"][1].tolist(), np.ascontiguousarray(g["shifts"]))
        worst = max(worst, abs(e - ot["energy"]) / abs(ot["energy"]))
    print(f"{name:20s} energy rel err {worst:.1e}")
