# Phase 3: forces by a hand-written backward pass

`generic::backward` (runtime/src/generic.rs) is reverse-mode differentiation
written out by hand: no autodiff library, no tape of operations — just the
adjoint of each forward step, in reverse order.

```
E = sum_i E0[z_i] + s * sum_i sum_t y_i^t + N * shift        (s = 1 for plain MACE)

for t = T-1 .. 0:
  gh      += s * d readout_t / dh^{t+1}            (linear, or W1^T (s_act silu'(z) * W2^T))
  gB       = product_linear^T gh                   ; gsc = gh  (residual, use_sc)
  gA       = contraction adjoint                    (recursive contraction run backwards:
                                                      y_nu = cur + T_nu  =>  g_cur passes through,
                                                      cur = y . a        =>  g_y = g_cur a,  ga += g_cur . y)
  gL       = reshape^T gA ; plain block: gL = skip^T gL ; gL /= avg_num_neighbors
  gM       = linear^T gL
  per edge e = (s -> r):
     recompute w_e = MLP(f_e) (keeping the hidden pre-activations), w_e *= cut_e if needed
     gw_e, g hup_s, gY_e from the uvu TP adjoint with g = gM[r]
     g cut_e += gw_e . w_raw ; gw_e *= cut_e          (cutoff applied to TP weights)
     g f_e   += MLP adjoint (W^T, silu')
  gh^t = linear_up^T g hup + skip^T gsc              (residual block)
per edge: dE/dv = P_T(u) (sum_c gY_c grad_u Y_c) / |v|  +  (gf . df/dr + g cut . cut'(r)) u
          with P_T = I - u u^T (Y depends on u = v/|v| only), df/dr from the Bessel and
          envelope derivatives; v = r_recv - r_send + shift  =>  F_recv -= dE/dv, F_send += dE/dv
```

Memory: the forward keeps the node features entering each layer, the
`linear_up` outputs, the reshaped interaction outputs and the dense
contraction tables; per-edge radial MLPs are recomputed in the backward
rather than stored (for MACE-MP-0 medium the TP weights alone would be
1280 doubles per edge, ~1.4 GB for the 1536-atom water box).

## Result (`scripts/report_phase3.py`)

Worst over the Phase 1 systems (molecule, PBC water, triclinic crystal /
SrTiO3). The finite difference is a 4-point central stencil, `h = 1e-3 Å`,
on the interaction energy (`E - Σ E0`; with the E0 constants included the
round-off of a 1.3e5 eV total would dominate the difference), so its own
truncation error is O(h⁴ f⁽⁵⁾).

| Model | max \|F − F_torch\| (eV/Å) | max \|F\| | max \|F − F_fd\| |
| ----- | -------------------------- | --------- | ---------------- |
| rand-l0-res      | 1.5e-14 | 4.8  | 1.7e-10 |
| rand-l0-plain    | 4.0e-15 | 1.1  | 7.3e-11 |
| rand-l1-res      | 1.6e-14 | 4.5  | 2.8e-10 |
| rand-l1-plain    | 8.0e-15 | 5.2  | 8.6e-11 |
| rand-l1-res-mace | 3.1e-16 | 0.2  | 3.8e-12 |
| rand-l1-res-p6   | 1.7e-14 | 3.9  | 2.4e-10 |
| MACE-MP-0 small  | 3.6e-14 | 20.5 | 4.0e-08 |
| MACE-MP-0 medium | 2.1e-14 | 19.3 | 1.3e-07 |
| MACE-OFF23 small | 6.7e-14 | 17.2 | 1.9e-09 |

The gate is 1e-8 eV/Å against torch; the finite-difference column is
limited by the stencil, not the backward pass (it shrinks as `h⁴`). The net
force vanishes to round-off (translation invariance) — checked in
`tests/test_phase3_forces.py`.

The random test models' ScaleShift scale was raised from 1.37 to 21 in this
phase so that their forces are O(1–5) eV/Å; at the old scale (|F| ≤ 0.3) an
absolute force tolerance said little.

## Speed of the generic engine (the Phase 4 baseline)

Water, 192 atoms, energy + forces, f64, 1 thread, neighbour list included
(mace-torch timed without its neighbour list):

| Model | mace-torch | Rust generic |
| ----- | ---------- | ------------ |
| MACE-OFF23 small | 1.25 s | 1.32 s |
| MACE-MP-0 small  | 3.40 s | 3.64 s |
| MACE-MP-0 medium | 8.77 s | 6.51 s |
