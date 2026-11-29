"""Print the worst Phase 1 (NumPy reference vs mace-torch) errors per model."""

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "codegen")]

from conftest import ALL_MODELS, load_spec, load_torch_model, systems_for  # noqa: E402
from mace_codegen.reference import forward  # noqa: E402
from mace_codegen.torchref import build_graph, run_torch, species_index  # noqa: E402

for name in sys.argv[1:] or ALL_MODELS:
    try:
        model, spec = load_torch_model(name), load_spec(name)
    except BaseException as exc:  # pytest.skip raises a BaseException subclass
        print(f"{name:20s} skipped ({exc})")
        continue
    worst_i, worst_key, worst_e = 0.0, "", 0.0
    for atoms in systems_for(name).values():
        g = build_graph(atoms, spec.r_max)
        ot, at = run_torch(model, atoms, g, compute_force=False)
        on = forward(spec, atoms.positions, species_index(model, atoms.numbers), g["edge_index"], g["shifts"])
        for k, b in at.items():
            a = on["intermediates"][k]
            err = np.abs(a - b).max() / max(1.0, np.abs(b).max())
            if err > worst_i:
                worst_i, worst_key = err, k
        worst_e = max(worst_e, abs(on["energy"] - ot["energy"]) / abs(ot["energy"]))
    c = spec.source["checks"]
    print(
        f"{name:20s} intermediates {worst_i:.1e} ({worst_key})  energy(rel) {worst_e:.1e}  "
        f"sh-fit {c['sh_fit_residual']:.1e} block {c['max_block_residual']:.1e} module {c['max_module_error']:.1e}"
    )
