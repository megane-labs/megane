"""Time mace-torch (CPU) energy + forces per step.

Usage: python bench/bench_torch.py MODEL SYSTEM [--threads N] [--repeat R]

The graph is built once outside the timed region (the Rust runtime is
timed the same way when its neighbour list is reused; see bench/README).
"""

from __future__ import annotations

import argparse
import json
import resource
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "codegen"))


def make_system(name: str):
    from mace_codegen import systems

    if name == "water192":
        return systems.water_box(64, seed=0)
    if name == "water1536":
        return systems.water_box(512, seed=0)
    if name == "srtio3-5000":
        return systems.srtio3_n(5000, rattle=0.02, seed=0)
    if name == "srtio3-625":  # 5x5x5: small enough for mace-torch in 15 GB
        return systems.srtio3((5, 5, 5), rattle=0.02, seed=0)
    raise ValueError(name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("system")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--repeat", type=int, default=5)
    ap.add_argument("--warmup", type=int, default=2)
    args = ap.parse_args()

    import torch

    torch.set_num_threads(args.threads)
    from mace_codegen.torchref import build_graph, load_model, make_data

    model = load_model(args.model)
    for p in model.parameters():
        p.requires_grad_(False)
    atoms = make_system(args.system)
    graph = build_graph(atoms, float(model.r_max))
    times = []
    for i in range(args.warmup + args.repeat):
        data = make_data(model, atoms, graph)
        t0 = time.perf_counter()
        out = model(data, compute_force=True, training=False)
        out["forces"].sum().item()
        dt = time.perf_counter() - t0
        if i >= args.warmup:
            times.append(dt)
    best = min(times)
    print(
        json.dumps(
            {
                "impl": "mace-torch",
                "model": Path(args.model).stem,
                "system": args.system,
                "atoms": len(atoms),
                "edges": int(graph["edge_index"].shape[1]),
                "threads": args.threads,
                "best_s": best,
                "median_s": sorted(times)[len(times) // 2],
                "us_per_atom": best / len(atoms) * 1e6,
                "energy": float(out["energy"][0]),
                "peak_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            }
        )
    )


if __name__ == "__main__":
    main()
