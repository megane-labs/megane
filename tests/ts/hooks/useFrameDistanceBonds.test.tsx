import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useFrameDistanceBonds, type FrameBondRenderer } from "@/hooks/useFrameDistanceBonds";
import { bondSearch, type DistanceBondParams } from "@/pipeline/distanceBonds";
import { MemoryFrameProvider, type FrameProvider } from "@/pipeline/types";
import type { Frame, Snapshot } from "@/types";

const snapshot: Snapshot = {
  nAtoms: 3,
  nBonds: 0,
  nFileBonds: 0,
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 10, 0, 0]),
  elements: new Uint8Array([8, 1, 1]),
  bonds: new Uint32Array(0),
  bondOrders: null,
  box: null,
  boxOrigin: null,
  atomChainIds: null,
  atomBFactors: null,
};

// Frame 1 moves the far hydrogen next to the oxygen: O bonds both hydrogens,
// while the two hydrogens (√2 Å apart) stay outside the default covalent
// cutoff (0.81 Å) unless H's radius is overridden.
const frame: Frame = {
  frameId: 1,
  nAtoms: 3,
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
};

function makeRenderer(): FrameBondRenderer {
  return { updateBondsExt: vi.fn() };
}

describe("useFrameDistanceBonds", () => {
  it("recomputes bonds through the executor and updates the renderer", () => {
    const renderer = makeRenderer();
    const rendererRef = { current: renderer };
    const onBondCount = vi.fn();

    renderHook(() =>
      useFrameDistanceBonds({
        rendererRef,
        snapshot,
        frame,
        bondParams: {},
        onBondCount,
      }),
    );

    expect(renderer.updateBondsExt).toHaveBeenCalledTimes(1);
    const [bondIndices] = vi.mocked(renderer.updateBondsExt).mock.calls[0];
    expect(Array.from(bondIndices)).toEqual([0, 1, 0, 2]);
    expect(onBondCount).toHaveBeenCalledWith(2);
  });

  it("applies the node's per-element radii and re-runs when they change", () => {
    const renderer = makeRenderer();
    const onBondCount = vi.fn();
    const { rerender } = renderHook(
      ({ bondParams }) =>
        useFrameDistanceBonds({
          rendererRef: { current: renderer },
          snapshot,
          frame,
          bondParams,
          onBondCount,
        }),
      { initialProps: { bondParams: {} as DistanceBondParams } },
    );
    expect(onBondCount).toHaveBeenLastCalledWith(2);
    // H at 0.8 Å: H–H cuts off at 2.08 Å, so the √2 Å pair bonds too.
    rerender({ bondParams: { bondRadii: { H: 0.8 } } });
    expect(onBondCount).toHaveBeenLastCalledWith(3);
  });

  it("does nothing without a distance-bond node", () => {
    const renderer = makeRenderer();
    renderHook(() =>
      useFrameDistanceBonds({
        rendererRef: { current: renderer },
        snapshot,
        frame,
        bondParams: undefined,
      }),
    );
    expect(renderer.updateBondsExt).not.toHaveBeenCalled();
  });

  it("does nothing before the renderer is ready", () => {
    const onBondCount = vi.fn();
    renderHook(() =>
      useFrameDistanceBonds({
        rendererRef: { current: null },
        snapshot,
        frame,
        bondParams: {},
        onBondCount,
      }),
    );
    expect(onBondCount).not.toHaveBeenCalled();
  });

  it("tells the provider which bonds to find with the frames it brings", () => {
    const provider = {
      kind: "stream",
      meta: { nFrames: 2, timestepPs: 1, nAtoms: 3 },
      getFrame: () => null,
      setBondSearch: vi.fn(),
    } satisfies FrameProvider;
    const base = { rendererRef: { current: null }, frame: null };
    type Props = Pick<
      Parameters<typeof useFrameDistanceBonds>[0],
      "bondParams" | "provider" | "snapshot"
    >;
    const { rerender } = renderHook(
      (props: Props) => useFrameDistanceBonds({ ...base, ...props }),
      {
        initialProps: { bondParams: undefined, provider, snapshot } as Props,
      },
    );
    expect(provider.setBondSearch.mock.lastCall).toEqual([null]);

    const bondParams = { bondScale: 1.4 };
    rerender({ bondParams, provider, snapshot });
    expect(provider.setBondSearch.mock.lastCall).toEqual([bondSearch(snapshot, bondParams)]);
    rerender({ bondParams, provider, snapshot });
    expect(provider.setBondSearch).toHaveBeenCalledTimes(2);

    rerender({ bondParams, provider, snapshot: null });
    expect(provider.setBondSearch.mock.lastCall).toEqual([null]);
    // One that has its frames in memory has no use for it.
    rerender({ bondParams, provider: new MemoryFrameProvider([frame], provider.meta), snapshot });
    rerender({ bondParams, provider: null, snapshot });
    expect(provider.setBondSearch).toHaveBeenCalledTimes(3);
  });
});

