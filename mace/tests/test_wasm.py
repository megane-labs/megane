"""Phase 5: the wasm32 (SIMD128) build gives the native results.

Build first:
    RUSTFLAGS="-C target-feature=+simd128" cargo build --release -p mace-wasm \
        --target wasm32-unknown-unknown
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
WASM = ROOT / "target" / "wasm32-unknown-unknown" / "release" / "mace_wasm.wasm"
mace_rs = pytest.importorskip("mace_rs")


def _cases():
    from mace_codegen import systems

    out = []
    for name in mace_rs.available_models():
        if name.startswith("mace-mp"):
            atoms_list = [systems.water_box(8, seed=4), systems.srtio3((2, 2, 2), rattle=0.05, seed=6)]
        else:
            atoms_list = [systems.water_box(8, seed=4), systems.random_molecule(14, seed=3)]
        for atoms in atoms_list:
            for f32 in (False, True):
                out.append((name, atoms, f32))
    return out


@pytest.mark.skipif(not WASM.exists(), reason="wasm module not built")
@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_wasm_matches_native(tmp_path):
    cases = _cases()
    payload = {
        "cases": [
            {
                "model": name,
                "positions": atoms.positions.ravel().tolist(),
                "numbers": [int(z) for z in atoms.numbers],
                "cell": np.asarray(atoms.cell.array, float).ravel().tolist(),
                "pbc": [bool(x) for x in atoms.pbc],
                "f32": f32,
            }
            for name, atoms, f32 in cases
        ]
    }
    inp = tmp_path / "in.json"
    inp.write_text(json.dumps(payload))
    res = subprocess.run(["node", str(ROOT / "tests" / "wasm" / "run.mjs"), str(WASM), str(inp)], capture_output=True, text=True, check=True)
    out = json.loads(res.stdout)
    assert out["simd128"], "wasm module was built without SIMD128"
    checked = 0
    for (name, atoms, f32), r in zip(cases, out["results"]):
        if "error" in r:  # model not compiled into the wasm build
            continue
        assert r["rc"] == 0, r
        native = mace_rs.Model(name).compute(
            np.ascontiguousarray(atoms.positions),
            atoms.numbers.tolist(),
            np.asarray(atoms.cell.array, float).ravel().tolist(),
            [bool(x) for x in atoms.pbc],
            forces=True,
            dtype="float32" if f32 else "float64",
        )
        e_tol, f_tol = (1e-11, 1e-9) if not f32 else (2e-6, 1e-4)
        assert abs(r["energy"] - native["energy"]) <= e_tol * max(1.0, abs(native["energy"])), (name, f32)
        fw, fn = np.array(r["forces"]), np.array(native["forces"])
        assert np.max(np.abs(fw - fn)) <= f_tol * max(1.0, np.abs(fn).max()), (name, f32)
        checked += 1
    assert checked > 0
