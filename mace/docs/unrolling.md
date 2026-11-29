# How far to unroll: measured decision

The symmetric contraction is a sum, per output component and per correlation
order, of U-matrix terms `coefficient × monomial(A)`. The generator emits it in
one of two forms:

* **unrolled** (default): straight-line code, one `caxpy` per term with the
  coefficient as a literal;
* **table** (`--no-unroll`): one `static [(monomial index, coefficient); n]`
  per (output, order), iterated by a loop.

Both forms build the monomials as straight-line code, and the rest of the
kernel is the same. The question was whether the unrolled form makes the
generated code too large.

## Measurements

The two forms were generated side by side (`--name MODEL@unroll`,
`--name MODEL@tab --no-unroll`) and compiled into the same extension.

* Compile time is a release build of `mace-runtime` with just that model
  (`MACE_MODELS=…`), so the time covers one model's 8 kernels (AVX-512, AVX2,
  scalar and wasm, each in f64 and f32). It was measured once, on a 4-core
  VM.
* Machine code is the sum of the `nm` symbol sizes in that model's module of
  the built extension.
* Run time is water 192 at 1 thread in f64: the median of 5 interleaved
  rounds (`bench/ab.py`).

| model | form | `kernel.rs` lines | source bytes | compile | machine code | weights | water 192, 1 thread |
| ----- | ---- | ----------------- | ------------ | ------- | ------------ | ------- | ------------------- |
| MACE-OFF23 small | unrolled | 4 257 | 241 kB | 20.8 s | 2 361 KB | 7.1 MB | **77.2 ms** |
| MACE-OFF23 small | table | 3 251 | 200 kB | 18.6 s | 2 415 KB | 7.1 MB | 81.0 ms (0.95×) |
| MACE-MP-0 medium | unrolled | 10 219 | 589 kB | 128.2 s | 3 819 KB | 44.1 MB | **418.6 ms** |
| MACE-MP-0 medium | table | 6 458 | 435 kB | 82.9 s | 4 029 KB | 44.1 MB | 429.7 ms (0.97×) |

The stages that contain the contraction show where the time goes. These are
the best of 4 interleaved rounds × 3 steps, from `KernelOut.timings`:

| model | stage | unrolled | table |
| ----- | ----- | -------- | ----- |
| OFF small | layer 0 contraction, forward | 0.32 ms | 0.72 ms |
| OFF small | layer 0 contraction, backward | 4.06 ms | 4.38 ms |
| OFF small | layer 1 fused node pass (contraction + readout) | 4.29 ms | 4.64 ms |
| MP-0 medium | layer 0 contraction, forward | 35.3 ms | 44.1 ms |
| MP-0 medium | layer 0 contraction, backward | 11.9 ms | 17.0 ms |
| MP-0 medium | layer 1 fused node pass | 54.2 ms | 62.2 ms |

## Decision

**Keep full unrolling as the default.**

* Unrolling makes the contraction stages 1.1 to 2.2 times faster: 3 to 5 % of
  a whole step.
* It does not make the machine code larger: the table form is 2 to 5 %
  larger. The tables are short and have a fixed trip count. My guess is that
  LLVM ends up emitting about the same instructions for both forms; I have
  not checked the assembly.
* The binary size is set by the weights, not the code. For MP-0 medium the
  weights are 44 MB and the code for all 8 kernels is 3.8 MB. For megane's
  wasm build the weights are what matter, and f32 weights halve them.
* The only cost is compile time. MP-0 medium takes 128 s unrolled against
  83 s with tables (+55 %); OFF small barely changes.

`--no-unroll` stays as the switch for larger models (MP-0 large, or more
channels and a higher `max_ell`), where compile time grows with the number
of U terms. It costs at most about 5 % of run time on the models measured.

`--no-unroll` was broken after the f32 kernels were added: the tables are
`f64`, but the f32 ISAs need `F`. Nothing caught it because no test compiled
that form. Coefficients are now converted with `F::from_f64` where they are
used. CI now compiles these variants of the random models and checks them
against the generic engine on every ISA, in f64 and f32
(`test_generator_variant_matches_generic`):

* `rand-l1-res@tab` (`--no-unroll`);
* `rand-l1-res@plain` and `rand-l0-plain@plain`, with every optimisation
  flag off (`--no-const-dims --no-unroll --no-fuse --no-elem-fact`).

None of the generator's options can rot unnoticed now.
