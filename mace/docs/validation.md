# Validation (run in CI: `.github/workflows/mace.yml`)

| What | Test | Systems | Gate | Measured worst |
| ---- | ---- | ------- | ---- | -------------- |
| intermediates vs mace-torch | `test_phase1_reference.py` | molecule, PBC water, triclinic / SrTiO3 | 1e-12 (scale-relative) | 4.6e-14 |
| energy vs mace-torch (generic engine) | `test_phase2_rust_energy.py` | same + slab, wire (neighbour list) | 1e-10 relative | 6.6e-16 |
| neighbour list vs matscipy | `test_phase2_rust_energy.py` | 7 systems, 2 cutoffs | identical `(i, j, S)` sets | identical |
| forces vs mace-torch (generic) | `test_phase3_forces.py` | Phase 1 systems | 1e-8 eV/Å | 6.7e-14 |
| forces vs finite differences | `test_phase3_forces.py` | Phase 1 systems | 1e-6 (relative to max \|F\|) | 1.3e-7 eV/Å (stencil truncation) |
| specialised kernel vs torch / generic | `test_phase4_kernel.py` | Phase 1 systems, every ISA | 1e-10 / 1e-8; 1e-12 vs generic | — |
| threads | `test_threads_agree` | 81 atoms, 1/2/4 threads | 1e-12; bit-identical per thread count | — |
| skin neighbour list | `test_session_reuses_neighbor_list` | random walk | 1e-12 | — |
| f32 vs torch f64 | `test_phase4_f32.py` | Phase 1 systems, every ISA | 5e-6 eV/atom, 2e-4 eV/Å | 4.9e-7 eV/atom, 2.1e-5 eV/Å |
| rotation + translation | `test_validation.py` | Phase 1 systems, 3 random R, t; cell rotated with the atoms | E 1e-12 rel, F 1e-10 (f64); 1e-6, 2e-4 (f32) | — |
| permutation of atoms | `test_validation.py` | Phase 1 systems | 1e-12 / 1e-10 | — |
| NVE energy conservation | `test_validation.py` (`-m slow`) | 32 waters, 300 K, 0.5 fs, ASE VelocityVerlet + `MaceRsCalculator` | fluctuation and drift < 5 meV/atom (/ps) | below |
| wasm32 SIMD128 vs native | `test_wasm.py` | water, molecule / SrTiO3, f64 + f32 | 1e-11 / 1e-9 (f64) | — |

## NVE

32 TIP3P-geometry waters (96 atoms, 1 g/cm³), Maxwell-Boltzmann at 300 K,
zero total momentum, velocity Verlet with 0.5 fs, 1000 steps (0.5 ps),
neighbour list with a 1 Å skin (rebuilt ~every 8 steps). `max - min` of the
total energy and the slope of a linear fit, per atom:

| model | dtype | fluctuation (meV/atom) | drift (meV/atom/ps) |
| ----- | ----- | ---------------------- | ------------------- |
| MACE-OFF23 small | f64 | 1.31 | -0.56 |
| MACE-OFF23 small | f32 | 1.29 | -0.50 |
| MACE-MP-0 small  | f64 | 1.09 | -0.68 |
| MACE-MP-0 small  | f32 | 0.73 | -0.19 |
| MACE-MP-0 medium | f64 | 0.59 | -0.35 |
| MACE-MP-0 medium | f32 | 0.93 | -0.63 |

The fluctuation is set by the 0.5 fs step on flexible O-H bonds (period
~9 fs); f32 and f64 are indistinguishable. The randomly initialised test
models are excluded: they have no stable minimum and their "water" flies
apart (first attempt: 1.6 eV/atom, 150 list rebuilds in 400 steps), which
says nothing about the kernels.