// Heterogeneous trajectories: frames that add or remove atoms mid-run (an Ar
// atom implanted into a periodic Si slab every few hundred steps) carry their
// own elements, atom count, and possibly cell.
describe("useFrameDistanceBonds with a heterogeneous frame", () => {
  const BOX = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

  /** Two Si atoms 2.3 Å apart across the x face of the 10 Å box. */
  const siPair: Snapshot = {
    ...snapshot,
    nAtoms: 2,
    positions: new Float32Array([0.5, 5, 5, 8.2, 5, 5]),
    elements: new Uint8Array([14, 14]),
    box: BOX,
  };

  function bondCall(renderer: FrameBondRenderer) {
    expect(renderer.updateBondsExt).toHaveBeenCalledTimes(1);
    const [bonds, , positions, elements, nAtoms] = vi.mocked(renderer.updateBondsExt).mock.calls[0];
    return { bonds: Array.from(bonds), positions, elements, nAtoms };
  }

  function run(snap: Snapshot, f: Frame): FrameBondRenderer {
    const renderer = makeRenderer();
    renderHook(() =>
      useFrameDistanceBonds({
        rendererRef: { current: renderer },
        snapshot: snap,
        frame: f,
        bondParams: {},
      }),
    );
    return renderer;
  }

  it("keeps half-bonds on their ghost images when atoms were appended", () => {
    // Frame: the same Si pair plus an Ar atom 6 Å away from both, high in the box.
    const grown: Frame = {
      frameId: 5,
      nAtoms: 3,
      positions: new Float32Array([0.5, 5, 5, 8.2, 5, 5, 5, 5, 9]),
      elements: new Uint8Array([14, 14, 18]),
    };

    const renderer = run(siPair, grown);
    const { bonds, positions, elements, nAtoms } = bondCall(renderer);

    // Ghosts are numbered after all three real atoms…
    expect(bonds).toEqual([0, 3, 1, 4]);
    // …each naming the atom it copies, so a recolor reaches the stubs…
    const ghostSources = vi.mocked(renderer.updateBondsExt).mock.calls[0][6];
    expect(Array.from(ghostSources!)).toEqual([1, 0]);
    expect(nAtoms).toBe(5);
    expect(Array.from(elements!)).toEqual([14, 14, 18, 14, 14]);
    // …and every half-bond is as long as the 2.3 Å bond, none reaches the Ar.
    for (let b = 0; b < bonds.length; b += 2) {
      const [i, j] = [bonds[b], bonds[b + 1]];
      const d = Math.hypot(
        positions![j * 3] - positions![i * 3],
        positions![j * 3 + 1] - positions![i * 3 + 1],
        positions![j * 3 + 2] - positions![i * 3 + 2],
      );
      expect(d).toBeCloseTo(2.3, 4);
    }
  });

  it("bonds an appended atom by its own element", () => {
    // No cell: a free Si-O pair, then an O atom added 1.6 Å from the Si.
    const free: Snapshot = { ...siPair, box: null };
    const grown: Frame = {
      frameId: 1,
      nAtoms: 3,
      positions: new Float32Array([0, 0, 0, 6, 0, 0, 1.6, 0, 0]),
      elements: new Uint8Array([14, 14, 8]),
    };

    const { bonds, positions, elements, nAtoms } = bondCall(run(free, grown));

    expect(bonds).toEqual([0, 2]);
    // No ghosts, so the renderer is handed the frame's own atoms, not frame 0's.
    expect(positions).toBe(grown.positions);
    expect(elements).toBe(grown.elements);
    expect(nAtoms).toBe(3);
  });

  it("reads no atom past a frame that lost atoms", () => {
    const shrunk: Frame = {
      frameId: 2,
      nAtoms: 1,
      positions: new Float32Array([0.5, 5, 5]),
      elements: new Uint8Array([14]),
    };

    const { bonds, nAtoms } = bondCall(run(siPair, shrunk));

    expect(bonds).toEqual([]);
    expect(nAtoms).toBe(1);
  });

  it("uses the frame's own cell when it carries one", () => {
    // Frame 0 has no cell; this frame's cell puts the pair across a face.
    const withCell: Frame = {
      frameId: 3,
      nAtoms: 2,
      positions: new Float32Array([0.5, 5, 5, 8.2, 5, 5]),
      box: BOX,
    };

    const { bonds, nAtoms } = bondCall(run({ ...siPair, box: null }, withCell));

    expect(bonds).toEqual([0, 2, 1, 3]);
    expect(nAtoms).toBe(4);
  });
});
