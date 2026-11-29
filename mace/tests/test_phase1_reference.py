"""Phase 1: the NumPy forward pass, fed only the extracted ModelSpec,
reproduces every mace-torch intermediate and the energy to 1e-12."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import load_spec, load_torch_model, model_params, systems_for

TOL = 1e-12


def _err(a, b):
    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    assert a.shape == b.shape, (a.shape, b.shape)
    if a.size == 0:
        return 0.0
    # Absolute error measured against the tensor's own scale (values O(1)
    # pass on absolute error; large tensors, e.g. total energies of
    # hundreds of eV, on error relative to their magnitude).
    return float(np.max(np.abs(a - b)) / max(1.0, float(np.max(np.abs(b)))))


@pytest.mark.parametrize("name", model_params())
def test_spec_roundtrip(name, tmp_path):
    from mace_codegen import spec as specmod

    spec = load_spec(name)
    path = tmp_path / "spec.npz"
    specmod.save_spec(spec, path)
    back = specmod.load_spec(path)
    assert back.z_table == spec.z_table
    assert len(back.layers) == len(spec.layers)
    for la, lb in zip(spec.layers, back.layers):
        assert [str(i) for i in la.target_irreps] == [str(i) for i in lb.target_irreps]
        for pa, pb in zip(la.tp.paths, lb.tp.paths):
            np.testing.assert_array_equal(pa.cg, pb.cg)
        for ca, cb in zip(la.contractions, lb.contractions):
            for ua, ub in zip(ca.u, cb.u):
                np.testing.assert_array_equal(ua, ub)


@pytest.mark.parametrize("name", model_params())
def test_intermediates_match_torch(name):
    from mace_codegen.reference import forward
    from mace_codegen.torchref import build_graph, run_torch, species_index

    model = load_torch_model(name)
    spec = load_spec(name)
    for sys_name, atoms in systems_for(name).items():
        graph = build_graph(atoms, spec.r_max)
        out_t, acts_t = run_torch(model, atoms, graph, compute_force=False)
        out_n = forward(
            spec,
            atoms.positions,
            species_index(model, atoms.numbers),
            graph["edge_index"],
            graph["shifts"],
        )
        acts_n = out_n["intermediates"]
        missing = sorted(set(acts_t) - set(acts_n))
        assert not missing, f"reference does not produce {missing}"
        worst = {k: _err(acts_n[k], acts_t[k]) for k in acts_t}
        bad = {k: v for k, v in worst.items() if v > TOL}
        assert not bad, f"{sys_name}: {bad}"
        e_err = abs(out_n["energy"] - out_t["energy"]) / max(1.0, abs(out_t["energy"]))
        assert e_err < TOL, (sys_name, out_n["energy"], out_t["energy"])
        assert _err(out_n["node_energy"], out_t["node_energy"]) < TOL


@pytest.mark.parametrize("name", model_params())
def test_extraction_confirms_layout(name):
    """The probes behind the spec must have confirmed their structure:
    spherical harmonics are fitted exactly by homogeneous polynomials and
    every linear map has exact (W x identity) block structure."""
    spec = load_spec(name)
    checks = spec.source["checks"]
    assert checks["sh_fit_residual"] < 1e-14
    assert checks["max_block_residual"] < 1e-13
    assert checks["max_module_error"] < 1e-13


@pytest.mark.parametrize("name", model_params())
def test_spec_blocks_are_per_path(name):
    """`linear` consumes the TP output block by block, whatever the
    checkpoint stored (older ones store the irreps simplified)."""
    spec = load_spec(name)
    for layer in spec.layers:
        assert [str(i) for i in layer.linear.irreps_in] == [str(i) for i in layer.tp.irreps_out]
        K = layer.tp.irreps_out[0].mul
        assert all(i.mul == K for i in layer.linear.irreps_in)
