"""ASE calculator backed by the generated Rust kernels.

    from mace_rs.calculator import MaceRsCalculator
    atoms.calc = MaceRsCalculator("mace-mp-0-small", threads=4, dtype="float64")

The model must have been compiled into this build of ``mace_rs`` (see
``mace_rs.available_models()``). A skin neighbour list (``skin`` Å, default
1.0) is kept between calls, so consecutive MD steps reuse it until an atom
has moved more than ``skin / 2``.
"""

from __future__ import annotations

import numpy as np
from ase.calculators.calculator import Calculator, all_changes

from ._mace_rs import Session, available_models


class MaceRsCalculator(Calculator):
    implemented_properties = ["energy", "free_energy", "forces", "energies"]

    def __init__(self, model: str, threads: int = 0, dtype: str = "float64", skin: float = 1.0, **kwargs):
        """``threads=0`` uses every core; ``dtype`` is ``float64`` or ``float32``."""
        super().__init__(**kwargs)
        if model not in available_models():
            raise ValueError(f"model {model!r} is not compiled in; available: {available_models()}")
        if dtype not in ("float64", "float32"):
            raise ValueError("dtype must be 'float64' or 'float32'")
        self.model = model
        self.threads = int(threads)
        self.dtype = dtype
        self.session = Session(model, skin=skin)
        self.last_timings = None

    def calculate(self, atoms=None, properties=("energy",), system_changes=all_changes):
        super().calculate(atoms, properties, system_changes)
        a = self.atoms
        want_forces = "forces" in properties
        out = self.session.compute(
            np.ascontiguousarray(a.positions, dtype=np.float64),
            [int(z) for z in a.numbers],
            np.asarray(a.cell.array, dtype=np.float64).ravel().tolist(),
            [bool(x) for x in a.pbc],
            forces=want_forces,
            threads=self.threads,
            dtype=self.dtype,
        )
        self.results["energy"] = out["energy"]
        self.results["free_energy"] = out["energy"]
        self.results["energies"] = np.asarray(out["node_energy"])
        if out["forces"] is not None:
            self.results["forces"] = np.asarray(out["forces"]).reshape(-1, 3)
        self.last_timings = out["timings"]
