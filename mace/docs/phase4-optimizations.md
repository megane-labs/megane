# Phase 4: optimisations, one at a time

Every step below was measured with `bench/run_step.py` (fresh process per
model, best of 3 steps after one warm-up, energy + forces, f64, one
thread, neighbour list included) on the same machine: 4-core Intel Xeon
@ 2.30 GHz (AVX-512F/DQ/BW/VL, FMA), Linux VM. System: periodic water box,
192 atoms (`systems.water_box(64, seed=0)`). Raw rows: `bench/out/steps.jsonl`.
Correctness after every step: `tests/test_phase4_kernel.py` (energy vs
torch < 1e-10 relative, forces < 1e-8 eV/Å, and vs the generic engine
< 1e-12) for every test model, under each instruction set the step touches.

mace-torch 0.3.17 (CPU, f64, graph built outside the timed region) for
reference: OFF23-small 1.25 s, MP-0 small 3.40 s, MP-0 medium 8.77 s on
1 thread; 0.42 / 1.21 / 3.41 s on 4 threads.

| step | OFF23 small | MP-0 small | MP-0 medium |
| ---- | ----------- | ---------- | ----------- |
| S0 generic engine (Phase 2/3) | 1269 ms | 3578 ms | 6067 ms |
| S1 specialised kernel: only non-zero U / CG entries, unrolled | 561 | 2125 | 2496 |
| S2 + constant dimensions | 574 | 2163 | 2440 |
| S3 + explicit SIMD, AVX-512 (run-time dispatch) | 179 | 693 | 627 |
| S3 … same build forced to AVX2 | 182 | 918 | 851 |
| S3 … same build forced to the scalar path | 415 | 1775 | 1771 |
| S3b + subnormal weights flushed to zero | 177 | 389 | 644 |
| S3c + vectorised exp / SiLU | 120 | 335 | 510 |
| S4 + skin neighbour list reused (MD loop, see below) | no change in kernel time | | |
| S5 + last layer's backward fused into its forward *(interleaved A/B, median of 5)* | 109 (vs 119) | 262 (vs 284) | 471 (vs 531) |
| E2 + layer 0 factorised by element *(interleaved, same rounds)* | 95 | 235 | 439 |
| S6 + rayon, 1 / 2 / 4 threads (buffer pool included) | 72 / 42 / 27 | 193 / 108 / 62 | 396 / 237 / 121 |
| S7 f32 mode, 1 / 4 threads | 35 / 15 | 77 / 27 | 147 / 51 |

From S5 on, single measurements on this VM spread by 5–35 % between
processes, more than the effect of a step. Those steps were therefore
measured with `bench/ab.py`: the variants are generated under different
names (`--name MODEL@v1 --no-elem-fact`, …), compiled into one binary and
run interleaved in fresh processes for 5 rounds; the table gives the median
of each process's best step. Raw rounds: `bench/out/ab.jsonl`.

## S1: specialised kernel (`codegen/mace_codegen/kernelgen.py`)

* Layout: every irreps block of every per-node array is its own
  `[N][2l+1][K]` array (block-major, channel-minor). All equivariant linear
  maps become GEMMs over `N(2l+1)` rows and e3nn's `reshape_irreps`
  disappears.
* conv_tp: per path only the non-zero CG entries (20–33 % of the dense
  `(2l1+1)(2l2+1)(2l3+1)` tensor), contracted with Y first into a small
  `G[m1][m3]` per edge, then one pass over the channels.
* Symmetric contraction: the U tensors are **not** symmetric in their `i`
  indices (max asymmetry 0.67), but only their symmetric part contributes
  (`A ⊗ A ⊗ A` is symmetric), so the generator sums U over the permutations
  of each sorted index tuple and keeps the non-zero results: for the
  `0e+1o+2e+3o → 0e` contraction 276 terms over 77 monomials instead of the
  dense 94 208 entries (`L = 1`: ~1 700 terms over 290 monomials instead of
  626 688). Terms below 1e-13 of the tensor's largest entry are dropped
  (largest dropped: 8.9e-16 relative — rounding noise of the symmetrisation).
  Coefficients are literals in the code; channels are processed 8 at a time.

