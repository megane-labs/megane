"""Generated MACE kernels (Rust) for Python / ASE."""

from ._mace_rs import Model, Session, available_models, neighbor_list

__all__ = ["Model", "Session", "available_models", "neighbor_list", "MaceRsCalculator"]


def __getattr__(name):
    # ASE is optional: import the calculator lazily
    if name == "MaceRsCalculator":
        from .calculator import MaceRsCalculator

        return MaceRsCalculator
    raise AttributeError(name)
