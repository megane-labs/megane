import { describe, it, expect, vi } from "vitest";
import { bondSearch } from "@/pipeline/distanceBonds";
import { executeReplicate } from "@/pipeline/executors/replicate";
import type {
  FrameProvider,
  ReplicateParams,
  ParticleData,
  CellData,
  PipelineData,
  TrajectoryData,
} from "@/pipeline/types";
import { MemoryFrameProvider } from "@/pipeline/types";
import type { Snapshot, Frame, TrajectoryMeta } from "@/types";

/** Two atoms at (1,1,1) and (2,2,2) with one bond, in a 10 Å cubic cell. */
function makeSnapshot(box: Float32Array | null): Snapshot {
  return {
    nAtoms: 2,
    nBonds: 1,
    nFileBonds: 1,
    positions: new Float32Array([1, 1, 1, 2, 2, 2]),
    elements: new Uint8Array([6, 8]),
    bonds: new Uint32Array([0, 1]),
    bondOrders: new Uint8Array([2]),
    box,
    atomChainIds: new Uint8Array([65, 66]),
    atomBFactors: new Float32Array([10, 20]),
  } as unknown as Snapshot;
}

const CUBIC = () => new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

function makeParticle(box: Float32Array | null, opts: Partial<ParticleData> = {}): ParticleData {
  return {
    type: "particle",
    source: makeSnapshot(box),
    sourceNodeId: "loader-1",
    indices: null,
    scaleOverrides: null,
    opacityOverrides: null,
    colorOverrides: null,
    representationOverride: null,
    ...opts,
  };
}

function makeCell(box: Float32Array): CellData {
  return { type: "cell", sourceNodeId: "loader-1", box, visible: true, axesVisible: true };
}

function params(nx: number, ny: number, nz: number): ReplicateParams {
  return { type: "replicate", nx, ny, nz };
}

/**
 * Two-frame trajectory of the 2-atom snapshot. Frame 0 is the base, frame 1
 * shifts both atoms by +5 in x so we can confirm per-frame motion replicates.
 */
function makeTrajectory(): TrajectoryData {
  const meta: TrajectoryMeta = { nFrames: 2, timestepPs: 1, nAtoms: 2 };
  const frames: Frame[] = [
    { frameId: 0, nAtoms: 2, positions: new Float32Array([1, 1, 1, 2, 2, 2]) },
    { frameId: 1, nAtoms: 2, positions: new Float32Array([6, 1, 1, 7, 2, 2]) },
  ];
  return {
    type: "trajectory",
    provider: new MemoryFrameProvider(frames, meta),
    meta,
    source: "file",
  };
}

function inputs(
  particle?: ParticleData,
  cell?: CellData,
  trajectory?: TrajectoryData,
): Map<string, PipelineData[]> {
  const m = new Map<string, PipelineData[]>();
  if (particle) m.set("particle", [particle]);
  if (cell) m.set("cell", [cell]);
  if (trajectory) m.set("trajectory", [trajectory]);
  return m;
}

