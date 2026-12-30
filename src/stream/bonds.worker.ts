/** Finds the bonds of the frames `frameBonds.ts` sends, in the order they come. */

import { bondBuffers, searchFrameBonds, type BondSearch } from "../pipeline/distanceBonds";
import { freeArray } from "../utils/buffers";

/** What the worker is sent. It answers each with the bonds. */
export interface FrameBondsRequest {
  positions: Float32Array;
  /** The cell the atoms repeat in, if any. */
  box: Float32Array | null;
  /** The search to do from now on, but for the cell; left out while it stays the same. */
  search?: BondSearch;
}

let search: BondSearch;

self.onmessage = ({ data }: MessageEvent<FrameBondsRequest>) => {
  const { positions, box } = data;
  search = data.search ?? search;
  const bonds = searchFrameBonds(positions, { ...search, box });
  freeArray(positions);
  self.postMessage(bonds, { transfer: bondBuffers(bonds) });
};
