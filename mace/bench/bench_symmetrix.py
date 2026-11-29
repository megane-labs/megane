"""Time Symmetrix (CPU, non-Kokkos OpenMP evaluator) energy + forces per step.

Usage (in a virtualenv with symmetrix installed, see bench/RESULTS.md):
    OMP_NUM_THREADS=N python bench/bench_symmetrix.py MODEL.json SYSTEM
        [--dtype float64|float32] [--repeat R] [--save out.npz]

Models that ``symmetrix.MACE`` evaluates (MACE-OFF23 here): only
``evaluator.compute_node_energies_forces`` is timed; the neighbour list is
built once outside the timed region (as bench_torch.py does with its graph)
and the pair-to-atom force sum is done afterwards.

Models that need ``symmetrix.experimental.MACEFoundation`` (MACE-MP-0, on
the CPU): its evaluator's ``compute(positions, numbers, cell, pbc)`` is timed.
It keeps a neighbour list with a 1 Å skin, built in the warm-up call and
reused afterwards (the positions do not change), and it also computes the
virial, which mace-rs does not.

``--save`` writes the energy and forces so they can be compared with
mace-rs / mace-torch (bench/compare_symmetrix.py). ``--ftz-lib`` (a shared
library built from bench/ftz.c: ``gcc -O2 -shared -fPIC -o libftz.so
bench/ftz.c``) sets flush-to-zero and denormals-are-zero first, to test
whether subnormal weights slow a model down (mace-rs flushes them when it
generates the kernels).
"""

from __future__ import annotations

import argparse
import json
import os
import resource
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
sys.path.insert(0, str(ROOT / "codegen"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("system")
    ap.add_argument("--dtype", default="float64")
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--warmup", type=int, default=1)
    ap.add_argument("--save")
    ap.add_argument("--ftz-lib", help="shared library built from bench/ftz.c: run with flush-to-zero / denormals-are-zero")
    args = ap.parse_args()
    if args.ftz_lib:  # before any OpenMP thread exists, so the pool inherits it
        import ctypes

        ctypes.CDLL(args.ftz_lib).set_ftz_daz()

    import symmetrix
    from ase.neighborlist import neighbor_list as ase_nl

    try:
        from matscipy.neighbours import neighbour_list as nl
    except ImportError:
        nl = ase_nl
    from bench_torch import make_system  # imports torch only inside its main()

    atoms = make_system(args.system)
    try:
        ev = (symmetrix.MACE if args.dtype == "float64" else symmetrix.MACEFloat)(args.model)
    except RuntimeError as err:
        if "foundation" not in str(err):
            raise
        return foundation(args, atoms)
    i_list, j_list, r, xyz = nl("ijdD", atoms, ev.r_cut)
    zs = ev.atomic_numbers
    node_types = [zs.index(z) for z in atoms.numbers.tolist()]
    num_neigh = np.bincount(j_list, minlength=len(atoms))  # as symmetrix.Symmetrix.calculate
    neigh_types = [zs.index(z) for z in atoms.numbers[j_list].tolist()]
    flat = xyz.flatten()
    times = []
    for k in range(args.warmup + args.repeat):
        t0 = time.perf_counter()
        ev.compute_node_energies_forces(len(atoms), node_types, num_neigh, j_list, neigh_types, flat, r)
        dt = time.perf_counter() - t0
        if k >= args.warmup:
            times.append(dt)
    energy = float(np.sum(np.asarray(ev.node_energies)[: len(atoms)]))
    if args.save:
        pf = np.asarray(ev.node_forces).reshape(-1, 3)[: len(i_list)]
        f = np.zeros((len(atoms), 3))
        for c in range(3):
            f[:, c] = np.bincount(j_list, weights=pf[:, c], minlength=len(atoms)) - np.bincount(i_list, weights=pf[:, c], minlength=len(atoms))
        np.savez(args.save, energy=energy, forces=f)
    report(args, atoms, times, energy, int(len(i_list)))


def foundation(args, atoms):
    from symmetrix._mace_foundation import MACEFoundation

    ev = MACEFoundation(args.model, "cpu", args.dtype, 1.0)
    pos, num = np.ascontiguousarray(atoms.positions), atoms.numbers
    cell, pbc = np.asarray(atoms.cell.array, float), atoms.pbc
    times = []
    for k in range(args.warmup + args.repeat):
        t0 = time.perf_counter()
        energy, forces, _virial, _ = ev.compute(pos, num, cell, pbc, False)
        dt = time.perf_counter() - t0
        if k >= args.warmup:
            times.append(dt)
    if args.save:
        np.savez(args.save, energy=float(energy), forces=np.asarray(forces).reshape(-1, 3))
    report(args, atoms, times, float(energy), None)


def report(args, atoms, times, energy, edges):
    best = min(times)
    print(
        json.dumps(
            {
                "impl": "symmetrix",
                "dtype": args.dtype,
                "model": Path(args.model).stem,
                "system": args.system,
                "atoms": len(atoms),
                "edges": edges,
                "threads": int(os.environ.get("OMP_NUM_THREADS", "0")),
                "best_s": best,
                "median_s": sorted(times)[len(times) // 2],
                "us_per_atom": best / len(atoms) * 1e6,
                "energy": energy,
                "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            }
        )
    )


if __name__ == "__main__":
    main()
