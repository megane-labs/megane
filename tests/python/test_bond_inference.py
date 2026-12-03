"""Per-frame distance-based bond inference across a trajectory.

Demonstrates that ``bonds="distance"`` in :func:`megane.view_traj` yields
different bond sets when atoms move far enough apart: a bond is present at
the first frame and absent at the last frame of ``bond_change.traj``.
"""

from pathlib import Path

import numpy as np
import pytest

from megane import megane_parser
from megane.parsers.traj import load_traj

FIXTURES = Path(__file__).parent.parent / "fixtures"


def _bond_set(elements: np.ndarray, positions: np.ndarray, **kwargs) -> set[tuple[int, int]]:
    bonds = megane_parser.infer_bonds_distance(elements, positions, **kwargs)
    return {(int(a), int(b)) for a, b in bonds}


def test_bonds_change_across_trajectory():
    structure, trajectory = load_traj(str(FIXTURES / "bond_change.traj"))

    assert trajectory.n_frames == 5
    assert structure.n_atoms == 2

    elements = structure.elements

    first = _bond_set(elements, trajectory.get_frame(0))
    last = _bond_set(elements, trajectory.get_frame(trajectory.n_frames - 1))

    assert first == {(0, 1)}, "frame 0: H-H at 0.74 Å should produce one bond"
    assert last == set(), "last frame: H-H at 3.0 Å should produce no bonds"
    assert first != last, "bond set must differ between frames"


def test_bonds_monotonic_break():
    """As the H-H distance grows, the bond should disappear and not reappear."""
    structure, trajectory = load_traj(str(FIXTURES / "bond_change.traj"))
    elements = structure.elements

    had_bond = [
        bool(_bond_set(elements, trajectory.get_frame(i)))
        for i in range(trajectory.n_frames)
    ]
    assert had_bond[0] is True
    assert had_bond[-1] is False
    # Once the bond breaks, it stays broken for subsequent frames.
    broken_at = had_bond.index(False)
    assert all(b is False for b in had_bond[broken_at:])


def test_covalent_radius_criterion_options():
    """Al–C at 1.96 Å bonds at the default criterion (cutoff (1.21 + 0.76) × 1.3);
    shrinking Al's radius or the scale drops it, and two metals bond only on request."""
    al_c = np.array([[0.0, 0.0, 0.0], [1.96, 0.0, 0.0]], dtype=np.float32)
    elements = np.array([13, 6], dtype=np.uint8)
    assert _bond_set(elements, al_c) == {(0, 1)}
    # (0.6 + 0.76) × 1.3 = 1.77 Å.
    assert _bond_set(elements, al_c, radii={13: 0.6}) == set()
    assert _bond_set(elements, al_c, scale=0.9) == set()

    cu_cu = np.array([[0.0, 0.0, 0.0], [2.55, 0.0, 0.0]], dtype=np.float32)
    cu = np.array([29, 29], dtype=np.uint8)
    assert _bond_set(cu, cu_cu) == set()
    assert _bond_set(cu, cu_cu, metal_metal=True) == {(0, 1)}


def test_legacy_vdw_radius_set():
    """The vdW set reproduces the pre-covalent criterion: Al–C at 1.96 Å is out
    of range ((1.54 + 1.70) × 0.6 = 1.944 Å) and metal pairs bond."""
    al_c = np.array([[0.0, 0.0, 0.0], [1.96, 0.0, 0.0]], dtype=np.float32)
    elements = np.array([13, 6], dtype=np.uint8)
    assert _bond_set(elements, al_c, radius_set="vdw") == set()
    assert _bond_set(elements, al_c, radius_set="vdw", scale=0.7) == {(0, 1)}
    assert _bond_set(elements, al_c, radius_set="vdw", radii={13: 1.8}) == {(0, 1)}

    cu_cu = np.array([[0.0, 0.0, 0.0], [2.2, 0.0, 0.0]], dtype=np.float32)
    cu = np.array([29, 29], dtype=np.uint8)
    assert _bond_set(cu, cu_cu, radius_set="vdw") == {(0, 1)}

    with pytest.raises(ValueError, match="radius_set"):
        megane_parser.infer_bonds_distance(elements, al_c, radius_set="ionic")


def test_infer_bonds_distance_rejects_mismatched_shapes():
    with pytest.raises(ValueError, match="does not match"):
        megane_parser.infer_bonds_distance(
            np.array([6], dtype=np.uint8), np.zeros((2, 3), dtype=np.float32)
        )
