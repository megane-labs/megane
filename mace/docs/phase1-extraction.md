# Phase 1: extraction and the NumPy reference

## What was re-checked in the mace-torch 0.3.17 source

All of these were confirmed by reading the installed source
(`mace/modules/{models,blocks,radial,irreps_tools,symmetric_contraction,utils}.py`,
`mace/data/neighborhood.py`, e3nn 0.4.4) *and* by the extraction probes below.

| Item | Finding |
| ---- | ------- |
| edge vector | `vectors = positions[receiver] - positions[sender] + shifts`, `edge_index[0]` = sender, `[1]` = receiver; messages are `scatter_sum` over the receiver. |
| neighbour list | matscipy `neighbour_list("ijS")`; self-edges are removed only when the shift is zero, so an atom does interact with its own periodic images. `shifts = unit_shifts @ cell`. |
| spherical harmonics | `o3.SphericalHarmonics(lmax, normalize=True, normalization="component")`: homogeneous degree-`l` polynomials of `r/|r|` times `sqrt(2l+1)`; e3nn's polar axis is `y`. |
| radial features | `BesselBasis` (`prefactor * sin(w_n r) / r`) times `PolynomialCutoff(p)`. **Differs from the task description:** `bessel_weights` is a *buffer* (`trainable=False` is the default and `RadialEmbeddingBlock` does not override it) in every model examined, not a learned parameter. The extractor reads whatever value is stored, so it does not matter for inference. |
| `apply_cutoff` | Models pickled before the attribute existed have no `apply_cutoff`; the forward then multiplies the Bessel features by the envelope. With `apply_cutoff=False` the envelope multiplies the TP weights instead. Both paths are supported. |
| radial MLP | e3nn `FullyConnectedNet`: hidden layers `cst * silu(x @ W / sqrt(fan_in))` with `cst` the `normalize2mom` constant (stored on the module as `act.cst`), last layer linear, no biases. |
| interaction | `linear_up` → `conv_tp` (uvu, one weight per channel and path from the radial MLP) → `scatter_sum` → `linear` → `/ avg_num_neighbors`. Plain first block: `skip_tp(message, attrs)` afterwards; residual: `sc = skip_tp(node_feats, attrs)` returned for the product block. |
| product | `SymmetricContraction` with buffers `U_matrix_ν` and per-element weights; `weights_max` is ν = correlation, `weights[i]` is ν = correlation-1-i. Then `linear`, then `+ sc` if `use_sc`. |
| readouts | `LinearReadoutBlock` for every layer but the last, `NonLinearReadoutBlock` (linear → `normalize2mom(silu)` → linear) last. |
| ScaleShiftMACE | `E = sum E0 + sum_i (scale * (sum_t e_i^t + pair_i) + shift)`; the shift is added per atom. Forces come from the interaction energy only (E0 is constant). |

Foundation models (all `ScaleShiftMACE`, correlation 3, `PolynomialCutoff(p=5)`, no ZBL, no distance transform, one head):

| Model | first block | hidden irreps | elements | r_max | Bessel | params |
| ----- | ----------- | ------------- | -------- | ----- | ------ | ------ |
| MACE-MP-0 small  | residual | 128x0e | 89 | 6.0 | 10 | 3.85 M |
| MACE-MP-0 medium | residual | 128x0e+128x1o | 89 | 6.0 | 10 | 4.69 M |
| MACE-OFF23 small | plain    | 96x0e | 10 | 4.5 | 8  | 0.69 M |

## How each piece is extracted without assuming conventions

* **Linear maps** (`o3.Linear`, embedding, readouts, and `skip_tp` — a tensor
  product with the one-hot element attributes, i.e. a per-element linear map):
  the module is evaluated on the identity matrix. The measured matrix must
  have exact `W ⊗ I_{2l+1}` structure inside each same-irrep block (and be
  exactly zero between different irreps) when the feature vector is read in
  mul_ir layout; this both measures `W` with all path normalisation folded in
  and *proves* the layout. The worst deviation from the block structure is
  0 (exact) in every model.
* **conv_tp**: for every instruction, one-hot node features (channel 0, each
  `m1`), one-hot spherical harmonics (each `m2`) and a one-hot weight give the
  coupling tensor `cg[m1, m2, m3]` including Wigner-3j, path and irrep
  normalisation. The probe also checks that nothing leaks into other outputs,
  and the full reconstruction is compared against the module on random input.
* **Spherical harmonics**: least-squares fit with all degree-`l` monomials of
  the normalised vector on 5000 random (unnormalised) vectors; coefficients
  below 1e-12 are set to exactly 0. Residual 9.3e-15.
* **reshape_irreps**: probed with `arange`; must equal `[N, K, Σ(2l+1)]`
  with each irrep's `[mul, 2l+1]` block concatenated along the last axis.
* **Radial MLP, U matrices, product weights, scale/shift, E0**: read from the
  module (scale/shift and E0 by evaluating the module), then the
  reconstruction is compared against the module on random inputs.

Every check's residual is stored in `spec.source["checks"]` and the test
suite asserts on it.

## Result

`tests/test_phase1_reference.py` runs the NumPy forward (`reference.py`,
which sees only the `ModelSpec`) and mace-torch on the same graph and compares
every intermediate captured by forward hooks (embedding, SH, edge features,
and per layer: `linear_up`, TP weights, per-edge messages, `linear`,
`skip_tp`, interaction output, `sc`, contraction, product output; every
readout; node energies; total energy).

Systems: random HCNO molecule, periodic water box (8 molecules, box smaller
than 2 r_max so atoms see their own images), triclinic HCNO crystal, and for
MACE-MP a rattled 2x2x2 SrTiO3. Error is `max|a-b| / max(1, max|b|)`
(`scripts/report_phase1.py`):

| Model | worst intermediate | energy (relative) |
| ----- | ------------------ | ----------------- |
| rand-l0-res      | 7.2e-15 | 1.4e-16 |
| rand-l0-plain    | 7.2e-15 | 2.1e-16 |
| rand-l1-res      | 6.3e-15 | 2.9e-16 |
| rand-l1-plain    | 7.4e-15 | 2.5e-16 |
| rand-l1-res-mace | 6.3e-15 | 1.4e-16 |
| rand-l1-res-p6   | 7.1e-15 | 1.7e-16 |
| MACE-MP-0 small  | 4.6e-14 | 1.9e-15 |
| MACE-MP-0 medium | 3.2e-14 | 2.0e-15 |
| MACE-OFF23 small | 2.1e-14 | 4.4e-16 |

## Open item

Twice (out of roughly twenty fresh processes) the radial-embedding check
in the extractor saw a 2.6e-9 difference between `torch` and NumPy on the
first model extracted in a process; it never reproduced in 30+ further
runs, including 12 concurrent ones. The cause is not identified. The check
now reports the radius, basis index and both values, so the next occurrence
will show where it comes from. It does not affect the reference itself
(the comparison in the test suite always passed).
