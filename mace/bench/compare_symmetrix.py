"""Accuracy of Symmetrix and of mace-rs f32 against mace-rs f64.

Usage: python bench/compare_symmetrix.py   (after bench/final.py --only symmetrix)

mace-rs f64 is the reference: it agrees with mace-torch to 1e-14 relative
in energy and 1e-13 eV/Å in forces on every system mace-torch can run
(tests/test_phase4_kernel.py), and it also runs the systems mace-torch
cannot fit in memory. Symmetrix replaces the radial MLP by splines, so its
f64 results carry the spline error. Prints a markdown table.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
sys.path.insert(0, str(ROOT / "codegen"))


def main():
    import mace_rs
    from bench_torch import make_system

    print("| system | model | Symmetrix f64: ΔE (meV/atom) | max ΔF (meV/Å) | Symmetrix f32: ΔE | max ΔF | mace-rs f32: ΔE | max ΔF |")
    print("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    files = sorted((ROOT / "bench" / "out" / "symmetrix").glob("*_float64.npz"))
    for f64 in files:
        model, system, _ = f64.stem.split("_")
        atoms = make_system(system)
        rm = mace_rs.Model(model)
        args = (np.ascontiguousarray(atoms.positions), atoms.numbers.tolist(), np.asarray(atoms.cell.array, float).ravel().tolist(), [bool(x) for x in atoms.pbc])
        ref = rm.compute(*args, forces=True, threads=4)
        e0, f0 = ref["energy"], np.array(ref["forces"]).reshape(-1, 3)
        n = len(atoms)
        cells = []
        for path in (f64, f64.with_name(f64.name.replace("float64", "float32"))):
            if path.exists():
                d = np.load(path)
                cells += [f"{abs(float(d['energy']) - e0) / n * 1e3:.2g}", f"{np.max(np.abs(d['forces'] - f0)) * 1e3:.2g}"]
            else:
                cells += ["—", "—"]
        r32 = rm.compute(*args, forces=True, threads=4, dtype="float32")
        cells += [f"{abs(r32['energy'] - e0) / n * 1e3:.2g}", f"{np.max(np.abs(np.array(r32['forces']).reshape(-1, 3) - f0)) * 1e3:.2g}"]
        print(f"| {system} | {model} | " + " | ".join(cells) + " |")


if __name__ == "__main__":
    main()
