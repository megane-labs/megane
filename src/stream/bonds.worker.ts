/** Finds the bonds of the frames `frameBonds.ts` sends, in the order they come. */

import { bondBuffers, packBonds, searchBonds, type BondSearch } from "../pipeline/distanceBonds";

/** What the worker is sent. It answers each with the bonds. */
export interface FrameBondsRequest {
  positions: Float32Array;
  search: BondSearch;
}

self.onmessage = ({ data }: MessageEvent<FrameBondsRequest>) => {
  const bonds = packBonds(searchBonds(data.positions, data.search));
  self.postMessage(bonds, { transfer: bondBuffers(bonds) });
};
