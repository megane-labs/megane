/**
 * Structure parser entry points (PDB, GRO, XYZ, MOL/SDF, MOL2, CIF, mmCIF,
 * LAMMPS data, AMBER topology (.prmtop), ASE .traj).
 *
 * This module is a thin facade. The heavy file parse runs off the main thread
 * via `parseClient` (Web Worker, with a synchronous fallback); the small
 * bond/label helpers run synchronously on the main thread from `parseCore`.
 * Signatures are unchanged so callers and `openFile.ts` are untouched.
 */

import type { VectorChannel } from "../types";
import type { StructureParseResult } from "./parseCore";
import { parseStructureFile as parseFile } from "./parseClient";

const vectorChannels = new WeakMap<File, VectorChannel[]>();

export async function parseStructureFile(file: File): Promise<StructureParseResult> {
  const result = await parseFile(file);
  vectorChannels.set(file, result.vectorChannels);
  return result;
}

/**
 * The per-atom vectors parsing `file` found in it, for a host that has the
 * file parsed by `openFile`: a pipeline's nodes keep none of them.
 */
export function vectorChannelsOf(file: File): VectorChannel[] {
  return vectorChannels.get(file) ?? [];
}

export type { StructureParseResult } from "./parseCore";
export { parseStructureText } from "./parseClient";
export {
  indexStructureLazy,
  parseStructureHead,
  parseStructurePrefix,
  parserHeapBytes,
  prewarmParseWorker,
  shouldUseLazyStructure,
  type StructureLazyHandle,
  type StructureLazyResult,
} from "./parseClient";
export type { LazyStructureKind, FileStructureKind } from "./parseCore";
export {
  inferBondsDistance,
  parseTopBonds,
  parseTopBondsWithIncludes,
  parsePsfBonds,
  parsePdbBonds,
  extractLabelsFromFile,
} from "./parseCore";
