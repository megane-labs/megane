"""Time the Rust kernels (energy + forces) per step.

Usage: python bench/bench_rust.py MODEL SYSTEM [--method compute|compute_generic]
       [--threads N] [--repeat R]

Prints one JSON line. ``compute`` runs the specialised generated kernel,
``compute_generic`` the generic reference engine. Every timed call builds
its own neighbour list (``Model.compute``), whereas bench_torch.py builds
the graph outside the timed region: the comparison is conservative for
Rust (the list is ``timings["neighbor_list"]``, under 1 % of a step).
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
    ap.add_argument("--method", default="compute")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--repeat", type=int, default=5)
    ap.add_argument("--warmup", type=int, default=1)
    ap.add_argument("--label", default="")
    ap.add_argument("--dtype", default="float64")
    args = ap.parse_args()
    os.environ["RAYON_NUM_THREADS"] = str(args.threads)

    import mace_rs
    from bench_torch import make_system

    rm = mace_rs.Model(args.model)
    atoms = make_system(args.system)
    pos = np.ascontiguousarray(atoms.positions)
    cell = np.asarray(atoms.cell.array, dtype=float).ravel().tolist()
    pbc = [bool(x) for x in atoms.pbc]
    fn = getattr(rm, args.method)
    kwargs = {"threads": args.threads, "dtype": args.dtype} if args.method != "compute_generic" else {}
    times = []
    out = None
    for i in range(args.warmup + args.repeat):
        t0 = time.perf_counter()
        out = fn(pos, atoms.numbers.tolist(), cell, pbc, forces=True, **kwargs)
        dt = time.perf_counter() - t0
        if i >= args.warmup:
            times.append(dt)
    best = min(times)
    print(
        json.dumps(
            {
                "impl": f"rust:{args.method}" + (f":{args.label}" if args.label else ""),
                "dtype": args.dtype,
                "model": args.model,
                "system": args.system,
                "atoms": len(atoms),
                "edges": out["n_edges"],
                "threads": args.threads,
                "best_s": best,
                "median_s": sorted(times)[len(times) // 2],
                "us_per_atom": best / len(atoms) * 1e6,
                "energy": out["energy"],
                "timings": out.get("timings"),
                "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            }
        )
    )


if __name__ == "__main__":
    main()