describe("executeReplicate", () => {
  it("returns empty output when no particle input", () => {
    const out = executeReplicate(params(2, 2, 2), new Map());
    expect(out.size).toBe(0);
  });

  it("passes the input through unchanged for 1×1×1 (identity)", () => {
    const particle = makeParticle(CUBIC());
    const cell = makeCell(CUBIC());
    const out = executeReplicate(params(1, 1, 1), inputs(particle, cell));
    expect(out.get("particle")).toBe(particle);
    expect(out.get("cell")).toBe(cell);
  });

  it("passes through unchanged when there is no unit cell and counts > 1", () => {
    const particle = makeParticle(null);
    const out = executeReplicate(params(2, 1, 1), inputs(particle));
    expect(out.get("particle")).toBe(particle);
    expect(out.has("cell")).toBe(false);
  });

  it("duplicates atoms and bonds along x for 2×1×1", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const result = out.get("particle") as ParticleData;
    const s = result.source;

    expect(s.nAtoms).toBe(4);
    expect(s.nBonds).toBe(2);
    expect(s.nFileBonds).toBe(2);

    // Second image is the original shifted by +a (10 in x).
    expect(Array.from(s.positions.slice(0, 6))).toEqual([1, 1, 1, 2, 2, 2]);
    expect(Array.from(s.positions.slice(6, 12))).toEqual([11, 1, 1, 12, 2, 2]);

    // Elements + per-atom arrays tiled.
    expect(Array.from(s.elements)).toEqual([6, 8, 6, 8]);
    expect(Array.from(s.atomChainIds!)).toEqual([65, 66, 65, 66]);
    expect(Array.from(s.atomBFactors!)).toEqual([10, 20, 10, 20]);

    // Bonds tiled with +nAtomsOld offset; bond orders tiled.
    expect(Array.from(s.bonds)).toEqual([0, 1, 2, 3]);
    expect(Array.from(s.bondOrders!)).toEqual([2, 2]);
  });

  it("enlarges the cell box to the supercell", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 3, 1), inputs(particle, makeCell(CUBIC())));
    const cell = out.get("cell") as CellData;
    expect(Array.from(cell.box)).toEqual([20, 0, 0, 0, 30, 0, 0, 0, 10]);
    // Snapshot box is enlarged consistently.
    const s = (out.get("particle") as ParticleData).source;
    expect(Array.from(s.box!)).toEqual([20, 0, 0, 0, 30, 0, 0, 0, 10]);
  });

  it("produces nx·ny·nz copies for 2×2×2", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 2, 2), inputs(particle, makeCell(CUBIC())));
    const s = (out.get("particle") as ParticleData).source;
    expect(s.nAtoms).toBe(2 * 8);
    expect(s.nBonds).toBe(1 * 8);
  });

  it("tiles selection indices and overrides with shifted indices", () => {
    const particle = makeParticle(CUBIC(), {
      indices: new Uint32Array([1]),
      scaleOverrides: new Float32Array([1, 2]),
    });
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const result = out.get("particle") as ParticleData;
    expect(Array.from(result.indices!)).toEqual([1, 3]);
    expect(Array.from(result.scaleOverrides!)).toEqual([1, 2, 1, 2]);
  });

  it("tiles residue labels with the atoms, and adds none when there are none", () => {
    const labelled = makeParticle(CUBIC(), {
      source: { ...makeSnapshot(CUBIC()), atomLabels: ["HOH1", "NA2"] },
    });
    const out = executeReplicate(params(2, 1, 1), inputs(labelled, makeCell(CUBIC())));
    expect((out.get("particle") as ParticleData).source.atomLabels).toEqual([
      "HOH1",
      "NA2",
      "HOH1",
      "NA2",
    ]);
    const bare = executeReplicate(params(2, 1, 1), inputs(makeParticle(CUBIC())));
    expect((bare.get("particle") as ParticleData).source.atomLabels).toBeUndefined();
  });

  it("replicates Cα backbone arrays for cartoon rendering", () => {
    const snap = makeSnapshot(CUBIC());
    snap.caIndices = new Uint32Array([0]);
    snap.caChainIds = new Uint8Array([65]);
    snap.caResNums = new Int32Array([7]);
    snap.caSsType = new Uint8Array([1]);
    const particle = makeParticle(CUBIC(), { source: snap });
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const s = (out.get("particle") as ParticleData).source;
    // caIndices shifted by +nAtomsOld (2) for the second image; rest tiled.
    expect(Array.from(s.caIndices!)).toEqual([0, 2]);
    expect(Array.from(s.caChainIds!)).toEqual([65, 65]);
    expect(Array.from(s.caResNums!)).toEqual([7, 7]);
    expect(Array.from(s.caSsType!)).toEqual([1, 1]);
  });

  it("synthesizes a cell output when none is wired in", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 1, 1), inputs(particle));
    const cell = out.get("cell") as CellData;
    expect(cell.type).toBe("cell");
    expect(Array.from(cell.box)).toEqual([20, 0, 0, 0, 10, 0, 0, 0, 10]);
  });

  it("emits no trajectory output when none is wired in", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    expect(out.has("trajectory")).toBe(false);
  });

  it("replicates trajectory frames with the same per-image offsets as the snapshot", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(
      params(2, 1, 1),
      inputs(particle, makeCell(CUBIC()), makeTrajectory()),
    );
    const traj = out.get("trajectory") as TrajectoryData;
    expect(traj.type).toBe("trajectory");

    // Frame 0: original two atoms, then the +a (10 in x) image.
    const f0 = traj.provider.getFrame(0)!;
    expect(f0.nAtoms).toBe(4);
    expect(Array.from(f0.positions.slice(0, 6))).toEqual([1, 1, 1, 2, 2, 2]);
    expect(Array.from(f0.positions.slice(6, 12))).toEqual([11, 1, 1, 12, 2, 2]);

    // Frame 1 (atoms shifted +5 in x): the image is still shifted by +a on top.
    const f1 = traj.provider.getFrame(1)!;
    expect(Array.from(f1.positions.slice(0, 6))).toEqual([6, 1, 1, 7, 2, 2]);
    expect(Array.from(f1.positions.slice(6, 12))).toEqual([16, 1, 1, 17, 2, 2]);
  });

  it("reports the source provider's held bytes (replicated frames are built on demand)", () => {
    const out = executeReplicate(
      params(2, 1, 1),
      inputs(makeParticle(CUBIC()), makeCell(CUBIC()), makeTrajectory()),
    );
    const traj = out.get("trajectory") as TrajectoryData;
    expect(traj.provider.heldBytes?.()).toBe(2 * 6 * 4);
  });

  it("passes on the late frames of the provider it wraps, and what the player tells it", () => {
    const base = makeTrajectory();
    const unsubscribe = vi.fn();
    const onFrameReady = vi.fn(() => unsubscribe);
    const replicated = (provider: FrameProvider) => {
      const out = executeReplicate(
        params(2, 1, 1),
        inputs(makeParticle(CUBIC()), makeCell(CUBIC()), { ...base, provider }),
      );
      return (out.get("trajectory") as TrajectoryData).provider;
    };
    const listener = vi.fn();
    const { meta } = base;
    const setLoopRange = vi.fn();
    const setBondSearch = vi.fn();
    const stream = replicated({
      kind: "stream",
      meta,
      getFrame: () => null,
      onFrameReady,
      pending: (index) => index === 1,
      setLoopRange,
      setBondSearch,
    });
    stream.onFrameReady?.(listener)();
    expect(onFrameReady).toHaveBeenCalledWith(listener);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect([stream.pending?.(0), stream.pending?.(1)]).toEqual([false, true]);
    stream.setLoopRange?.(2, 5);
    expect(setLoopRange).toHaveBeenCalledExactlyOnceWith(2, 5);
    // The source has the atoms of one cell only.
    stream.setBondSearch?.(bondSearch(makeParticle(CUBIC()).source));
    expect(setBondSearch).toHaveBeenCalledExactlyOnceWith(null);
    // A provider that always answers at once has no late frames to pass on.
    const memory = replicated({ kind: "memory", meta, getFrame: () => null });
    expect(() => memory.onFrameReady?.(listener)()).not.toThrow();
    expect(memory.pending?.(0)).toBe(false);
    expect(() => memory.setLoopRange?.(0, 0)).not.toThrow();
    expect(() => memory.setBondSearch?.(null)).not.toThrow();
  });

  it("scales trajectory meta nAtoms by the image count, preserving nFrames", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(
      params(2, 2, 2),
      inputs(particle, makeCell(CUBIC()), makeTrajectory()),
    );
    const traj = out.get("trajectory") as TrajectoryData;
    expect(traj.meta.nAtoms).toBe(2 * 8);
    expect(traj.meta.nFrames).toBe(2);
    expect(traj.source).toBe("file");
  });

  it("preserves the provider's streaming kind", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(
      params(2, 1, 1),
      inputs(particle, makeCell(CUBIC()), makeTrajectory()),
    );
    const traj = out.get("trajectory") as TrajectoryData;
    expect(traj.provider.kind).toBe("memory");
  });

  it("returns null from the replicated provider when the source has no frame", () => {
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(
      params(2, 1, 1),
      inputs(particle, makeCell(CUBIC()), makeTrajectory()),
    );
    const traj = out.get("trajectory") as TrajectoryData;
    expect(traj.provider.getFrame(99)).toBeNull();
  });

  it("tiles a frame along its own cell and enlarges that cell (variable-cell run)", () => {
    // The structure's cell is 10 Å; this frame's is 12 Å. Tiling it along the
    // structure's cell overlapped the images and drew a 20 Å supercell around
    // a 24 Å one.
    const meta: TrajectoryMeta = { nFrames: 2, timestepPs: 1, nAtoms: 2 };
    const origin = new Float32Array([1, 2, 3]);
    const frames: Frame[] = [
      {
        frameId: 0,
        nAtoms: 2,
        positions: new Float32Array([1, 1, 1, 11, 2, 2]),
        box: new Float32Array([12, 0, 0, 0, 12, 0, 0, 0, 12]),
        boxOrigin: origin,
      },
      // No cell of its own (or an all-zero one): the structure's cell applies.
      {
        frameId: 1,
        nAtoms: 2,
        positions: new Float32Array([1, 1, 1, 2, 2, 2]),
        box: new Float32Array(9),
      },
    ];
    const trajectory: TrajectoryData = {
      type: "trajectory",
      provider: new MemoryFrameProvider(frames, meta),
      meta,
      source: "file",
    };
    const out = executeReplicate(
      params(2, 1, 1),
      inputs(makeParticle(CUBIC()), makeCell(CUBIC()), trajectory),
    );
    const provider = (out.get("trajectory") as TrajectoryData).provider;

    const f0 = provider.getFrame(0)!;
    expect(Array.from(f0.positions)).toEqual([1, 1, 1, 11, 2, 2, 13, 1, 1, 23, 2, 2]);
    expect(Array.from(f0.box!)).toEqual([24, 0, 0, 0, 12, 0, 0, 0, 12]);
    expect(f0.boxOrigin).toBe(origin);

    const f1 = provider.getFrame(1)!;
    expect(Array.from(f1.positions)).toEqual([1, 1, 1, 2, 2, 2, 11, 1, 1, 12, 2, 2]);
    expect(f1.box).toBeUndefined();
    expect(f1.boxOrigin).toBeUndefined();
  });

  it("hands back the same supercell and provider while its inputs are unchanged", () => {
    // Every node edit re-executes the pipeline. A new (identical) supercell
    // each time makes the viewport reload it and re-fit the camera.
    const particle = makeParticle(CUBIC());
    const trajectory = makeTrajectory();
    const run = (nx: number, traj: TrajectoryData | undefined = trajectory) =>
      executeReplicate(params(nx, 1, 1), inputs({ ...particle }, makeCell(CUBIC()), traj));
    const first = run(2);
    const again = run(2);
    expect((again.get("particle") as ParticleData).source).toBe(
      (first.get("particle") as ParticleData).source,
    );
    expect((again.get("trajectory") as TrajectoryData).provider).toBe(
      (first.get("trajectory") as TrajectoryData).provider,
    );
    expect((again.get("trajectory") as TrajectoryData).meta.nAtoms).toBe(4);

    const larger = run(3);
    expect((larger.get("particle") as ParticleData).source.nAtoms).toBe(6);
    expect((larger.get("trajectory") as TrajectoryData).provider).not.toBe(
      (first.get("trajectory") as TrajectoryData).provider,
    );

    // Another trajectory on the same supercell is a new provider, and so is
    // one connected again after it was disconnected.
    const rewired = run(3, makeTrajectory());
    expect((rewired.get("particle") as ParticleData).source).toBe(
      (larger.get("particle") as ParticleData).source,
    );
    expect((rewired.get("trajectory") as TrajectoryData).provider).not.toBe(
      (larger.get("trajectory") as TrajectoryData).provider,
    );
    const alone = executeReplicate(params(3, 1, 1), inputs({ ...particle }, makeCell(CUBIC())));
    expect(alone.has("trajectory")).toBe(false);
    expect((run(3).get("trajectory") as TrajectoryData).provider).not.toBe(
      (larger.get("trajectory") as TrajectoryData).provider,
    );
  });

  it("passes the trajectory through unchanged for 1×1×1 (identity)", () => {
    const particle = makeParticle(CUBIC());
    const trajectory = makeTrajectory();
    const out = executeReplicate(params(1, 1, 1), inputs(particle, makeCell(CUBIC()), trajectory));
    expect(out.get("trajectory")).toBe(trajectory);
  });

  it("passes the trajectory through unchanged when there is no unit cell", () => {
    const particle = makeParticle(null);
    const trajectory = makeTrajectory();
    const out = executeReplicate(params(2, 1, 1), inputs(particle, undefined, trajectory));
    expect(out.get("trajectory")).toBe(trajectory);
  });
});

