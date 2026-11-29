"""Time energy+force calls along an MD-like trajectory (skin list reuse).

Each step displaces every atom by a random vector of RMS ``--step`` A
(a typical MD step moves atoms ~0.005-0.02 A), then calls the kernel.
``--skin 0`` rebuilds the neighbour list every step.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "bench"), str(ROOT / "codegen")]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("system")
    ap.add_argument("--skin", type=float, default=1.0)
    ap.add_argument("--steps", type=int, default=30)
    ap.add_argument("--step", type=float, default=0.01)
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--label", default="")
    args = ap.parse_args()
    import mace_rs
    from bench_torch import make_system

    atoms = make_system(args.system)
    sess = mace_rs.Session(args.model, skin=args.skin)
    rng = np.random.default_rng(0)
    cell = np.asarray(atoms.cell.array, float).ravel().tolist()
    pbc = [bool(x) for x in atoms.pbc]
    nums = atoms.numbers.tolist()
    pos = atoms.positions.copy()
    times, nl = [], []
    for i in range(args.steps + 1):
        pos += rng.normal(scale=args.step / np.sqrt(3), size=pos.shape)
        t0 = time.perf_counter()
        out = sess.compute(np.ascontiguousarray(pos), nums, cell, pbc, forces=True, threads=args.threads)
        dt = time.perf_counter() - t0
        if i > 0:
            times.append(dt)
            nl.append(dict(out["timings"]).get("neighbor_list", 0.0))
    print(json.dumps({
        "impl": "rust:md" + (f":{args.label}" if args.label else ""), "model": args.model, "system": args.system,
        "atoms": len(atoms), "threads": args.threads, "skin": args.skin, "steps": args.steps,
        "mean_s": float(np.mean(times)), "median_s": float(np.median(times)), "best_s": float(np.min(times)),
        "nl_mean_s": float(np.mean(nl)), "rebuilds": sess.rebuilds, "reuses": sess.reuses,
    }))


if __name__ == "__main__":
    main()
