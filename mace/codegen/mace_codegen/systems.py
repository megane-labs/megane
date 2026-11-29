"""Atomic systems used by the tests and benchmarks (ASE ``Atoms``)."""

from __future__ import annotations

import numpy as np


def random_molecule(n_atoms: int = 14, elements=(1, 6, 7, 8), seed: int = 0, min_dist=0.95):
    """Random non-periodic cluster with a minimum interatomic distance."""
    from ase import Atoms

    rng = np.random.default_rng(seed)
    side = (n_atoms * 9.0) ** (1.0 / 3.0)
    pos: list[np.ndarray] = []
    while len(pos) < n_atoms:
        p = rng.uniform(0.0, side, size=3)
        if all(np.linalg.norm(p - q) >= min_dist for q in pos):
            pos.append(p)
    numbers = rng.choice(np.asarray(elements), size=n_atoms)
    return Atoms(numbers=numbers, positions=np.array(pos), pbc=False)


def water_box(n_molecules: int = 8, seed: int = 0, density_g_cm3: float = 1.0, jitter=0.0):
    """Periodic cubic box of randomly oriented rigid TIP3P-geometry waters.

    Molecules are placed on a jittered simple-cubic grid (so no two overlap)
    with random orientations; the box edge follows from the density.
    """
    from ase import Atoms
    from scipy.spatial.transform import Rotation

    rng = np.random.default_rng(seed)
    mass_g = n_molecules * 18.01528 / 6.02214076e23
    edge = (mass_g / density_g_cm3) ** (1.0 / 3.0) * 1e8  # Angstrom
    per_side = int(np.ceil(n_molecules ** (1.0 / 3.0)))
    spacing = edge / per_side
    oh, angle = 0.9572, np.deg2rad(104.52)
    local = np.array(
        [
            [0.0, 0.0, 0.0],
            [oh, 0.0, 0.0],
            [oh * np.cos(angle), oh * np.sin(angle), 0.0],
        ]
    )
    sites = [
        (np.array([i, j, k]) + 0.5) * spacing
        for i in range(per_side)
        for j in range(per_side)
        for k in range(per_side)
    ]
    order = rng.permutation(len(sites))[:n_molecules]
    positions, numbers = [], []
    for idx in order:
        rot = Rotation.random(random_state=rng.integers(1 << 31)).as_matrix()
        centre = sites[idx] + rng.uniform(-jitter, jitter, size=3)
        positions.extend(local @ rot.T + centre)
        numbers.extend([8, 1, 1])
    return Atoms(numbers=numbers, positions=np.array(positions), cell=np.eye(3) * edge, pbc=True)


def triclinic_crystal(elements=(1, 6, 7, 8), n_atoms: int = 10, seed: int = 0):
    """Small random periodic cell with a skewed (triclinic) lattice."""
    from ase import Atoms

    rng = np.random.default_rng(seed)
    cell = np.array([[4.6, 0.0, 0.0], [1.3, 4.9, 0.0], [-0.8, 1.1, 5.3]])
    frac: list[np.ndarray] = []
    while len(frac) < n_atoms:
        f = rng.uniform(0, 1, size=3)
        ok = True
        for g in frac:
            d = f - g
            d -= np.round(d)
            if np.linalg.norm(d @ cell) < 1.1:
                ok = False
                break
        if ok:
            frac.append(f)
    numbers = rng.choice(np.asarray(elements), size=n_atoms)
    return Atoms(numbers=numbers, scaled_positions=np.array(frac), cell=cell, pbc=True)


def srtio3(repeat=(2, 2, 2), a: float = 3.905, rattle: float = 0.0, seed: int = 0):
    """Cubic perovskite SrTiO3 supercell (5 atoms per unit cell)."""
    from ase import Atoms

    unit = Atoms(
        "SrTiO3",
        scaled_positions=[
            [0, 0, 0],
            [0.5, 0.5, 0.5],
            [0.5, 0.5, 0.0],
            [0.5, 0.0, 0.5],
            [0.0, 0.5, 0.5],
        ],
        cell=np.eye(3) * a,
        pbc=True,
    )
    atoms = unit.repeat(repeat)
    if rattle:
        atoms.rattle(stdev=rattle, seed=seed)
    return atoms


def srtio3_n(n_target: int = 5000, rattle: float = 0.02, seed: int = 0):
    """SrTiO3 supercell with roughly ``n_target`` atoms (n x n x m repeats)."""
    cells = n_target / 5
    n = int(round(cells ** (1 / 3)))
    m = max(1, int(round(cells / (n * n))))
    return srtio3((n, n, m), rattle=rattle, seed=seed)