Gain 1.7–2.4x. The rest of the time was the radial MLP and the scalar
`gemm_nt` of the backward pass (70 % for MP-0 medium).

## S2: constant dimensions

`const K_` instead of a `black_box`ed run-time value: no measurable change
(±2 %, within noise). The code was bound by the scalar GEMM loops, whose
trip counts were already loop-invariant. Kept because S3 relies on it.

## S3: explicit SIMD with run-time dispatch (`runtime/src/simd.rs`)

`Isa` trait with `Scalar`, `Avx2` (+FMA) and `Avx512` implementations
(`std::arch`); every function of the generated kernel is expanded once per
ISA by a `macro_rules!` body with the matching `#[target_feature]`, and
`compute` dispatches on `is_x86_feature_detected!` (cached;
`MACE_RS_ISA=scalar|avx2|avx512` overrides). The radial MLP and all node
linears use a register-blocked GEMM (AVX-512: 8 rows × 16 columns, AVX2:
4 × 8); the backward pass multiplies by transposed copies of the weights
built once at first use (`WT_REGIONS`), so every GEMM is `A·B` with a
contiguous inner loop. The TP loops over channels with vectors, the
contraction works on 8-lane chunks (one zmm / two ymm).

AVX-512 is 2.4–3.9x faster than S2; on OFF23 small AVX2 is as fast as
AVX-512 (its GEMMs are smaller and it is bound by scalar `exp`, see S3c).

## S3b: subnormal weights (found while profiling S3)

MP-0 small spent 272 ms (38 %) in one 6-MFLOP GEMM. Its checkpoint holds
**305 800 subnormal float64 weights** (down to 5.9e-320) in the interaction
`linear` layers; every FMA with a subnormal operand takes a microcode
assist. Their contribution is ~1e-308 relative to O(1) sums, i.e. not
representable in a double-precision result, so the generator now writes
them as 0 into the weight blob (count recorded in `model.rs`;
`MACE_CODEGEN_KEEP_SUBNORMALS=1` keeps them for the A/B). Changing the
FPU's flush-to-zero mode instead was rejected: altering MXCSR behind LLVM's
back is unsound in Rust and would leak into the caller's thread.
MP-0 medium and OFF23 small have none. mace-torch evaluates the same
subnormal weights; that its MP-0 small is slower than one would expect
from its size may have the same cause (not verified).

## S3c: vectorised exp / SiLU

The radial MLP evaluates SiLU (and its derivative) ~1 150 times per edge
(3 hidden layers × 64 × (forward + recomputed forward + backward) × 2
layers). `Isa::exp` reduces by `ln 2`, evaluates the Taylor series to
degree 13 on `|r| ≤ ln2/2` (truncation < 5e-18) and scales by `2^n`
(`vscalefpd` on AVX-512, exponent bits on AVX2); measured error vs libm on
[-40, 40]: < 1e-15 relative (`simd::tests::vector_exp_is_accurate`). The
scalar path keeps libm. Gain 1.15–1.5x.

## S4: skin neighbour list (`runtime/src/verlet.rs`, `mace_rs.Session`)

The list is built with `r_max + skin` (default 1 Å) and reused while no atom
has moved more than `skin/2` and the cell, the periodicity and the atom
count are unchanged; every call extracts the active edges (`|v| < r_max`,
exactly the set a fresh build returns — `verlet::tests` checks this along a
random walk, `test_session_reuses_neighbor_list` checks energies and forces)
so the kernel never sees the skin edges. MD-like loop (`bench/bench_md.py`,
0.01 Å RMS displacement per step, MP-0 small): the neighbour-list share of a
step falls from 0.70 to 0.39 ms (192 atoms) and from 5.4 to 3.9 ms (1536
atoms), i.e. below 0.3 % of the step either way, invisible in the step time
(296 vs 284 ms and 2381 vs 2411 ms, within noise). Kept because it is free
and becomes relevant once the kernel is threaded; not a speed-up today.

## S5: fusing the last layer's backward into its forward

