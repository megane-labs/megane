import { describe, expect, it } from "vitest";
import { executeDrawingBoundary } from "@/pipeline/executors/drawingBoundary";
import { defaultParams } from "@/pipeline/types";
import type { DrawingBoundaryParams, ParticleData, PipelineData } from "@/pipeline/types";
import type { Snapshot } from "@/types";

function particle(box: Float32Array | null, positions = [0, 5, 5]): ParticleData {
  const source: Snapshot = {
    nAtoms: 1,
    nBonds: 0,
    nFileBonds: 0,
    positions: new Float32Array(positions),
    elements: new Uint8Array([8]),
    bonds: new Uint32Array(),
    bondOrders: null,
    box,
    boxOrigin: null,
    atomChainIds: null,
    atomBFactors: null,
  };
  return {
    type: "particle",
    source,
    sourceNodeId: "load",
    indices: null,
    scaleOverrides: null,
    opacityOverrides: null,
    colorOverrides: null,
    representationOverride: null,
  };
}

const params: DrawingBoundaryParams = {
  type: "drawing_boundary",
  xMin: 0,
  xMax: 1,
  yMin: 0,
  yMax: 1,
  zMin: 0,
  zMax: 1,
  tolerance: 0.1,
};

describe("executeDrawingBoundary", () => {
  it("attaches copy data without changing the structural atom count", () => {
    const input = particle(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]));
    const output = executeDrawingBoundary(
      params,
      new Map<string, PipelineData[]>([["particle", [input]]]),
    ).get("particle") as ParticleData;

    expect(output.source).toBe(input.source);
    expect(output.source.nAtoms).toBe(1);
    expect(output.drawingBoundary?.images.sourceIndices).toEqual(new Uint32Array([0]));
    expect(Array.from(output.drawingBoundary!.images.positions)).toEqual([10, 5, 5]);
  });

  it("passes non-periodic structures through without copy data", () => {
    const input = particle(null);
    const output = executeDrawingBoundary(
      params,
      new Map<string, PipelineData[]>([["particle", [input]]]),
    ).get("particle") as ParticleData;
    expect(output.source).toBe(input.source);
    expect(output.drawingBoundary).toBeNull();
  });

  it("copies a site a relaxation shifted just off the face within the tolerance", () => {
    // Fractional 0.9995 along a, as a CONTCAR might list a relaxed face site.
    const input = particle(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]), [9.995, 5, 5]);
    const run = (tolerance: number) =>
      (
        executeDrawingBoundary(
          { ...params, tolerance },
          new Map<string, PipelineData[]>([["particle", [input]]]),
        ).get("particle") as ParticleData
      ).drawingBoundary!;

    const tolerant = run(0.1);
    expect(tolerant.tolerance).toBe(0.1);
    expect(Array.from(tolerant.images.latticeShifts)).toEqual([-1, 0, 0]);
    expect(run(0).images.positions).toHaveLength(0);
  });

  it("treats params without a tolerance as exact-site only", () => {
    const input = particle(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]), [9.995, 5, 5]);
    const { tolerance: _omit, ...legacy } = params;
    void _omit;
    const output = executeDrawingBoundary(
      legacy as DrawingBoundaryParams,
      new Map<string, PipelineData[]>([["particle", [input]]]),
    ).get("particle") as ParticleData;
    expect(output.drawingBoundary?.tolerance).toBe(0);
    expect(output.drawingBoundary?.images.positions).toHaveLength(0);
  });

  it("defaults to a tolerance that absorbs drift but not general positions near a face", () => {
    const box = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);
    const run = (x: number) =>
      (
        executeDrawingBoundary(
          defaultParams("drawing_boundary") as DrawingBoundaryParams,
          new Map<string, PipelineData[]>([["particle", [particle(box, [x, 5, 5])]]]),
        ).get("particle") as ParticleData
      ).drawingBoundary!.images.positions.length / 3;
    // 0.005 Å off the face: relaxation drift, copied to the other side.
    expect(run(9.995)).toBe(1);
    // 0.02 Å off the face, like glycine's nearest H: an ordinary site, kept single.
    expect(run(9.98)).toBe(0);
  });
});
