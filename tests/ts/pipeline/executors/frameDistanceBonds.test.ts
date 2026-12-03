import { describe, expect, it } from "vitest";
import {
  computeFrameDistanceBonds,
  distanceBondCriterion,
  executeAddBond,
} from "@/pipeline/executors/addBond";
import type { BondData, ParticleData } from "@/pipeline/types";
import type { Snapshot } from "@/types";

describe("computeFrameDistanceBonds", () => {
  it("infers bonds for a frame without a box", () => {
    // O-H at 1.0 Å bonds under the default scale; the far atom stays free.
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 10, 0, 0]);
    const elements = new Uint8Array([8, 1, 1]);

    const result = computeFrameDistanceBonds(positions, elements, 3, null);

    expect(result.nBonds).toBe(1);
    expect(Array.from(result.bondIndices)).toEqual([0, 1]);
    // No PBC processing → no ghost atoms appended.
    expect(result.positions).toBeNull();
    expect(result.nAtoms).toBe(0);
  });

  it("splits a periodic-image bond into two half-bonds with ghost endpoints", () => {
    // Two atoms near opposite faces of a 10 Å box bond across the boundary.
    const positions = new Float32Array([0.2, 0, 0, 9.5, 0, 0]);
    const elements = new Uint8Array([8, 1]);
    const box = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

    const result = computeFrameDistanceBonds(positions, elements, 2, box);

    expect(result.nBonds).toBe(2);
    expect(result.nAtoms).toBe(4);
    expect(Array.from(result.bondIndices)).toEqual([0, 2, 1, 3]);
    // Ghost of atom 1 sits at its minimum image next to atom 0.
    expect(result.positions![2 * 3]).toBeCloseTo(-0.5, 5);
    expect(result.elements![2]).toBe(1);
    // Ghost of atom 0 sits at its minimum image next to atom 1.
    expect(result.positions![3 * 3]).toBeCloseTo(10.2, 5);
    expect(result.elements![3]).toBe(8);
    // Each ghost names the atom it copies, so it can take that atom's color.
    expect(Array.from(result.ghostSourceIndices!)).toEqual([1, 0]);
  });

  it("keeps ghost indices on their ghosts when the buffers hold more than nAtoms", () => {
    // Atoms 0 and 1 bond across the x face; atom 2 lies past nAtoms (an atom a
    // later frame added, seen with an older atom count). Ghost index 2 must be
    // atom 1's image next to atom 0, not atom 2.
    const positions = new Float32Array([0.2, 0, 0, 9.5, 0, 0, 5, 5, 9]);
    const elements = new Uint8Array([8, 1, 18]);
    const box = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

    const result = computeFrameDistanceBonds(positions, elements, 2, box);

    expect(Array.from(result.bondIndices)).toEqual([0, 2, 1, 3]);
    expect(result.nAtoms).toBe(4);
    expect(result.positions).toHaveLength(4 * 3);
    expect(Array.from(result.positions!.subarray(2 * 3, 3 * 3))).toEqual([
      expect.closeTo(-0.5, 5),
      0,
      0,
    ]);
    expect(Array.from(result.positions!.subarray(3 * 3, 4 * 3))).toEqual([
      expect.closeTo(10.2, 5),
      0,
      0,
    ]);
    expect(Array.from(result.elements!)).toEqual([8, 1, 1, 8]);
  });

  it("respects an explicit scale, per-element radii and the metal rule", () => {
    // 1.8 Å O-O: (0.66 + 0.66) × scale — bonded at 1.4, not at 1.3.
    const positions = new Float32Array([0, 0, 0, 1.8, 0, 0]);
    const elements = new Uint8Array([8, 8]);

    expect(computeFrameDistanceBonds(positions, elements, 2, null).nBonds).toBe(0);
    expect(computeFrameDistanceBonds(positions, elements, 2, null, { bondScale: 1.4 }).nBonds).toBe(
      1,
    );
    expect(
      computeFrameDistanceBonds(positions, elements, 2, null, { bondRadii: { O: 0.7 } }).nBonds,
    ).toBe(1);

    // Cu–Cu 2.55 Å: only with metal–metal bonds on.
    const cu = new Uint8Array([29, 29]);
    const cuPositions = new Float32Array([0, 0, 0, 2.55, 0, 0]);
    expect(computeFrameDistanceBonds(cuPositions, cu, 2, null).nBonds).toBe(0);
    expect(
      computeFrameDistanceBonds(cuPositions, cu, 2, null, { metalMetalBonds: true }).nBonds,
    ).toBe(1);
  });
});