Everything downstream of the last layer's message sum (linear, contraction,
product, readout) is local to the receiving atom. Since the edges are
grouped by receiver, the kernel processes a block of receivers, finishes
their energies, immediately computes `dE/d(message)` for them, and runs the
edge backward while the block's TP weights are still in cache. The last
layer's radial MLP is evaluated once instead of twice (forward + recompute
in the backward). Earlier layers cannot be fused: their gradient depends on
the later layers.

Doing this one atom at a time made OFF23 small *slower* (120 → 128 ms):
the node-local linears became matrix-vector products that re-read every
weight per atom. Receivers are therefore processed in blocks sized so that
the block's TP weights take a fixed number of bytes; measured (E2 build,
1 thread):

| block budget | OFF23 small | MP-0 medium |
| ------------ | ----------- | ----------- |
| 0.5 MB | 82 ms | 448 ms |
| 1 MB   | 77 | 426 |
| **2 MB (default)** | **76** | 409 |
| 4 MB   | 94 | 393 |
| 8 MB   | 94 | 396 |

2 MB (= the per-core L2 of this CPU) is the default (`MACE_RS_FUSED_BYTES`
overrides): within 4 % of the best for MP-0 medium, 19 % better than 4 MB for
OFF23 small.

## E2 (additional): layer 0 factorised by element

Layer 0's node features are the element embedding, so the sender's
features depend only on its element `z`. With `w_e = H_e W3` (`H_e` the last
hidden activation of the radial MLP) the message of path `p` becomes

    msg_i[p, m, u] = sum_{z, q} S_i[z, q, p, m] (W3[q, p, u] x_z[u]),
    S_i[z, q, p, m] = sum_{e -> i, z_s = z} c_e H_e[q] G_e[p, m]

with `G_e[p, m]` the CG-contracted spherical harmonics. Per edge only
`64 x 16` multiply-adds remain; the last radial layer becomes one GEMM per
path over all nodes with inner dimension `64 x (number of elements
present)` (water: 128). Its backward is the transpose, and because layer 0's
input is constant no gradient flows back to the senders at all. Exact up to
round-off (same tests as every other step). Not in the original list of
optimisations; included because it removes the largest remaining per-edge
cost of layer 0 (`--no-elem-fact` disables it).

## S6: threads (rayon) and pooled buffers

Static, edge-balanced partitions (`kern::split_by_offsets`): every parallel
phase splits the receivers into one contiguous range per thread with about
equal `edges + atoms`. Phases: edge geometry; every node-wide GEMM (rows
split, `pgemm`); per-atom per-element linears (`pnode_gemm`); contraction
forward/backward; the element-factorised layer 0 (forward and backward); the
fused last layer, whose only scatter — the gradient sent back to the sender
atoms — goes to a per-thread buffer reduced in fixed order afterwards;
per-edge force gradients (followed by a serial scatter of `E` additions).
Results are bit-identical between runs for a fixed thread count and agree
with one thread to round-off (`test_threads_agree`). All closures that run
on the pool are written inside the per-ISA `#[target_feature]` functions,
so they inherit the vector ISA (checked: a closure inside a target-feature
function runs at the same speed as the function itself; inheritance is
lexical, so a closure created in a generic helper would *not*).

The first version scaled poorly on the 1536-atom box (OFF23 small 2 threads
1.09x, 4 threads 1.54x). Per-phase timers summed over threads showed the
element-factorised forward taking **3x more CPU time** on 4 threads than on
1, while its backward (the same arithmetic) scaled: the forward writes into
freshly allocated, never-touched arrays (`msg` alone is 19 MB there), and
the first-touch page faults of several threads serialise on the kernel's
memory-map lock. The runtime now hands out scratch arrays from a pool
(`kern::Buf`: zero-filled on reuse, returned on drop, capped at 4 GB), so a
repeated call (MD) touches no new pages; the remaining serial per-atom loops
were parallelised at the same time.

Water, E+F, f64, AVX-512 (`bench/run_step.py`, best of 3):

