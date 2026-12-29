/**
 * The search behind the `add_bond` node's distance mode: which atoms bond, and
 * which repeat of the second one each bond goes to.
 *
 * The search is the costly part of showing a structure or a frame, so a worker
 * that has just read some positions does it right there and hands the bonds over
 * with them (`rememberBonds`). The executor asks for the bonds of the positions
 * it was given (`findBonds`) and need not know who found them: a search nobody
 * has done, or only with other settings, runs on the spot. It keeps what it
 * found for a structure, whose bonds every run of the pipeline asks for, but
 * not for a frame, which is one of many and shown once.
 */

import {
  DEFAULT_BOND_SCALE,
  DEFAULT_VDW_BOND_SCALE,
  inferDistanceBonds,
  resolveBondRadii,
  type DistanceBondOptions,
  type DistanceBonds,
} from "../parsers/inferBondsJS";
import { freeArray } from "../utils/buffers";
import type { Node } from "@xyflow/react";
import type { Frame } from "../types";
import type { PipelineNodeData } from "./execute";
import type { AddBondParams } from "./types";

/** The Add Bond params that decide which atoms bond by distance. */
export type DistanceBondParams = Pick<
  AddBondParams,
  "bondRadiusSet" | "bondScale" | "vdwScale" | "bondRadii" | "metalMetalBonds"
>;

/**
 * Params of the `add_bond` node that bonds by distance, or undefined when the
 * pipeline has none switched on: only then do the bonds depend on the frame on
 * screen. It is the node's own params object, so the reference only changes when
 * the node does and the function is safe to use as a store selector.
 */
export function distanceBondParams(
  nodes: ReadonlyArray<Node<PipelineNodeData>>,
): DistanceBondParams | undefined {
  for (const { data } of nodes) {
    const { params, enabled } = data;
    if (enabled && params.type === "add_bond" && params.bondSource === "distance") return params;
  }
  return undefined;
}

/** The atoms bonds are searched between, apart from where they are. */
export interface BondedAtoms {
  elements: Uint8Array;
  nAtoms: number;
  /** The cell the atoms repeat in, if any. */
  box: Float32Array | null;
}

/**
 * The atoms a frame of `structure` shows. Its cell may differ from frame to
 * frame, and so may the atoms themselves: some are added or removed mid-run,
 * e.g. an ion implanted every few hundred steps.
 */
export function frameAtoms(frame: Frame, structure: BondedAtoms): BondedAtoms {
  return {
    elements: frame.elements ?? structure.elements,
    nAtoms: frame.elements ? frame.nAtoms : structure.nAtoms,
    box: frame.box ?? structure.box,
  };
}

/** All that decides the bonds of some positions besides the positions. */
export interface BondSearch extends BondedAtoms {
  scale: number;
  options: DistanceBondOptions;
}

/**
 * The search an Add Bond node with `params` does among `atoms`: covalent radii
 * at `bondScale` (default 1.3) with the metal rule, or — for
 * `bondRadiusSet: "vdw"` — the legacy van der Waals radii at `vdwScale`
 * (default 0.6).
 */
export function bondSearch(
  { elements, nAtoms, box }: BondedAtoms,
  params: DistanceBondParams = {},
): BondSearch {
  if (params.bondRadiusSet === "vdw") {
    const options: DistanceBondOptions = { radiusSet: "vdw", radii: params.bondRadii };
    return { elements, nAtoms, box, scale: params.vdwScale ?? DEFAULT_VDW_BOND_SCALE, options };
  }
  const options: DistanceBondOptions = {
    radiusSet: "covalent",
    radii: params.bondRadii,
    metalMetal: params.metalMetalBonds,
  };
  return { elements, nAtoms, box, scale: params.bondScale ?? DEFAULT_BOND_SCALE, options };
}

/** Find the bonds between atoms at `positions`. */
export function searchBonds(positions: Float32Array, search: BondSearch): DistanceBonds {
  const { elements, nAtoms, box, scale, options } = search;
  return inferDistanceBonds(positions, elements, nAtoms, scale, box, options);
}

/**
 * `bonds` in as few bytes as they fit in, for the many frames that are kept
 * ahead of playback: most bonds stay in the cell, and the others rarely go
 * further than the next one.
 */
export function packBonds({ pairs, shifts }: DistanceBonds): DistanceBonds {
  if (!shifts || shifts.every((n) => n === 0)) return { pairs, shifts: null };
  const packed = Int8Array.from(shifts);
  return { pairs, shifts: shifts.every((n, i) => n === packed[i]) ? packed : shifts };
}

/** Find the bonds at `positions` in a worker, which sends them as they are and keeps nothing. */
export function searchFrameBonds(positions: Float32Array, search: BondSearch): DistanceBonds {
  const found = searchBonds(positions, search);
  const bonds = packBonds(found);
  if (found.shifts && found.shifts !== bonds.shifts) freeArray(found.shifts);
  return bonds;
}

/** The buffers a worker transfers with `bonds`. */
export function bondBuffers(bonds: DistanceBonds | undefined): Transferable[] {
  return [bonds?.pairs, bonds?.shifts].flatMap((array) => (array ? [array.buffer] : []));
}

/** Bonds already found, held as long as the positions they are for. */
const remembered = new WeakMap<Float32Array, { search: BondSearch; bonds: DistanceBonds }>();

/** Keep the bonds `searchBonds(positions, search)` found, here or in a worker. */
export function rememberBonds(
  positions: Float32Array,
  search: BondSearch,
  bonds: DistanceBonds,
): void {
  remembered.set(positions, { search, bonds });
}

/** Bytes of the bonds kept for `positions`. */
export function rememberedBytes(positions: Float32Array): number {
  const { pairs, shifts } = remembered.get(positions)?.bonds ?? {};
  return (pairs?.byteLength ?? 0) + (shifts?.byteLength ?? 0);
}

/**
 * What `searchBonds(positions, search)` finds, without searching if the bonds
 * came with the positions. Arrays are compared by identity: none of them is
 * changed in place.
 */
export function findBonds(positions: Float32Array, search: BondSearch): DistanceBonds {
  const known = remembered.get(positions);
  return known && isSameSearch(known.search, search) ? known.bonds : searchBonds(positions, search);
}

/** Whether `a` and `b` find the same bonds at any positions; arrays are compared by identity. */
export function isSameSearch(a: BondSearch, b: BondSearch): boolean {
  return (
    a.elements === b.elements &&
    a.nAtoms === b.nAtoms &&
    a.box === b.box &&
    a.scale === b.scale &&
    optionsKey(a.options) === optionsKey(b.options)
  );
}

/** Equal for options that bond the same atoms, defaults spelled out or not. */
function optionsKey({ radiusSet, radii, metalMetal = false }: DistanceBondOptions): string {
  return JSON.stringify([radiusSet, metalMetal, resolveBondRadii(radii)]);
}