describe("executeAddBond — distance source", () => {
  function particle(snapshot: Snapshot): ParticleData {
    return {
      type: "particle",
      source: snapshot,
      sourceNodeId: "ls",
      indices: null,
      scaleOverrides: null,
      opacityOverrides: null,
    } as unknown as ParticleData;
  }

  /**
   * Cu–O–Cu in an 8 Å cell: Cu 0.2, O 2.0, Cu 5.6. Cu–O 1.8 Å (cutoff 2.57 Å),
   * O–Cu 3.6 Å, and the two Cu 2.6 Å apart across the x face.
   */
  const chain: Snapshot = {
    nAtoms: 3,
    nBonds: 0,
    nFileBonds: 0,
    positions: new Float32Array([0.2, 1, 1, 2.0, 1, 1, 5.6, 1, 1]),
    elements: new Uint8Array([29, 8, 29]),
    bonds: new Uint32Array(),
    bondOrders: null,
    box: new Float32Array([8, 0, 0, 0, 8, 0, 0, 0, 8]),
    boxOrigin: null,
  } as unknown as Snapshot;

  /** The topology's bonded pairs as sorted "a-b" keys. */
  const topology = (params: Record<string, unknown>): string[] => {
    const result = executeAddBond(
      { type: "add_bond", bondSource: "distance", ...params },
      new Map([["particle", [particle(chain)]]]),
    );
    const bond = result.get("bond") as BondData | undefined;
    const indices = bond ? Array.from(bond.periodicTopology!.bondIndices) : [];
    const keys: string[] = [];
    for (let b = 0; b < indices.length; b += 2) keys.push(`${indices[b]}-${indices[b + 1]}`);
    return keys.sort();
  };

  it("bonds Cu–O but not the Cu–Cu pair across the face by default", () => {
    expect(topology({})).toEqual(["0-1"]);
  });

  it("applies metalMetalBonds, per-element radii and the scale", () => {
    expect(topology({ metalMetalBonds: true })).toEqual(["0-1", "0-2"]);
    // Cu at 0.5 Å: (0.5 + 0.66) × 1.3 = 1.51 Å < 1.8 Å.
    expect(topology({ bondRadii: { Cu: 0.5 } })).toEqual([]);
    // (1.32 + 0.66) × 1.9 = 3.76 Å reaches the 3.6 Å O–Cu pair.
    expect(topology({ bondScale: 1.9 })).toEqual(["0-1", "1-2"]);
  });

  it("uses the legacy van der Waals criterion for bondRadiusSet 'vdw'", () => {
    // vdW Cu 1.88, O 1.52: Cu–O cuts off at 3.4 × 0.6 = 2.04 Å (bonded), the
    // Cu–Cu pair at 3.76 × 0.6 = 2.26 Å (2.6 Å apart: not), and the metal
    // rule does not apply — so vdwScale 0.7 (2.63 Å) bonds the two Cu.
    expect(topology({ bondRadiusSet: "vdw" })).toEqual(["0-1"]);
    expect(topology({ bondRadiusSet: "vdw", vdwScale: 0.7 })).toEqual(["0-1", "0-2"]);
    // bondScale and metalMetalBonds belong to the covalent set.
    expect(topology({ bondRadiusSet: "vdw", bondScale: 2, metalMetalBonds: true })).toEqual([
      "0-1",
    ]);
  });
});

describe("distanceBondCriterion", () => {
  it("resolves the scale and options of each radius set", () => {
    expect(distanceBondCriterion({})).toEqual({
      scale: 1.3,
      options: { radiusSet: "covalent", radii: undefined, metalMetal: undefined },
    });
    expect(
      distanceBondCriterion({ bondScale: 1.5, bondRadii: { Al: 1 }, metalMetalBonds: true }),
    ).toEqual({
      scale: 1.5,
      options: { radiusSet: "covalent", radii: { Al: 1 }, metalMetal: true },
    });
    expect(distanceBondCriterion({ bondRadiusSet: "vdw" })).toEqual({
      scale: 0.6,
      options: { radiusSet: "vdw", radii: undefined },
    });
    expect(distanceBondCriterion({ bondRadiusSet: "vdw", vdwScale: 0.8 }).scale).toBe(0.8);
  });

  it("drives the per-frame path too", () => {
    // Al–C 1.96 Å: bonded covalently, not with the legacy vdW radii.
    const positions = new Float32Array([0, 0, 0, 1.96, 0, 0]);
    const elements = new Uint8Array([13, 6]);
    expect(computeFrameDistanceBonds(positions, elements, 2, null).nBonds).toBe(1);
    expect(
      computeFrameDistanceBonds(positions, elements, 2, null, { bondRadiusSet: "vdw" }).nBonds,
    ).toBe(0);
  });
});