| system | model | 1 thread | 2 threads | 4 threads | speed-up (4) |
| ------ | ----- | -------- | --------- | --------- | ------------ |
| water 192  | OFF23 small | 71.6 ms | 42.2 ms | 27.5 ms | 2.6x |
| water 192  | MP-0 small  | 193 ms  | 108 ms  | 61.6 ms | 3.1x |
| water 192  | MP-0 medium | 396 ms  | 237 ms  | 121 ms  | 3.3x |
| water 1536 | OFF23 small | 569 ms  | 363 ms  | 209 ms  | 2.7x |
| water 1536 | MP-0 small  | 1700 ms | 789 ms  | 474 ms  | 3.6x |
| water 1536 | MP-0 medium | 3109 ms | 1732 ms | 845 ms  | 3.7x |

Before the buffer pool, water 1536 on 4 threads: OFF23 small 404 ms, MP-0
medium 1392 ms.

## S7: f32 mode

`compute(..., dtype="float32")` (`kern::Precision::F32`). The kernel body is
written once over an element type `F` and expanded for every (instruction
set, precision) pair: `Scalar`/`Avx2`/`Avx512` and
`ScalarF32`/`Avx2F32`/`Avx512F32` (16 lanes on AVX-512; the contraction's
8-lane chunk is one ymm; `exp` by a degree-7 series, < 4e-7 relative). In
f32: weights (converted once, values that would be f32-subnormal set to 0 —
MP-0 small has many), node features, messages, radial MLP, TP, contraction
and all their gradients. In f64 regardless: spherical harmonics and radial
functions are *evaluated* in f64 and stored as f32, the E0 sum and the sum
of atomic energies, the per-edge `dE/dr` and the force assembly. Keeping
those in f64 costs nothing measurable and is why the errors below stay at
the level of f32 rounding of O(1) quantities instead of growing with the
number of atoms or edges.

Precision loss, f32 vs the f64 kernel (`scripts/report_f32.py`, all ISAs
give the same picture; the f64 kernel itself agrees with mace-torch to
1e-14):

| model | system | atoms | ΔE per atom | ΔE relative | max \|ΔF\| | RMS ΔF | max \|F\| |
| ----- | ------ | ----- | ----------- | ----------- | ---------- | ------ | -------- |
| MACE-OFF23 small | molecule | 14 | 2.4e-7 eV | 2.2e-10 | 2.1e-5 eV/Å | 4.9e-6 | 17.2 |
| MACE-OFF23 small | water | 192 | 4.5e-9 | 6.5e-12 | 1.5e-6 | 3.1e-7 | 1.4 |
| MACE-MP-0 small  | molecule | 14 | 4.0e-7 | 8.7e-8 | 6.3e-6 | 2.4e-6 | 20.5 |
| MACE-MP-0 small  | water | 192 | 5.1e-8 | 1.1e-8 | 1.5e-6 | 3.7e-7 | 1.4 |
| MACE-MP-0 small  | SrTiO3 | 5000 | 9.8e-8 | 1.2e-8 | 4.8e-6 | 7.6e-7 | 1.9 |
| MACE-MP-0 medium | molecule | 14 | 3.3e-8 | 7.2e-9 | 3.5e-6 | 1.3e-6 | 19.3 |
| MACE-MP-0 medium | water | 192 | 8.5e-8 | 1.8e-8 | 2.4e-6 | 6.6e-7 | 1.3 |
| MACE-MP-0 medium | SrTiO3 | 5000 | 2.7e-8 | 3.4e-9 | 5.5e-6 | 7.8e-7 | 1.8 |
| rand-l1-res (test model) | water | 192 | 6.3e-8 | 6.9e-9 | 3.0e-6 | 7.9e-7 | 4.9 |

Worst case over every test system: 4.9e-7 eV/atom and 2.1e-5 eV/Å;
`tests/test_phase4_f32.py` guards 5e-6 eV/atom and 2e-4 eV/Å against
mace-torch f64. Speed: 2.0–2.7x over f64 on one thread (OFF23 small
72 → 35 ms, MP-0 medium 396 → 147 ms for 192 waters), 1.8–2.4x on four.
