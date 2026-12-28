/**
 * Distance bonds are reloaded for every frame of a trajectory. These tests pin
 * down what a reload uploads to the GPU: only what differs from the bonds
 * already there.
 */

import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { ImpostorBondMesh } from "@/renderer/ImpostorBondMesh";
import { BOND_AROMATIC, BOND_DOUBLE, BOND_RADIUS, BOND_SINGLE, BOND_TRIPLE } from "@/constants";
import type { Snapshot } from "@/types";

const ATOMS = ["instanceAtomA", "instanceAtomB"];
const COLORS = ["instanceColorA", "instanceColorB"];
const STYLE = [
  "instanceOffsetX",
  "instanceOffsetY",
  "instanceRadius",
  "instanceDashed",
  "instanceBondOpacity",
];

/** Carbon and oxygen in turn along x, at `x0`, joined by `bonds`. */
function row(
  nAtoms: number,
  bonds: number[],
  x0 = 0,
  bondOrders: number[] | null = null,
): Snapshot {
  const positions = new Float32Array(nAtoms * 3);
  for (let i = 0; i < nAtoms; i++) positions[i * 3] = x0 + i;
  return {
    nAtoms,
    nBonds: bonds.length / 2,
    nFileBonds: 0,
    positions,
    elements: Uint8Array.from({ length: nAtoms }, (_, i) => (i % 2 === 0 ? 6 : 8)),
    bonds: new Uint32Array(bonds),
    bondOrders: bondOrders && new Uint8Array(bondOrders),
    box: null,
  } as Snapshot;
}

function attribute(mesh: ImpostorBondMesh, name: string): THREE.InstancedBufferAttribute {
  return mesh.mesh.geometry.getAttribute(name) as THREE.InstancedBufferAttribute;
}

function texture(mesh: ImpostorBondMesh): THREE.DataTexture {
  return (mesh.mesh.material as THREE.RawShaderMaterial).uniforms.uPositionTex.value;
}

function values(mesh: ImpostorBondMesh, name: string, count: number): number[] {
  return Array.from(attribute(mesh, name).array.slice(0, count) as Float32Array);
}

/** The attributes `change` marks for upload, given that everything before it was uploaded. */
function uploadedBy(mesh: ImpostorBondMesh, change: () => void): string[] {
  const names = [...ATOMS, ...COLORS, ...STYLE];
  const before = names.map((name) => {
    attribute(mesh, name).clearUpdateRanges();
    return attribute(mesh, name).version;
  });
  change();
  return names.filter((name, k) => attribute(mesh, name).version !== before[k]);
}

