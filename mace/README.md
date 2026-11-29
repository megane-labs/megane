# mace-rs: model-specialized Rust kernels for MACE

Reads a trained [mace-torch](https://github.com/ACEsuit/mace) model and
generates Rust source specialized to *that* model (dimensions, sparsity of the
Clebsch-Gordan and U tensors, weights) that computes energies and forces on
CPU without libtorch. The goal is to be much faster than mace-torch on CPU and,
later, to run inside megane's Rust/WASM core.

| Directory   | What                                                                 |
| ----------- | -------------------------------------------------------------------- |
| `codegen/`  | Python: extract a model into a framework-neutral `ModelSpec`, NumPy reference forward pass, Rust generator |
| `runtime/`  | Rust crate: neighbour list, memory management, driver; `include!`s the generated kernels |
| `bindings/` | PyO3 module + ASE `Calculator` (validation and benchmarks)           |
| `tests/`    | pytest suite comparing against mace-torch (CI)                      |
| `bench/`    | benchmark scripts and `RESULTS.md`                                    |
| `docs/`     | design notes and measured decisions                                  |

## Setup

```bash
cd mace
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python torch==2.5.1 --index-url https://download.pytorch.org/whl/cpu
uv pip install --python .venv/bin/python mace-torch==0.3.17 ase pytest maturin
bash scripts/fetch_models.sh          # MACE-MP-0 small/medium, MACE-OFF23 small
.venv/bin/python -m pytest            # random test models are generated on demand
```

`torch` and `mace-torch` are needed only to extract a model and to validate
against it. Supported: `MACE` / `ScaleShiftMACE` with
`RealAgnosticInteractionBlock` or `RealAgnosticResidualInteractionBlock` as the
first block, Bessel radial basis with polynomial cutoff, SiLU gates, one head.
Anything else is rejected at extraction with an explicit error.

## Phases

0. Environment and test models — done
1. NumPy forward from extracted parameters, every module within 1e-12 of torch — done
2. Rust energy (f64), relative error within 1e-10 of torch — done
3. Forces by a hand-written backward pass, within 1e-8 eV/Å of torch — done
4. Optimizations, measured one at a time — done (docs/phase4-optimizations.md;
   how far to unroll the contraction: docs/unrolling.md)
5. PyO3 ASE calculator, `wasm32` build with SIMD128 — done (docs/phase5-exit.md)

See `docs/` for the findings of each phase, and `bench/RESULTS.md` for
the benchmarks against mace-torch and Symmetrix (time per step, per atom,
thread scaling, memory, accuracy).
