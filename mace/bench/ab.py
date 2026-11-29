"""Interleaved A/B(/C...) benchmark of kernel variants compiled side by side.

Usage: python bench/ab.py SYSTEM MODEL@va MODEL@vb [...] [--rounds 5] [--threads 1]

Variants are generated under distinct names (``mace-codegen generate ...
--name MODEL@vX <flags>``) and compiled into the same extension, so every
round runs each variant once in a fresh process, in turn. Interleaving
cancels slow drifts of the (virtualised) machine; the table reports the
median over rounds of each process's best step and the ratio to the first
variant. Rows are appended to bench/out/ab.jsonl.
"""

from __future__ import annotations

import argparse
import json
import statistics
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("system")
    ap.add_argument("variants", nargs="+")
    ap.add_argument("--rounds", type=int, default=5)
    ap.add_argument("--repeat", type=int, default=3)
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--tag", default="")
    args = ap.parse_args()
    best = {v: [] for v in args.variants}
    for _ in range(args.rounds):
        for v in args.variants:
            cmd = [sys.executable, str(ROOT / "bench" / "bench_rust.py"), v, args.system, "--repeat", str(args.repeat), "--threads", str(args.threads)]
            out = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT).stdout
            row = json.loads([x for x in out.splitlines() if x.startswith("{")][-1])
            best[v].append(row["best_s"])
    base = statistics.median(best[args.variants[0]])
    (ROOT / "bench" / "out").mkdir(exist_ok=True)
    with open(ROOT / "bench" / "out" / "ab.jsonl", "a") as f:
        for v in args.variants:
            med = statistics.median(best[v])
            spread = (max(best[v]) - min(best[v])) / med
            print(f"{args.system:12s} {v:36s} th={args.threads} median {med * 1e3:9.2f} ms  spread {spread * 100:4.1f}%  x{base / med:5.2f}")
            f.write(json.dumps({"tag": args.tag, "system": args.system, "variant": v, "threads": args.threads, "median_s": med, "all_s": best[v]}) + "\n")


if __name__ == "__main__":
    main()