describe("executeReplicate image-aware bond connectivity", () => {
  /**
   * Snapshot with a single bond whose two atoms straddle the +x boundary of a
   * 10 Å cubic cell: atom 0 at x=9, atom 1 at x=1. The bond's true partner of
   * atom 1 is one cell to the −x of atom 0, so the minimum-image shift is
   * g = (−1, 0, 0).
   */
  function makeCrossingSnapshot(): Snapshot {
    return {
      nAtoms: 2,
      nBonds: 1,
      nFileBonds: 1,
      positions: new Float32Array([9, 5, 5, 1, 5, 5]),
      elements: new Uint8Array([6, 8]),
      bonds: new Uint32Array([0, 1]),
      bondOrders: new Uint8Array([1]),
      box: CUBIC(),
    } as unknown as Snapshot;
  }

  function crossingParticle(snap: Snapshot): ParticleData {
    return {
      type: "particle",
      source: snap,
      sourceNodeId: "loader-1",
      indices: null,
      scaleOverrides: null,
      opacityOverrides: null,
      colorOverrides: null,
      representationOverride: null,
    } as ParticleData;
  }

  it("reconnects a +x boundary-crossing bond to the neighboring image", () => {
    const particle = crossingParticle(makeCrossingSnapshot());
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const s = (out.get("particle") as ParticleData).source;

    // g = (−1,0,0). Image 0 (ix=0): J_x = 0−(−1)=1 → atom 1 in image 1 (index 3):
    //   interior reconnection (atoms 9 and 11 → 2 Å apart, a real bond).
    // Image 1 (ix=1): J_x = 1−(−1)=2 → mod 2 = 0 → atom 1 in image 0 (index 1):
    //   supercell-boundary wrap (the downstream add_bond node splits it).
    expect(Array.from(s.bonds)).toEqual([0, 3, 2, 1]);
    expect(s.nBonds).toBe(2);
  });

  it("keeps a non-crossing bond within its own image (regression)", () => {
    // Original fixture: atoms (1,1,1)-(2,2,2), displacement (1,1,1) → g=0.
    const particle = makeParticle(CUBIC());
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const s = (out.get("particle") as ParticleData).source;
    expect(Array.from(s.bonds)).toEqual([0, 1, 2, 3]);
  });

  it("uses the full inverse for a triclinic (off-diagonal) cell", () => {
    // Monoclinic-ish box: a along x, b tilted into x, c along z.
    const box = new Float32Array([10, 0, 0, 3, 10, 0, 0, 0, 10]);
    const snap = {
      nAtoms: 2,
      nBonds: 1,
      nFileBonds: 1,
      // Atom 1 sits just across the +b face: posⱼ−posᵢ = b = (3,10,0) → s=(0,1,0).
      positions: new Float32Array([1, 1, 1, 4, 11, 1]),
      elements: new Uint8Array([6, 8]),
      bonds: new Uint32Array([0, 1]),
      bondOrders: new Uint8Array([1]),
      box,
    } as unknown as Snapshot;
    const particle = crossingParticle(snap);
    const out = executeReplicate(params(1, 2, 1), inputs(particle, makeCell(box)));
    const s = (out.get("particle") as ParticleData).source;
    // g=(0,−1,0). Image (iy=0): J_y=0−(−1)=1 → atom 1 in image 1 (index 3).
    // Image (iy=1): J_y=1−(−1)=2 → mod 2 = 0 → atom 1 in image 0 (index 1).
    expect(Array.from(s.bonds)).toEqual([0, 3, 2, 1]);
  });

  it("falls back to naive tiling when the cell is singular", () => {
    // Degenerate box (a and b parallel) → invert3x3 returns null → g=0 tiling.
    const box = new Float32Array([10, 0, 0, 10, 0, 0, 0, 0, 10]);
    const snap = {
      nAtoms: 2,
      nBonds: 1,
      nFileBonds: 1,
      positions: new Float32Array([9, 5, 5, 1, 5, 5]),
      elements: new Uint8Array([6, 8]),
      bonds: new Uint32Array([0, 1]),
      bondOrders: new Uint8Array([1]),
      box,
    } as unknown as Snapshot;
    const particle = crossingParticle(snap);
    expect(() => executeReplicate(params(2, 1, 1), inputs(particle, makeCell(box)))).not.toThrow();
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(box)));
    const s = (out.get("particle") as ParticleData).source;
    expect(Array.from(s.bonds)).toEqual([0, 1, 2, 3]);
  });

  it("does not create an inter-image bond along an unreplicated axis", () => {
    // Bond crosses +z (g_z=1) but nz=1 → J_z stays 0; bond stays within image.
    const snap = {
      nAtoms: 2,
      nBonds: 1,
      nFileBonds: 1,
      positions: new Float32Array([5, 5, 9, 5, 5, 1]),
      elements: new Uint8Array([6, 8]),
      bonds: new Uint32Array([0, 1]),
      bondOrders: new Uint8Array([1]),
      box: CUBIC(),
    } as unknown as Snapshot;
    const particle = crossingParticle(snap);
    const out = executeReplicate(params(2, 1, 1), inputs(particle, makeCell(CUBIC())));
    const s = (out.get("particle") as ParticleData).source;
    // Both images keep the bond internal (image 0 → [0,1], image 1 → [2,3]).
    expect(Array.from(s.bonds)).toEqual([0, 1, 2, 3]);
  });
});
