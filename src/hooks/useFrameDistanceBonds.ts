import { useEffect } from "react";
import type { RefObject } from "react";
import { computeFrameDistanceBonds } from "../pipeline/executors/addBond";
import { bondSearch, type DistanceBondParams } from "../pipeline/distanceBonds";
import type { FrameProvider } from "../pipeline/types";
import type { Frame, Snapshot } from "../types";

/** The renderer surface the per-frame bond refresh needs. */
export interface FrameBondRenderer {
  updateBondsExt(
    bondIndices: Uint32Array,
    bondOrders: Uint8Array | null,
    positions: Float32Array | null,
    elements: Uint8Array | null,
    nAtoms: number,
    imageMap?: null,
    ghostSources?: Uint32Array | null,
  ): void;
}

/**
 * Refresh distance-mode bonds for the current playback frame through the
 * `add_bond` executor's `computeFrameDistanceBonds`. Shared by every host
 * viewer so the transform has exactly one implementation (CRITICAL RULE #11
 * corollary: hosts call the node executor, they never reimplement it).
 */
export function useFrameDistanceBonds(options: {
  rendererRef: RefObject<FrameBondRenderer | null>;
  snapshot: Snapshot | null;
  frame: Frame | null;
  /** The pipeline's `distanceBondParams`; undefined leaves the bonds alone. */
  bondParams: DistanceBondParams | undefined;
  /** Where the frames come from: told what to search, it may bring them with their bonds. */
  provider?: FrameProvider | null;
  onBondCount?: (nBonds: number) => void;
}): void {
  const { rendererRef, snapshot, frame, bondParams, provider, onBondCount } = options;
  useEffect(() => {
    provider?.setBondSearch?.(bondParams && snapshot ? bondSearch(snapshot, bondParams) : null);
  }, [provider, snapshot, bondParams]);

  useEffect(() => {
    if (!bondParams || !snapshot || !frame) return;
    const renderer = rendererRef.current;
    if (!renderer) return;

    // A heterogeneous frame (atoms added or removed mid-run, e.g. an ion
    // implanted every few hundred steps) carries its own elements, and its own
    // cell when that varies. Frame 0's atom count would leave the added atoms
    // out of the inference and misplace every periodic ghost endpoint.
    const elements = frame.elements ?? snapshot.elements;
    const nAtoms = frame.elements ? frame.nAtoms : snapshot.nAtoms;
    const result = computeFrameDistanceBonds(
      frame.positions,
      elements,
      nAtoms,
      frame.box ?? snapshot.box,
      bondParams,
    );
    // With no cell-crossing bond the result carries no atom arrays and the
    // renderer falls back to the snapshot's, which a heterogeneous frame does
    // not share: hand it the frame's own.
    const frameArrays = result.positions === null && frame.elements !== undefined;
    renderer.updateBondsExt(
      result.bondIndices,
      result.bondOrders,
      frameArrays ? frame.positions : result.positions,
      frameArrays ? elements : result.elements,
      frameArrays ? nAtoms : result.nAtoms,
      null,
      // Which atom each ghost copies, so a recolored atom recolors its stubs.
      result.ghostSourceIndices ?? null,
    );
    onBondCount?.(result.nBonds);
  }, [snapshot, frame, bondParams, rendererRef, onBondCount]);
}
