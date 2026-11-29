# Phase 5: ASE calculator and wasm32

## ASE calculator (`bindings/`)

```bash
cd mace/bindings && VIRTUAL_ENV=$PWD/../.venv maturin develop --release --uv
```

```python
from mace_rs.calculator import MaceRsCalculator
atoms.calc = MaceRsCalculator("mace-mp-0-small", threads=0, dtype="float64", skin=1.0)
atoms.get_potential_energy(); atoms.get_forces()
```

`threads=0` uses every core; `dtype="float32"` selects the f32 kernels (see
docs/phase4-optimizations.md, S7, for the measured precision loss). The
calculator keeps a skin neighbour list (`mace_rs.Session`) between calls.
Properties: `energy`, `free_energy`, `forces`, `energies` (per atom).
Lower-level entry points: `mace_rs.Model(name).compute(...)` (fresh
neighbour list), `.compute_generic(...)` (the generic reference engine),
`mace_rs.neighbor_list(...)`. Used by `tests/test_validation.py` for NVE.

Only PyO3 is added on top of the runtime (no `numpy` crate: arrays come in
through the buffer protocol).

## wasm32 (`wasm/`)

```bash
cd mace
RUSTFLAGS="-C target-feature=+simd128" MACE_MODELS=mace-off23-small \
  cargo build --release -p mace-wasm --target wasm32-unknown-unknown
node tests/wasm/run.mjs target/wasm32-unknown-unknown/release/mace_wasm.wasm input.json
```

* The runtime is built without its `parallel` feature (no rayon: wasm32 has
  no threads without SharedArrayBuffer + COOP/COEP).
* `simd::Wasm128` / `Wasm128F32` implement the same `Isa` contract on
  `v128` (f64x2 / f32x4; `exp` per lane through libm). wasm has no run-time
  feature detection, so the SIMD128 kernels are chosen at compile time
  (`target_feature = "simd128"`); without it the scalar kernels are used.
* `mace-wasm` exposes a plain C ABI (`mace_alloc`, `mace_free`,
  `mace_n_models`, `mace_model_name`, `mace_simd128`, `mace_compute`), so
  the module needs no imports and no JS glue; megane can wrap it with
  wasm-bindgen when it is integrated.
* Weights are embedded with `include_bytes!` (no file system needed).

`tests/test_wasm.py` runs the module under node and compares with the
native extension: f64 within 1e-11 (energy) / 1e-9 (forces), f32 within the
f32 tolerances. Measured in node 22 (V8), one thread, water 192,
MACE-OFF23 small: 307 ms (f64), 144 ms (f32) — native AVX-512: 72 / 35 ms,
mace-torch CPU: 1250 ms. Module size with two models and debug info:
20 MB.
