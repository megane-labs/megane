from __future__ import annotations

import os
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "models"

FOUNDATION = {
    "mace-mp-0-small": "mace-mp-0-small.model",
    "mace-mp-0-medium": "mace-mp-0-medium.model",
    "mace-off23-small": "mace-off23-small.model",
}


def random_model_names():
    from mace_codegen.testmodels import RANDOM_MODELS

    return list(RANDOM_MODELS)


def model_path(name: str) -> Path:
    from mace_codegen.testmodels import RANDOM_MODELS, ensure_random_model

    if name in RANDOM_MODELS:
        return ensure_random_model(name, MODELS)
    path = MODELS / FOUNDATION[name]
    if not path.exists():
        if os.environ.get("MACE_REQUIRE_FOUNDATION"):
            raise FileNotFoundError(path)
        pytest.skip(f"{path} missing: run scripts/fetch_models.sh")
    return path


ALL_MODELS = random_model_names() + list(FOUNDATION)


def model_params(names=None):
    names = ALL_MODELS if names is None else names
    return [
        pytest.param(n, marks=[pytest.mark.foundation] if n in FOUNDATION else [])
        for n in names
    ]


def systems_for(name: str):
    """Small test systems the model's element set supports."""
    from mace_codegen import systems

    if name.startswith("rand") or name == "mace-off23-small":
        return {
            "molecule": systems.random_molecule(14, seed=3),
            "water": systems.water_box(8, seed=4),
            "triclinic": systems.triclinic_crystal(seed=5),
        }
    return {
        "molecule": systems.random_molecule(14, seed=3),
        "water": systems.water_box(8, seed=4),
        "srtio3": systems.srtio3((2, 2, 2), rattle=0.05, seed=6),
    }


_cache: dict = {}


def cached(key, fn):
    if key not in _cache:
        _cache[key] = fn()
    return _cache[key]


def load_torch_model(name):
    from mace_codegen.torchref import load_model

    return cached(("torch", name), lambda: load_model(model_path(name)))


def load_spec(name):
    from mace_codegen.extract import extract

    return cached(("spec", name), lambda: extract(load_torch_model(name), name=name))
