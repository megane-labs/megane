# Phase 2: Rust energy (f64)

## Layout

```
codegen/mace_codegen/rustgen.py   ModelSpec -> generated/<name>/{model.rs, weights.bin}
runtime/build.rs                  generated/*/model.rs -> $OUT_DIR/models.rs (include!)
runtime/src/desc.rs               types the generated model.rs is written in
runtime/src/neighbor.rs           cell-list neighbour search
runtime/src/generic.rs            generic engine walking the descriptor
bindings/                         PyO3 module mace_rs (tests call Rust through it)
```

`python -m mace_codegen generate MODEL --name NAME` (or `test-models
[--foundation]`) writes the module; `cargo build` / `maturin develop` picks up
every directory under `generated/` (`MACE_GENERATED_DIR`, `MACE_MODELS=a,b` to
restrict).

**Why weights are a binary blob and not Rust literals.** `model.rs` holds the
structure (irreps, path tables, CG/U/weight offsets, scalar constants) as
`static` data; the dense arrays go to `weights.bin`, read with
`include_bytes!` into a 64-byte aligned static and viewed as `&[f64]`
(little-endian is a compile-time requirement). As literals, MACE-MP-0
medium's 4.7 M parameters (plus 0.7 M U-matrix entries) would be about
120 MB of Rust source. The blob keeps `model.rs` small (a few hundred lines)
and still needs no file I/O at run time, which matters for `wasm32`.

## Neighbour list

`neighbor::build` reproduces mace-torch's `get_neighborhood` edge set: every
`(sender i, receiver j, S)` with `|r_j - r_i + S·cell| < r_max` except
`i == j, S == 0`. Positions are binned in fractional coordinates of a search
basis (periodic rows = cell vectors; each non-periodic row = a unit vector
orthogonal to the periodic span, as mace-torch does), wrapped along periodic
directions, and the bin search reaches as many images as the plane spacing
requires, so cells smaller than the cutoff work. The loop is receiver-major,
so edges come out grouped by receiver (CSR offsets).

Tests: `cargo test -p mace-runtime` compares against brute force on cubic,
small, triclinic and strongly skewed cells with full, no and partial PBC;
`tests/test_phase2_rust_energy.py` compares the exact `(i, j, S)` sets with
mace-torch's on molecules, water boxes, a triclinic crystal, SrTiO3, a slab
(PBC in x, y, atoms outside the cell along z) and a wire.

## Generic engine

`generic::forward` is a line-by-line transcription of `reference.py`:
per-edge geometry (SH from the fitted monomial table, Bessel x envelope),
per layer `skip` / `linear_up` / per-edge radial MLP + uvu TP accumulated into
the receiver / `linear` / `avg_num_neighbors` / reshape / symmetric
contraction / product linear / readout. The symmetric contraction is done
the way mace-torch does it: dense coupling tables
`T_ν[e][c] = Σ_k U_ν[..., k] W_ν[e, k, c]` for the elements present, then
contracted one index at a time. It is deliberately unoptimised: it is the
reference the specialised kernels of Phase 4 are compared against, and the
"before" number of the first optimisation.

## Result

Energy relative error vs mace-torch, worst over the Phase 1 systems
(`scripts/report_phase2.py`), all far inside the 1e-10 gate:

| Model | rel. error |
| ----- | ---------- |
| rand-l0-res / -plain | 1.4e-16 / 1.4e-16 |
| rand-l1-res / -plain | 1.6e-16 / 2.8e-16 |
| rand-l1-res-mace / -p6 | 1.2e-16 / 1.7e-16 |
| MACE-MP-0 small / medium | 3.3e-16 / 2.5e-16 |
| MACE-OFF23 small | 6.6e-16 |

## Notes from this phase

* The least-squares fit of the spherical harmonics in Phase 1 was only good
  to ~1e-14 in the coefficients (e.g. `0.9999999999999907` for `Y_00`).
  Three rounds of iterative refinement with extended-precision residuals now
  recover the coefficients to the last bit (`1.0`, `√3 = 1.7320508075688772`,
  `√15 = 3.872983346207417`, ...).
* A third occurrence of the torch glitch noted in Phase 1 was caught with
  full diagnostics: at `r = 0.0858`, Bessel index 7, NumPy gave
  `3.0813313917586562` (equal to the exact value including the envelope,
  computed with mpmath) and torch `3.0813314127344009`, i.e. **torch** was
  off by 6.8e-9 relative on the first evaluation in a fresh process. It did
  not reproduce in 25 further fresh processes under CPU load or in 28 000
  NumPy SIMD-determinism iterations. The extractor now evaluates torch twice,
  logs a warning in `spec.source["check_log"]` if torch disagrees with itself
  and uses a third evaluation. Cause unknown; reported rather than guessed.
