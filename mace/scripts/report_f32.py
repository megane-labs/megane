"""Precision loss of the f32 kernels: f32 vs f64 (and vs mace-torch f64).

Prints, per model and system: energy error (absolute, per atom, relative)
and force error (max and RMS absolute, max relative to the largest force).
"""

import json
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "codegen"), str(ROOT / "bench")]

import mace_rs  # noqa: E402
from conftest import systems_for  # noqa: E402

rows = []
for name in sys.argv[1:] or [m for m in mace_rs.available_models()]:
    rm = mace_rs.Model(name)
    systems = systems_for(name)
    from bench_torch import make_system  # noqa: E402

    systems["water192"] = make_system("water192")
    if name.startswith("mace-mp"):
        systems["srtio3-5000"] = make_system("srtio3-5000")
    for sname, atoms in systems.items():
        args = (np.ascontiguousarray(atoms.positions), atoms.numbers.tolist(), np.asarray(atoms.cell.array, float).ravel().tolist(), [bool(x) for x in atoms.pbc])
        a = rm.compute(*args, forces=True, threads=4, dtype="float64")
        b = rm.compute(*args, forces=True, threads=4, dtype="float32")
        fa, fb = np.array(a["forces"]).reshape(-1, 3), np.array(b["forces"]).reshape(-1, 3)
        de = abs(b["energy"] - a["energy"])
        dei = abs(b["interaction_energy"] - a["interaction_energy"])
        df = np.abs(fb - fa)
        row = {
            "model": name,
            "system": sname,
            "atoms": len(atoms),
            "dE": de,
            "dE_per_atom": de / len(atoms),
            "dE_rel": de / abs(a["energy"]),
            "dE_inter_rel": dei / abs(a["interaction_energy"]),
            "dF_max": float(df.max()),
            "dF_rms": float(np.sqrt((df**2).mean())),
            "F_max": float(np.abs(fa).max()),
            "dF_max_rel": float(df.max() / np.abs(fa).max()),
        }
        rows.append(row)
        print(
            f"{name:18s} {sname:12s} N={len(atoms):5d}  dE {de:9.2e} eV ({de / len(atoms):8.1e}/atom, rel {row['dE_rel']:7.1e})"
            f"  dF max {row['dF_max']:8.1e} rms {row['dF_rms']:8.1e} eV/A (|F|max {row['F_max']:5.1f})",
            flush=True,
        )
out = ROOT / "bench" / "out" / "f32_accuracy.jsonl"
out.parent.mkdir(exist_ok=True)
with open(out, "a") as f:
    for r in rows:
        f.write(json.dumps(r) + "\n")
