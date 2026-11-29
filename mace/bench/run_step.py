"""Benchmark one optimisation step and append the results to bench/out/steps.jsonl.

Usage: python bench/run_step.py LABEL [--systems water192 ...] [--models ...]
       [--threads 1] [--method compute] [--repeat 3]

Each (model, system) runs in a fresh process (bench_rust.py) so that the
measurements do not influence each other; the best of ``repeat`` steps is
kept (energy + forces, neighbour list included unless the step says so).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "bench" / "out"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("label")
    ap.add_argument("--systems", nargs="+", default=["water192"])
    ap.add_argument("--models", nargs="+", default=["mace-off23-small", "mace-mp-0-small", "mace-mp-0-medium"])
    ap.add_argument("--threads", nargs="+", type=int, default=[1])
    ap.add_argument("--method", default="compute")
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--extra", nargs="*", default=[])
    args = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    rows = []
    for system in args.systems:
        for model in args.models:
            for th in args.threads:
                cmd = [sys.executable, str(ROOT / "bench" / "bench_rust.py"), model, system, "--method", args.method,
                       "--threads", str(th), "--repeat", str(args.repeat), "--label", args.label, *args.extra]
                res = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT)
                line = [x for x in res.stdout.splitlines() if x.startswith("{")]
                if not line:
                    print(res.stderr[-2000:], file=sys.stderr)
                    continue
                row = json.loads(line[-1])
                row["step"] = args.label
                rows.append(row)
                print(f"{args.label:24s} {model:18s} {system:12s} th={th} {row['best_s'] * 1e3:10.2f} ms  {row['us_per_atom']:9.1f} us/atom", flush=True)
    with open(OUT / "steps.jsonl", "a") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


if __name__ == "__main__":
    main()
