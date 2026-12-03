import { describe, expect, it } from "vitest";
import {
  generateCellBoundaryImages,
  generateDrawingBoundaryImages,
  normalizeBoundaryTolerance,
} from "../../../src/logic/cellBoundaryImages";
import type { Snapshot } from "../../../src/types";

function snapshot(positions: number[], box: number[] = [10, 0, 0, 0, 10, 0, 0, 0, 10]): Snapshot {
  const nAtoms = positions.length / 3;
  return {
    nAtoms,
    nBonds: 0,
    nFileBonds: 0,
    positions: new Float32Array(positions),
    elements: new Uint8Array(nAtoms).fill(8),
    bonds: new Uint32Array(),
    bondOrders: null,
    box: new Float32Array(box),
    boxOrigin: null,
    atomChainIds: null,
    atomBFactors: null,
  };
}

describe("generateCellBoundaryImages", () => {
  it("adds one periodic copy for a site on a cell face", () => {
    const result = generateCellBoundaryImages(snapshot([0, 5, 5]));
    expect(Array.from(result.positions)).toEqual([10, 5, 5]);
    expect(Array.from(result.sourceIndices)).toEqual([0]);
    expect(Array.from(result.latticeShifts)).toEqual([1, 0, 0]);
  });

  it("adds three periodic copies for a site on a cell edge", () => {
    const result = generateCellBoundaryImages(snapshot([0, 0, 5]));
    expect(result.positions.length / 3).toBe(3);
    expect(Array.from(result.positions)).toEqual([0, 10, 5, 10, 0, 5, 10, 10, 5]);
  });

  it("adds seven periodic copies for a site on a cell corner", () => {
    const result = generateCellBoundaryImages(snapshot([0, 0, 0]));
    expect(result.positions.length / 3).toBe(7);
    expect(new Set(result.sourceIndices)).toEqual(new Set([0]));
  });

  it("does not copy an interior site", () => {
    const result = generateCellBoundaryImages(snapshot([2, 3, 4]));
    expect(result.positions).toHaveLength(0);
  });

  it("does not duplicate a target position already present in the file", () => {
    const result = generateCellBoundaryImages(snapshot([0, 5, 5, 10, 5, 5]));
    expect(result.positions).toHaveLength(0);
  });

  it("uses full triclinic lattice-vector translations", () => {
    const result = generateCellBoundaryImages(
      snapshot([0.25, 0.125, 2.5], [4, 0, 0, 1, 3, 0, 0.5, 0.25, 5]),
    );
    expect(Array.from(result.positions)).toEqual([
      1.25, 3.125, 2.5, 4.25, 0.125, 2.5, 5.25, 3.125, 2.5,
    ]);
  });

  it("supports arbitrary inclusive fractional ranges", () => {
    const result = generateDrawingBoundaryImages(snapshot([2.5, 5, 5]), [0, 0, 0], [2, 1, 1]);
    expect(result.min).toEqual([0, 0, 0]);
    expect(result.max).toEqual([2, 1, 1]);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1]);
    expect(Array.from(result.images.positions)).toEqual([12.5, 5, 5]);
    expect(Array.from(result.images.latticeShifts)).toEqual([1, 0, 0]);
  });

  it("uses a periodic image when the untranslated atom lies outside the range", () => {
    const result = generateDrawingBoundaryImages(snapshot([7.5, 5, 5]), [-0.5, 0, 0], [0.5, 1, 1]);
    expect(Array.from(result.sourceVisibleMask)).toEqual([0]);
    expect(Array.from(result.images.positions)).toEqual([-2.5, 5, 5]);
    expect(Array.from(result.images.sourceIndices)).toEqual([0]);
    expect(Array.from(result.images.latticeShifts)).toEqual([-1, 0, 0]);
  });
});

