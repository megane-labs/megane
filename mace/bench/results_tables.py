"""Markdown tables for bench/RESULTS.md from bench/out/final.jsonl.

Usage: python bench/results_tables.py [bench/out/final.jsonl]

Per (implementation, model, system, dtype, threads) the best step over all
rounds is used. A case that failed is shown with its error class (e.g.
"out of memory" under the address-space limit of bench/final.py).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODELS = ["mace-off23-small", "mace-mp-0-small", "mace-mp-0-medium"]
SYSTEMS = ["water192", "water1536", "srtio3-625", "srtio3-5000"]


def load(path):
    best, fail, meta = {}, {}, {}
    for line in open(path):
        r = json.loads(line)
        k = (r["impl"], r["model"], r["system"], r.get("dtype", "float64"), r["threads"])
        if "best_s" in r:
            best[k] = min(best.get(k, 1e99), r["best_s"])
            if r.get("edges") is not None:
                meta[(r["model"], r["system"])] = (r["atoms"], r["edges"])
        else:
            msg = r.get("error", "")
            fail[k] = "out of memory" if ("memory" in msg.lower() or "alloc" in msg.lower() or r.get("returncode") in (-9, 137)) else f"failed: {msg[:60]}"
    return best, fail, meta


def cell(best, fail, k, scale=1e3, fmt="{:.0f}"):
    if k in best:
        v = best[k] * scale
        return fmt.format(v) if v >= 10 else f"{v:.1f}"
    return fail.get(k, "—")


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "bench" / "out" / "final.jsonl"
    best, fail, meta = load(path)
    cases = [(m, s) for s in SYSTEMS for m in MODELS if (m, s) in meta]
    has_sym = any(k[0].startswith("symmetrix") for k in list(best) + list(fail))

    print("### Time per step (ms; energy + forces)\n")
    head = "| system | atoms | edges | model | mace-torch 1 th | mace-torch 4 th | mace-rs f64 1 th | mace-rs f64 4 th | mace-rs f32 1 th | mace-rs f32 4 th |"
    sep = "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |"
    print(head)
    print(sep)
    for m, s in cases:
        a, e = meta[(m, s)]
        row = f"| {s} | {a} | {e} | {m} | " + " | ".join(
            cell(best, fail, k)
            for k in [("mace-torch", m, s, "float64", 1), ("mace-torch", m, s, "float64", 4),
                      ("rust", m, s, "float64", 1), ("rust", m, s, "float64", 4),
                      ("rust", m, s, "float32", 1), ("rust", m, s, "float32", 4)]
        ) + " |"
        print(row)

    if has_sym:
        print("\n### mace-rs and Symmetrix (ms per step; ratio = Symmetrix / mace-rs, above 1 means mace-rs is faster)\n")
        print("| system | model | dtype | Symmetrix 1 th | mace-rs 1 th | ratio | Symmetrix 2 th | mace-rs 2 th | ratio | Symmetrix 4 th | mace-rs 4 th | ratio |")
        print("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for m, s in cases:
            for impl, d, label in (("symmetrix", "float64", "f64"), ("symmetrix+ftz", "float64", "f64, Symmetrix with FTZ/DAZ"), ("symmetrix", "float32", "f32")):
                if not any((impl, m, s, d, t) in best for t in (1, 2, 4)):
                    continue
                out = []
                for t in (1, 2, 4):
                    ks, kr = (impl, m, s, d, t), ("rust", m, s, d, t)
                    out += [cell(best, fail, ks), cell(best, fail, kr), f"{best[ks] / best[kr]:.2f}" if ks in best and kr in best else "—"]
                print(f"| {s} | {m} | {label} | " + " | ".join(out) + " |")

    print("\n### Speed-up of mace-rs over mace-torch (same thread count)\n")
    print("| system | model | f64, 1 th | f64, 4 th | f32, 1 th | f32, 4 th |")
    print("| --- | --- | ---: | ---: | ---: | ---: |")
    for m, s in cases:
        out = []
        for d, t in [("float64", 1), ("float64", 4), ("float32", 1), ("float32", 4)]:
            kt, kr = ("mace-torch", m, s, "float64", t), ("rust", m, s, d, t)
            out.append(f"{best[kt] / best[kr]:.1f}×" if kt in best and kr in best else "—")
        print(f"| {s} | {m} | " + " | ".join(out) + " |")

    print("\n### Time per atom (µs/atom/step)\n")
    print("| system | model | mace-torch 1 th | mace-torch 4 th | mace-rs f64 1 th | mace-rs f64 4 th | mace-rs f32 1 th | mace-rs f32 4 th |")
    print("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for m, s in cases:
        a, _ = meta[(m, s)]
        ks = [("mace-torch", m, s, "float64", 1), ("mace-torch", m, s, "float64", 4),
              ("rust", m, s, "float64", 1), ("rust", m, s, "float64", 4),
              ("rust", m, s, "float32", 1), ("rust", m, s, "float32", 4)]
        print(f"| {s} | {m} | " + " | ".join(cell(best, fail, k, scale=1e6 / a) for k in ks) + " |")

    print("\n### Thread scaling of mace-rs (time per step in ms; speed-up over 1 thread; parallel efficiency)\n")
    print("| system | model | dtype | 1 th | 2 th | 4 th | speed-up 2 / 4 th | efficiency 4 th |")
    print("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |")
    for m, s in cases:
        for d in ("float64", "float32"):
            ks = [("rust", m, s, d, t) for t in (1, 2, 4)]
            if not all(k in best for k in ks):
                continue
            t1, t2, t4 = (best[k] for k in ks)
            print(f"| {s} | {m} | f{d[5:]} | {t1 * 1e3:.0f} | {t2 * 1e3:.0f} | {t4 * 1e3:.0f} | {t1 / t2:.2f} / {t1 / t4:.2f} | {t1 / t4 / 4:.0%} |")
    print("\n### Thread scaling of mace-torch\n")
    print("| system | model | 1 th | 4 th | speed-up |")
    print("| --- | --- | ---: | ---: | ---: |")
    for m, s in cases:
        k1, k4 = ("mace-torch", m, s, "float64", 1), ("mace-torch", m, s, "float64", 4)
        if k1 in best and k4 in best:
            print(f"| {s} | {m} | {best[k1] * 1e3:.0f} | {best[k4] * 1e3:.0f} | {best[k1] / best[k4]:.2f} |")
        else:
            print(f"| {s} | {m} | {cell(best, fail, k1)} | {cell(best, fail, k4)} | — |")
    memory_table(path.parent / "memory.jsonl")


def memory_table(path):
    """Peak resident memory per process (``ru_maxrss``) at 4 threads."""
    if not path.exists():
        return
    best, fail, meta = {}, {}, {}
    for line in open(path):
        r = json.loads(line)
        k = (r["impl"], r["model"], r["system"], r.get("dtype", "float64"))
        if "peak_rss_mb" in r:
            best[k] = r["peak_rss_mb"]
            if r.get("edges") is not None:
                meta[(r["model"], r["system"])] = r["atoms"], r["edges"]
        elif "error" in r:
            fail[k] = "out of memory" if "memory" in r["error"].lower() else "failed"
    print("\n### Peak memory per process (MB resident, 4 threads; one step after loading)\n")
    print("| system | edges | model | mace-torch | mace-rs f64 | mace-rs f32 |")
    print("| --- | ---: | --- | ---: | ---: | ---: |")
    for s in SYSTEMS:
        for m in MODELS:
            if (m, s) not in meta:
                continue
            ks = [("mace-torch", m, s, "float64"), ("rust", m, s, "float64"), ("rust", m, s, "float32")]
            print(f"| {s} | {meta[(m, s)][1]} | {m} | " + " | ".join(f"{best[k]:.0f}" if k in best else fail.get(k, "—") for k in ks) + " |")


if __name__ == "__main__":
    main()
