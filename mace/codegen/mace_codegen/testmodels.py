"""Small randomly initialised MACE models used as test fixtures.

They mirror the foundation-model architecture (``max_ell`` 3, correlation 3,
two interactions, Bessel x polynomial cutoff radial embedding) but are small
enough to run the per-module comparisons in milliseconds. Every model is fully
determined by its name, so CI regenerates byte-identical weights.
"""

from __future__ import annotations

import dataclasses
from pathlib import Path

import numpy as np

ELEMENTS_HCNO = (1, 6, 7, 8)


@dataclasses.dataclass(frozen=True)
class RandomModelConfig:
    name: str
    hidden_irreps: str
    first_block: str  # "residual" | "plain"
    seed: int
    scale_shift: bool = True
    num_bessel: int = 8
    num_polynomial_cutoff: int = 5
    radial_mlp: tuple[int, ...] = (64, 64, 64)
    r_max: float = 5.0
    max_ell: int = 3
    correlation: int = 3
    num_interactions: int = 2
    avg_num_neighbors: float = 9.3
    elements: tuple[int, ...] = ELEMENTS_HCNO


# The four combinations the task asks for (hidden irreps x first block type),
# plus a plain MACE (no scale/shift) and a variant with different radial sizes
# so the generator is not accidentally tied to one set of dimensions.
RANDOM_MODELS: dict[str, RandomModelConfig] = {
    c.name: c
    for c in [
        RandomModelConfig("rand-l0-res", "32x0e", "residual", seed=1),
        RandomModelConfig("rand-l0-plain", "32x0e", "plain", seed=2),
        RandomModelConfig("rand-l1-res", "32x0e+32x1o", "residual", seed=3),
        RandomModelConfig("rand-l1-plain", "32x0e+32x1o", "plain", seed=4),
        RandomModelConfig(
            "rand-l1-res-mace",
            "32x0e+32x1o",
            "residual",
            seed=5,
            scale_shift=False,
        ),
        RandomModelConfig(
            "rand-l1-res-p6",
            "16x0e+16x1o",
            "residual",
            seed=6,
            num_bessel=6,
            num_polynomial_cutoff=6,
            radial_mlp=(24, 16),
            r_max=4.2,
        ),
    ]
}


def build_random_model(cfg: RandomModelConfig):
    """Construct (but do not save) a float64 random model for ``cfg``."""
    import torch
    from e3nn import o3
    from mace import modules

    torch.manual_seed(cfg.seed)
    rng = np.random.default_rng(cfg.seed)
    n_elem = len(cfg.elements)
    blocks = {
        "residual": "RealAgnosticResidualInteractionBlock",
        "plain": "RealAgnosticInteractionBlock",
    }
    prev = torch.get_default_dtype()
    torch.set_default_dtype(torch.float64)
    try:
        kwargs = dict(
            r_max=cfg.r_max,
            num_bessel=cfg.num_bessel,
            num_polynomial_cutoff=cfg.num_polynomial_cutoff,
            max_ell=cfg.max_ell,
            interaction_cls=modules.interaction_classes[
                "RealAgnosticResidualInteractionBlock"
            ],
            interaction_cls_first=modules.interaction_classes[blocks[cfg.first_block]],
            num_interactions=cfg.num_interactions,
            num_elements=n_elem,
            hidden_irreps=o3.Irreps(cfg.hidden_irreps),
            MLP_irreps=o3.Irreps("16x0e"),
            atomic_energies=rng.uniform(-10.0, -1.0, size=n_elem),
            avg_num_neighbors=cfg.avg_num_neighbors,
            atomic_numbers=list(cfg.elements),
            correlation=cfg.correlation,
            gate=torch.nn.functional.silu,
            radial_MLP=list(cfg.radial_mlp),
        )
        if cfg.scale_shift:
            model = modules.ScaleShiftMACE(
                atomic_inter_scale=1.37, atomic_inter_shift=-0.21, **kwargs
            )
        else:
            model = modules.MACE(**kwargs)
    finally:
        torch.set_default_dtype(prev)
    return model.double().eval()


def ensure_random_model(name: str, directory: Path) -> Path:
    """Write ``<directory>/<name>.model`` if it is missing and return its path."""
    import torch

    path = Path(directory) / f"{name}.model"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        model = build_random_model(RANDOM_MODELS[name])
        tmp = path.with_suffix(".part")
        torch.save(model, tmp)
        tmp.rename(path)
    return path