describe("generateDrawingBoundaryImages tolerance", () => {
  const unit: [number, number, number] = [0, 0, 0];
  const one: [number, number, number] = [1, 1, 1];

  it("keeps exact-site behavior without a tolerance", () => {
    // Fractional 0.9995: a relaxed face site is neither copied nor kept on 0.
    const result = generateDrawingBoundaryImages(snapshot([9.995, 5, 5]), unit, one);
    expect(result.tolerance).toBe(0);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1]);
    expect(result.images.positions).toHaveLength(0);
  });

  it("copies a site relaxed just inside the upper face onto the lower face", () => {
    const result = generateDrawingBoundaryImages(snapshot([9.995, 5, 5]), unit, one, 0.1);
    expect(result.tolerance).toBe(0.1);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1]);
    expect(Array.from(result.images.latticeShifts)).toEqual([-1, 0, 0]);
    expect(result.images.positions[0]).toBeCloseTo(-0.005, 4);
  });

  it("keeps a site relaxed just outside the lower face and copies it to the upper face", () => {
    // Without a tolerance the atom itself is hidden and only its image shows.
    const strict = generateDrawingBoundaryImages(snapshot([-0.005, 5, 5]), unit, one);
    expect(Array.from(strict.sourceVisibleMask)).toEqual([0]);
    expect(strict.images.positions.length / 3).toBe(1);

    const result = generateDrawingBoundaryImages(snapshot([-0.005, 5, 5]), unit, one, 0.1);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1]);
    expect(Array.from(result.images.latticeShifts)).toEqual([1, 0, 0]);
    expect(result.images.positions[0]).toBeCloseTo(9.995, 4);
  });

  it("restores all eight corners for a drifted corner site", () => {
    const result = generateDrawingBoundaryImages(snapshot([-0.003, 9.998, 0.004]), unit, one, 0.1);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1]);
    expect(result.images.positions.length / 3).toBe(7);
  });

  it("does not copy a site farther from the face than the tolerance", () => {
    const result = generateDrawingBoundaryImages(snapshot([0.5, 5, 5]), unit, one, 0.1);
    expect(result.images.positions).toHaveLength(0);
  });

  it("still skips a copy that the file already lists", () => {
    const result = generateDrawingBoundaryImages(snapshot([0, 5, 5, 10, 5, 5]), unit, one, 0.1);
    expect(Array.from(result.sourceVisibleMask)).toEqual([1, 1]);
    expect(result.images.positions).toHaveLength(0);
  });

  it("measures the tolerance perpendicular to the faces of a triclinic cell", () => {
    // Hexagonal a/b at 60°: the a-faces are d = 10·sin 60° ≈ 8.660 Å apart,
    // so fractional 0.011 along a is 0.095 Å from the face (inside 0.1 Å)
    // even though 0.011·|a| = 0.11 Å would not be.
    const box = [10, 0, 0, 5, 8.660254, 0, 0, 0, 10];
    const at = (fa: number) => [fa * 10 + 0.5 * 5, 0.5 * 8.660254, 5];
    const inside = generateDrawingBoundaryImages(snapshot(at(0.011), box), unit, one, 0.1);
    expect(Array.from(inside.images.latticeShifts)).toEqual([1, 0, 0]);
    const outside = generateDrawingBoundaryImages(snapshot(at(0.0125), box), unit, one, 0.1);
    expect(outside.images.positions).toHaveLength(0);
  });

  it("widens arbitrary ranges too", () => {
    // Range a in [0, 2]: 19.995 Å is fractional 1.9995, near the upper bound.
    const result = generateDrawingBoundaryImages(
      snapshot([19.995, 5, 5]),
      [0, 0, 0],
      [2, 1, 1],
      0.1,
    );
    expect(Array.from(result.images.latticeShifts)).toEqual([-2, 0, 0, -1, 0, 0]);
  });

  it("records the tolerance on a structure without a cell", () => {
    const result = generateDrawingBoundaryImages(
      snapshot([0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0]),
      unit,
      one,
      0.2,
    );
    expect(result.tolerance).toBe(0.2);
    expect(result.images.positions).toHaveLength(0);
  });

  it("treats a negative or non-finite tolerance as zero", () => {
    expect(normalizeBoundaryTolerance(-1)).toBe(0);
    expect(normalizeBoundaryTolerance(Number.NaN)).toBe(0);
    expect(normalizeBoundaryTolerance(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeBoundaryTolerance(undefined)).toBe(0);
    expect(normalizeBoundaryTolerance(0.05)).toBe(0.05);
    const result = generateDrawingBoundaryImages(snapshot([9.995, 5, 5]), unit, one, -1);
    expect(result.tolerance).toBe(0);
    expect(result.images.positions).toHaveLength(0);
  });
});
