#!/usr/bin/env bash
# Download the foundation models used by the tests and benchmarks into models/.
# Checksums pin the exact files the results in bench/RESULTS.md were measured on.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p models
fetch() {
  local name="$1" url="$2" sha="$3"
  if [[ -f "models/$name" ]] && echo "$sha  models/$name" | sha256sum -c --quiet - 2>/dev/null; then
    return
  fi
  curl -fsSL --retry 4 -o "models/$name.part" "$url"
  echo "$sha  models/$name.part" | sha256sum -c --quiet -
  mv "models/$name.part" "models/$name"
}
fetch mace-mp-0-small.model \
  https://github.com/ACEsuit/mace-mp/releases/download/mace_mp_0/2023-12-10-mace-128-L0_energy_epoch-249.model \
  2ddb079cee0e131eaaf6912ba581b394551ead283e95c99cfe78c605d10b5736
fetch mace-mp-0-medium.model \
  https://github.com/ACEsuit/mace-mp/releases/download/mace_mp_0/2023-12-03-mace-128-L1_epoch-199.model \
  01bfe22100139f424713cf921144e5509cbe353d67aa9fa1be9c6e1e0ed35845
fetch mace-off23-small.model \
  https://raw.githubusercontent.com/ACEsuit/mace-off/main/mace_off23/MACE-OFF23_small.model \
  165cce4cfec5a34b9c64d4ebf95de15d71106bb584b7291c8470f0749977c46f
ls -la models
