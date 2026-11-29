"""The benchmark matrix behind bench/RESULTS.md.

Usage: python bench/final.py [--only rust|torch] [--rounds 2] [--mem-gb 12]

Every case runs in a fresh process (bench_rust.py / bench_torch.py) under an
address-space limit, so a case that runs out of memory is recorded as
such instead of taking the machine down. Rust cases are run ``--rounds``
times, interleaved over the whole matrix (the VM drifts by 5-35 % over
minutes); mace-torch cases once, because they take minutes each. Rows are
appended to bench/out/final.jsonl; bench/results_tables.py turns them
into the tables of RESULTS.md.
"""

from __future__ import annotations

import argparse
import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "bench" / "out" / "final.jsonl"

# MACE-OFF23 has no Sr / Ti
CASES = [
    ("mace-off23-small", "water192"),
    ("mace-mp-0-small", "water192"),
    ("mace-mp-0-medium", "water192"),
    ("mace-off23-small", "water1536"),
    ("mace-mp-0-small", "water1536"),
    ("mace-mp-0-medium", "water1536"),
    ("mace-mp-0-small", "srtio3-625"),
    ("mace-mp-0-medium", "srtio3-625"),
    ("mace-mp-0-small", "srtio3-5000"),
    ("mace-mp-0-medium", "srtio3-5000"),
]
# (warmup, repeat) per system: a step of the largest takes minutes in torch
RUST_REPEAT = {"water192": (1, 5), "water1536": (1, 3), "srtio3-625": (1, 5), "srtio3-5000": (1, 2)}
TORCH_REPEAT = {"water192": (2, 3), "water1536": (1, 2), "srtio3-625": (1, 2), "srtio3-5000": (1, 1)}


def run(cmd, mem_gb, env=None):
    def limit():
        b = int(mem_gb * 2**30)
        resource.setrlimit(resource.RLIMIT_AS, (b, b))

    t0 = time.time()
    res = subprocess.run(cmd, capture_output=True, text=True, cwd=ROOT, preexec_fn=limit, env=env)
    wall = time.time() - t0
    line = [x for x in res.stdout.splitlines() if x.startswith("{")]
    if res.returncode == 0 and line:
        return json.loads(line[-1])
    err = (res.stderr.strip().splitlines() or ["(no stderr)"])[-1]
    return {"error": err[-300:], "returncode": res.returncode, "wall_s": wall}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=["rust", "torch", "symmetrix"])
    ap.add_argument("--symmetrix-python", help="python of a virtualenv with symmetrix installed")
    ap.add_argument("--symmetrix-models", type=Path, help="directory of symmetrix_extract_mace JSON files (MODEL.json)")
    ap.add_argument("--symmetrix-ftz", help="libftz.so from bench/ftz.c: also run symmetrix with FTZ/DAZ (impl symmetrix+ftz)")
    ap.add_argument("--dtypes", nargs="+", default=["float64", "float32"])
    ap.add_argument("--rounds", type=int, default=2)
    ap.add_argument("--mem-gb", type=float, default=12.0)
    ap.add_argument("--systems", nargs="+", help="only these systems")
    ap.add_argument("--models", nargs="+", help="only these models")
    ap.add_argument("--threads", nargs="+", type=int, help="only these thread counts")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args()
    cases = [(m, s) for m, s in CASES if (not args.systems or s in args.systems) and (not args.models or m in args.models)]
    rust_th = args.threads or [1, 2, 4]
    torch_th = args.threads or [1, 4]
    jobs = []
    if args.only in (None, "rust"):
        for rnd in range(args.rounds):
            for model, system in cases:
                w, r = RUST_REPEAT[system]
                for dtype in ("float64", "float32"):
                    for th in rust_th:
                        cmd = [sys.executable, "bench/bench_rust.py", model, system, "--threads", str(th),
                               "--dtype", dtype, "--warmup", str(w), "--repeat", str(r)]
                        jobs.append(({"impl": "rust", "model": model, "system": system, "dtype": dtype, "threads": th, "round": rnd}, cmd))
    if args.only in (None, "torch"):
        for model, system in cases:
            w, r = TORCH_REPEAT[system]
            for th in torch_th:
                cmd = [sys.executable, "bench/bench_torch.py", str(ROOT / "models" / f"{model}.model"), system,
                       "--threads", str(th), "--warmup", str(w), "--repeat", str(r)]
                jobs.append(({"impl": "mace-torch", "model": model, "system": system, "dtype": "float64", "threads": th, "round": 0}, cmd))
    if args.only == "symmetrix":  # never part of the default run: needs its own virtualenv
        for rnd in range(args.rounds):
            for model, system in cases:
                w, r = RUST_REPEAT[system]
                for dtype in args.dtypes:
                    for th in rust_th:
                        cmd = [args.symmetrix_python, "bench/bench_symmetrix.py", str(args.symmetrix_models / f"{model}.json"), system,
                               "--dtype", dtype, "--warmup", str(w), "--repeat", str(r)]
                        impl = "symmetrix"
                        if args.symmetrix_ftz:
                            cmd += ["--ftz-lib", args.symmetrix_ftz]
                            impl = "symmetrix+ftz"
                        elif th == 1 and rnd == 0:
                            cmd += ["--save", str(ROOT / "bench" / "out" / "symmetrix" / f"{model}_{system}_{dtype}.npz")]
                        env = dict(os.environ, OMP_NUM_THREADS=str(th), OMP_PROC_BIND="false")
                        jobs.append(({"impl": impl, "model": model, "system": system, "dtype": dtype, "threads": th, "round": rnd}, cmd, env))
    (ROOT / "bench" / "out" / "symmetrix").mkdir(parents=True, exist_ok=True)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    jobs = [j if len(j) == 3 else (*j, None) for j in jobs]
    for key, cmd, env in jobs:
        row = run(cmd, args.mem_gb, env)
        row.update({k: v for k, v in key.items() if k not in row or k in ("impl", "round")})
        row["mem_limit_gb"] = args.mem_gb
        with open(args.out, "a") as f:
            f.write(json.dumps(row) + "\n")
        what = f"{row['impl']:10s} {key['model']:18s} {key['system']:12s} {key['dtype']:8s} th={key['threads']} r={key['round']}"
        if "error" in row:
            print(f"{what}  FAILED ({row['returncode']}): {row['error']}", flush=True)
        else:
            print(f"{what}  {row['best_s'] * 1e3:11.1f} ms  {row['us_per_atom']:9.1f} us/atom", flush=True)


if __name__ == "__main__":
    main()
