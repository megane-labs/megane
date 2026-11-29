"""Command line: ``python -m mace_codegen <command>``.

    generate MODEL --name NAME [--out generated/]   torch model -> Rust module
    test-models [--out generated/] [--foundation]   all test models at once
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _generate(model_path: Path, name: str, out: Path, save_spec: bool = True):
    from . import rustgen, spec as specmod
    from .extract import extract
    from .torchref import load_model

    spec = extract(load_model(model_path), name=name)
    target = rustgen.generate(spec, out / name)
    if save_spec:
        specmod.save_spec(spec, target / "spec.npz")
    print(f"{name}: {target}")
    return target


def main(argv=None):
    ap = argparse.ArgumentParser(prog="mace-codegen")
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("generate", help="generate a Rust module for one model")
    g.add_argument("model", type=Path)
    g.add_argument("--name", required=True)
    g.add_argument("--out", type=Path, default=ROOT / "generated")
    t = sub.add_parser("test-models", help="generate every test model")
    t.add_argument("--out", type=Path, default=ROOT / "generated")
    t.add_argument("--foundation", action="store_true", help="also the downloaded foundation models")
    t.add_argument("--models-dir", type=Path, default=ROOT / "models")
    args = ap.parse_args(argv)

    if args.cmd == "generate":
        _generate(args.model, args.name, args.out)
    elif args.cmd == "test-models":
        from .testmodels import RANDOM_MODELS, ensure_random_model

        for name in RANDOM_MODELS:
            _generate(ensure_random_model(name, args.models_dir), name, args.out)
        if args.foundation:
            for name in ("mace-mp-0-small", "mace-mp-0-medium", "mace-off23-small"):
                path = args.models_dir / f"{name}.model"
                if not path.exists():
                    sys.exit(f"{path} missing: run scripts/fetch_models.sh")
                _generate(path, name, args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