describe("ImpostorBondMesh reload", () => {
  const atomColors = new Uint8ClampedArray(6 * 4).map((_, i) => i * 7);

  it("uploads only positions while the bonds stay the same", () => {
    const mesh = new ImpostorBondMesh();
    const first = row(6, [0, 1, 2, 3, 4, 5]);
    mesh.loadBonds(first);
    mesh.recomputeColorsFromAtomBuffer(atomColors, first);
    const tex = texture(mesh);
    const texVersion = tex.version;

    const next = row(6, [0, 1, 2, 3, 4, 5], 10);
    const uploaded = uploadedBy(mesh, () => {
      mesh.loadBonds(next);
      mesh.recomputeColorsFromAtomBuffer(atomColors, next);
    });

    expect(uploaded).toEqual([]);
    expect(texture(mesh)).toBe(tex);
    expect(tex.version).toBeGreaterThan(texVersion);
    expect(tex.image.data![0]).toBe(10);
  });

  it("uploads atoms and colors when a bond moves to another pair", () => {
    const mesh = new ImpostorBondMesh();
    const first = row(6, [0, 1, 2, 3, 4, 5]);
    mesh.loadBonds(first);
    mesh.recomputeColorsFromAtomBuffer(atomColors, first);

    const next = row(6, [0, 1, 3, 4, 4, 5]);
    const uploaded = uploadedBy(mesh, () => {
      mesh.loadBonds(next);
      mesh.recomputeColorsFromAtomBuffer(atomColors, next);
    });

    expect(uploaded).toEqual([...ATOMS, ...COLORS]);
    expect(values(mesh, "instanceAtomA", 3)).toEqual([0, 3, 4]);
    expect(values(mesh, "instanceAtomB", 3)).toEqual([1, 4, 5]);
    const colors = attribute(mesh, "instanceColorA").array;
    expect(Array.from(colors.slice(4, 7))).toEqual(Array.from(atomColors.slice(12, 15)));
  });

  it("uploads instances written again after a smaller frame", () => {
    const mesh = new ImpostorBondMesh();
    mesh.loadSnapshot(row(6, [0, 1, 1, 2, 2, 3]));
    for (const name of ATOMS) attribute(mesh, name).clearUpdateRanges();
    // Two frames before the next draw: the third bond changes, then is gone.
    mesh.loadBonds(row(6, [0, 1, 1, 2, 4, 5]));
    mesh.loadBonds(row(6, [0, 1, 2, 3]));
    // Its new atoms still have to reach the GPU: the frame after may show it.
    for (const name of ATOMS) {
      expect(attribute(mesh, name).updateRanges).toEqual([{ start: 0, count: 3 }]);
    }
  });

  it("switches between plain and ordered bonds", () => {
    const mesh = new ImpostorBondMesh();
    const orders = [BOND_TRIPLE, BOND_DOUBLE, BOND_AROMATIC, BOND_SINGLE];
    mesh.loadSnapshot(row(8, [0, 1, 2, 3, 4, 5, 6, 7], 0, orders));
    expect((mesh.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(8);
    expect(values(mesh, "instanceAtomA", 8)).toEqual([0, 0, 0, 2, 2, 4, 4, 6]);
    expect(values(mesh, "instanceDashed", 8)).toEqual([0, 0, 0, 0, 0, 0, 1, 0]);

    const uploaded = uploadedBy(mesh, () => mesh.loadBonds(row(8, [0, 1, 2, 3, 4, 5, 6, 7])));
    expect(uploaded).toEqual([...ATOMS, ...STYLE]);
    expect((mesh.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(4);
    expect(values(mesh, "instanceAtomA", 4)).toEqual([0, 2, 4, 6]);
    expect(values(mesh, "instanceOffsetX", 4)).toEqual([0, 0, 0, 0]);
    expect(values(mesh, "instanceDashed", 4)).toEqual([0, 0, 0, 0]);
    expect(values(mesh, "instanceRadius", 4)).toEqual(Array(4).fill(Math.fround(BOND_RADIUS)));
  });

  it("drops the per-bond opacity of the bonds before", () => {
    const mesh = new ImpostorBondMesh();
    mesh.loadSnapshot(row(4, [0, 1, 2, 3]));
    mesh.setBondOpacityOverrides(new Float32Array([1, 0.25]));

    mesh.loadBonds(row(4, [0, 1, 2, 3]));

    expect(values(mesh, "instanceBondOpacity", 2)).toEqual([1, 1]);
    const { uniforms } = mesh.mesh.material as THREE.RawShaderMaterial;
    expect(uniforms.uUsePerBondOverrides.value).toBe(0);
  });

  it("keeps the position texture while ghost atoms come and go", () => {
    const mesh = new ImpostorBondMesh();
    mesh.loadSnapshot(row(5000, [0, 1]));
    const tex = texture(mesh);
    mesh.loadBonds(row(5012, [0, 5011]));
    mesh.loadBonds(row(5000, [0, 1]));
    expect(texture(mesh)).toBe(tex);

    // Out of room: a taller texture, with the old one released.
    let disposed = false;
    tex.addEventListener("dispose", () => (disposed = true));
    mesh.loadBonds(row(9000, [0, 8999]));
    const grown = texture(mesh);
    expect(disposed).toBe(true);
    expect(grown.image.width * grown.image.height).toBeGreaterThanOrEqual(9000);
    expect(grown.image.data![8999 * 4]).toBe(8999);
    const { uniforms } = mesh.mesh.material as THREE.RawShaderMaterial;
    expect(uniforms.uPositionTexWidth.value).toBe(grown.image.width);
  });
});
