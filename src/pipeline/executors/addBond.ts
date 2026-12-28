import type {
  PipelineData,
  ParticleData,
  BondData,
  AddBondParams,
  PeriodicBondTopologyData,
  PeriodicImageMap,
} from "../types";
import {
  inferDistanceBonds,
  DEFAULT_BOND_SCALE,
  DEFAULT_VDW_BOND_SCALE,
  type DistanceBondOptions,
} from "../../parsers/inferBondsJS";
import { invert3x3 } from "./mathUtils";
import { positionsWithPeriodicImages } from "../../logic/periodicImages";
import { collectDisplaySites, displaySiteKey, type DisplaySite } from "./displaySites";
import { minimumImageTargetShift } from "./periodicDisplacements";

/**
 * Bonds ready to draw: those inside the cell as they are, those crossing a
 * periodic boundary replaced with half-bonds to ghost atoms.
 */
export interface PbcBondResult {
  bondIndices: Uint32Array;
  bondOrders: Uint8Array | null;
  nBonds: number;
  // Extended positions/elements including ghost atoms (null when no PBC bonds)
  positions: Float32Array | null;
  elements: Uint8Array | null;
  nAtoms: number;
  /** Source atom + lattice shift of each appended ghost atom (see BondData.imageMap). */
  imageMap?: PeriodicImageMap | null;
  /** Source atom of each appended ghost / image atom (see `BondData.ghostSourceIndices`). */
  ghostSourceIndices?: Uint32Array | null;
}

/** Attach one minimum-image lattice shift to each explicit structural bond. */
function topologyFromPairs(
  bondIndices: Uint32Array,
  bondOrders: Uint8Array | null,
  particle: ParticleData,
): PeriodicBondTopologyData {
  const snapshot = particle.source;
  const box = snapshot.box;
  const inverse = box && box.some((value) => value !== 0) ? invert3x3(box) : null;
  const targetLatticeShifts = new Int32Array((bondIndices.length / 2) * 3);
  if (inverse) {
    for (let bond = 0; bond < bondIndices.length / 2; bond++) {
      const source = bondIndices[bond * 2];
      const target = bondIndices[bond * 2 + 1];
      const dx = snapshot.positions[target * 3] - snapshot.positions[source * 3];
      const dy = snapshot.positions[target * 3 + 1] - snapshot.positions[source * 3 + 1];
      const dz = snapshot.positions[target * 3 + 2] - snapshot.positions[source * 3 + 2];
      const [a, b, c] = minimumImageTargetShift(dx, dy, dz, inverse);
      targetLatticeShifts[bond * 3] = a;
      targetLatticeShifts[bond * 3 + 1] = b;
      targetLatticeShifts[bond * 3 + 2] = c;
    }
  }
  return { bondIndices, targetLatticeShifts, bondOrders };
}

/** The Add Bond params that decide which atoms bond by distance. */
export type DistanceBondParams = Pick<
  AddBondParams,
  "bondRadiusSet" | "bondScale" | "vdwScale" | "bondRadii" | "metalMetalBonds"
>;

/**
 * The scale and options `params` asks `inferDistanceBonds` for: covalent
 * radii at `bondScale` (default 1.3) with the metal rule, or — for
 * `bondRadiusSet: "vdw"` — the legacy van der Waals radii at `vdwScale`
 * (default 0.6).
 */
export function distanceBondCriterion(params: DistanceBondParams): {
  scale: number;
  options: DistanceBondOptions;
} {
  if (params.bondRadiusSet === "vdw") {
    return {
      scale: params.vdwScale ?? DEFAULT_VDW_BOND_SCALE,
      options: { radiusSet: "vdw", radii: params.bondRadii },
    };
  }
  return {
    scale: params.bondScale ?? DEFAULT_BOND_SCALE,
    options: { radiusSet: "covalent", radii: params.bondRadii, metalMetal: params.metalMetalBonds },
  };
}

/** The atoms of a structure or of one trajectory frame, in their cell. */
interface PlacedAtoms {
  positions: Float32Array;
  elements: Uint8Array;
  nAtoms: number;
  box: Float32Array | null;
}

/**
 * Bonds between atoms by distance, without moving any of them. Several periodic
 * images of one atom within reach of another are separate bonds.
 */
function inferDistancePeriodicTopology(
  atoms: PlacedAtoms,
  params: DistanceBondParams,
): PeriodicBondTopologyData {
  const { scale, options } = distanceBondCriterion(params);
  const { positions, elements, nAtoms, box } = atoms;
  const { pairs, shifts } = inferDistanceBonds(positions, elements, nAtoms, scale, box, options);
  return {
    bondIndices: pairs,
    targetLatticeShifts: shifts ?? new Int32Array((pairs.length / 2) * 3),
    bondOrders: null,
  };
}

/**
 * Draw a periodic topology as ordinary bonds (OVITO-style). A bond that leaves
 * the cell becomes two half-bonds: from each of its atoms to a ghost, a copy of
 * the other atom at the image next to it.
 *
 * Ghosts are appended after the first `nAtoms` atoms of the positions/elements
 * arrays so the impostor bond renderer handles them without modification. Their
 * indices start at `nAtoms`, so anything the buffers hold past `nAtoms` is
 * dropped rather than left between the real atoms and the ghosts, where it
 * would take the ghosts' indices.
 */
function renderPeriodicTopology(
  atoms: PlacedAtoms,
  topology: PeriodicBondTopologyData,
): PbcBondResult {
  const { positions, elements, nAtoms, box } = atoms;
  const { bondIndices, targetLatticeShifts: shifts, bondOrders } = topology;
  const nBonds = bondIndices.length / 2;
  let nCrossing = 0;
  for (let s = 0; s < nBonds * 3; s += 3) {
    if (shifts[s] !== 0 || shifts[s + 1] !== 0 || shifts[s + 2] !== 0) nCrossing++;
  }
  if (!box || nCrossing === 0) {
    return { bondIndices, bondOrders, nBonds, positions: null, elements: null, nAtoms: 0 };
  }

  const nGhosts = nCrossing * 2;
  const outBonds = new Uint32Array((nBonds + nCrossing) * 2);
  const outOrders = bondOrders && new Uint8Array(nBonds + nCrossing);
  const sourceIndices = new Uint32Array(nGhosts);
  const latticeShifts = new Int32Array(nGhosts * 3);
  const outElements = new Uint8Array(nAtoms + nGhosts);
  outElements.set(elements.subarray(0, nAtoms));
  let ghost = 0;
  let out = 0;
  for (let bond = 0; bond < nBonds; bond++) {
    const source = bondIndices[bond * 2];
    const target = bondIndices[bond * 2 + 1];
    const a = shifts[bond * 3];
    const b = shifts[bond * 3 + 1];
    const c = shifts[bond * 3 + 2];
    if (a === 0 && b === 0 && c === 0) {
      outBonds[out * 2] = source;
      outBonds[out * 2 + 1] = target;
      if (outOrders) outOrders[out] = bondOrders![bond];
      out++;
      continue;
    }
    // The target's image next to the source, then the source's next to the target.
    for (let end = 0; end < 2; end++) {
      const copied = end === 0 ? target : source;
      const sign = end === 0 ? 1 : -1;
      sourceIndices[ghost] = copied;
      latticeShifts[ghost * 3] = sign * a;
      latticeShifts[ghost * 3 + 1] = sign * b;
      latticeShifts[ghost * 3 + 2] = sign * c;
      outElements[nAtoms + ghost] = elements[copied];
      outBonds[out * 2] = end === 0 ? source : target;
      outBonds[out * 2 + 1] = nAtoms + ghost;
      if (outOrders) outOrders[out] = bondOrders![bond];
      ghost++;
      out++;
    }
  }

  const imageMap: PeriodicImageMap = { sourceIndices, latticeShifts };
  return {
    bondIndices: outBonds,
    bondOrders: outOrders,
    nBonds: out,
    positions: positionsWithPeriodicImages(positions, nAtoms, imageMap, box),
    elements: outElements,
    nAtoms: nAtoms + nGhosts,
    imageMap,
    ghostSourceIndices: sourceIndices,
  };
}

/** Repeat a periodic structural topology over Drawing Boundary atom copies. */
export function expandPeriodicTopologyForDrawingBoundary(
  particle: ParticleData,
  topology: PeriodicBondTopologyData,
): PbcBondResult {
  const boundary = particle.drawingBoundary!;
  const snapshot = particle.source;
  const positions = new Float32Array(snapshot.positions.length + boundary.images.positions.length);
  positions.set(snapshot.positions);
  positions.set(boundary.images.positions, snapshot.positions.length);
  const elements = new Uint8Array(snapshot.elements.length + boundary.images.elements.length);
  elements.set(snapshot.elements);
  elements.set(boundary.images.elements, snapshot.elements.length);

  const { sites, byKey: sitesByKey } = collectDisplaySites(
    snapshot.positions,
    snapshot.nAtoms,
    boundary,
  );
  const sitesBySource = new Map<number, DisplaySite[]>();
  for (const site of sites) {
    const bySource = sitesBySource.get(site.sourceIndex) ?? [];
    bySource.push(site);
    sitesBySource.set(site.sourceIndex, bySource);
  }

  const expanded: number[] = [];
  const orders: number[] = [];
  const seen = new Set<string>();
  for (let bond = 0; bond < topology.bondIndices.length / 2; bond++) {
    const sourceA = topology.bondIndices[bond * 2];
    const sourceB = topology.bondIndices[bond * 2 + 1];
    const relativeA = topology.targetLatticeShifts[bond * 3];
    const relativeB = topology.targetLatticeShifts[bond * 3 + 1];
    const relativeC = topology.targetLatticeShifts[bond * 3 + 2];
    for (const siteA of sitesBySource.get(sourceA) ?? []) {
      const siteB = sitesByKey.get(
        displaySiteKey(
          sourceB,
          siteA.shiftA + relativeA,
          siteA.shiftB + relativeB,
          siteA.shiftC + relativeC,
        ),
      );
      if (!siteB) continue;
      const key =
        siteA.dataIndex < siteB.dataIndex
          ? `${siteA.dataIndex}:${siteB.dataIndex}`
          : `${siteB.dataIndex}:${siteA.dataIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      expanded.push(siteA.dataIndex, siteB.dataIndex);
      if (topology.bondOrders) orders.push(topology.bondOrders[bond]);
    }
  }
  return {
    bondIndices: new Uint32Array(expanded),
    bondOrders: topology.bondOrders ? new Uint8Array(orders) : null,
    nBonds: expanded.length / 2,
    positions,
    elements,
    nAtoms: elements.length,
    imageMap: {
      sourceIndices: boundary.images.sourceIndices,
      latticeShifts: boundary.images.latticeShifts,
    },
    ghostSourceIndices: boundary.images.sourceIndices,
  };
}

/**
 * Distance-mode bonds for a single playback frame: the per-frame counterpart
 * of `executeAddBond`'s distance path. Host viewers must call this during
 * trajectory playback instead of reimplementing the transform (CRITICAL RULE
 * #11 corollary: hosts call the node executor, they never fork it).
 */
export function computeFrameDistanceBonds(
  framePositions: Float32Array,
  elements: Uint8Array,
  nAtoms: number,
  box: Float32Array | null,
  params: DistanceBondParams = {},
): PbcBondResult {
  const atoms: PlacedAtoms = { positions: framePositions, elements, nAtoms, box };
  return renderPeriodicTopology(atoms, inferDistancePeriodicTopology(atoms, params));
}

/**
 * Bond stream for exactly the bonds a snapshot carries — file bonds, parser
 * inferred bonds, and bonds asserted by edit ops alike — regardless of
 * `nFileBonds`. megane Builder's view (see `builder/view.ts`)
 * draws the loader's output with these rather than re-inferring anything, so
 * what the user drew is what they see. PBC half-bonds get their ghost atoms
 * as in the "structure" source of `executeAddBond`.
 */
export function bondDataFromSnapshotBonds(particle: ParticleData): BondData | null {
  const snapshot = particle.source;
  if (snapshot.nBonds === 0 || snapshot.bonds.length === 0) return null;
  const topology = topologyFromPairs(snapshot.bonds, snapshot.bondOrders, particle);
  const rendered = renderPeriodicTopology(snapshot, topology);
  return {
    type: "bond",
    sourceNodeId: particle.sourceNodeId,
    bondIndices: rendered.bondIndices,
    bondOrders: rendered.bondOrders,
    nBonds: rendered.nBonds,
    scale: 1,
    opacity: 1,
    positions: rendered.positions,
    elements: rendered.elements,
    nAtoms: rendered.nAtoms,
    imageMap: rendered.imageMap ?? null,
    atomElements: snapshot.elements,
    ghostSourceIndices: rendered.ghostSourceIndices ?? null,
    selectedBondIndices: null,
    bondOpacityOverrides: null,
    periodicTopology: topology,
  };
}

export function executeAddBond(
  params: AddBondParams,
  inputs: Map<string, PipelineData[]>,
): Map<string, PipelineData> {
  const outputs = new Map<string, PipelineData>();
  const particleData = inputs.get("particle")?.[0] as ParticleData | undefined;
  if (!particleData) return outputs;

  const snapshot = particleData.source;
  let topology: PeriodicBondTopologyData | null = null;
  if (params.bondSource === "structure" && snapshot.nFileBonds > 0) {
    topology = topologyFromPairs(snapshot.bonds, snapshot.bondOrders, particleData);
  } else if (params.bondSource === "structure" && snapshot.nBonds > 0) {
    // The file declares no bonds (a PDB without CONECT records): every bond
    // the snapshot carries was inferred by the parser, so infer them here the
    // way the "distance" source does — with this node's scale, radii and
    // metal rule, and across periodic boundaries. A structure carrying no
    // bonds at all stays bondless: edit ops assert their bond set, so deleting
    // every bond must stick.
    topology = inferDistancePeriodicTopology(snapshot, params);
  } else if (params.bondSource === "file") {
    const raw = params.bondFileData;
    if (raw && raw.length >= 2) {
      const validPairs: number[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        const a = raw[i];
        const b = raw[i + 1];
        if (a < snapshot.nAtoms && b < snapshot.nAtoms) validPairs.push(a, b);
      }
      topology = topologyFromPairs(new Uint32Array(validPairs), null, particleData);
    }
  } else if (params.bondSource === "distance") {
    topology = inferDistancePeriodicTopology(snapshot, params);
  }

  if (!topology || topology.bondIndices.length === 0) return outputs;
  const rendered = particleData.drawingBoundary
    ? expandPeriodicTopologyForDrawingBoundary(particleData, topology)
    : renderPeriodicTopology(snapshot, topology);

  const bond: BondData = {
    type: "bond",
    sourceNodeId: particleData.sourceNodeId,
    bondIndices: rendered.bondIndices,
    bondOrders: rendered.bondOrders,
    nBonds: rendered.nBonds,
    scale: 1,
    opacity: 1,
    positions: rendered.positions,
    elements: rendered.elements,
    nAtoms: rendered.nAtoms,
    imageMap: rendered.imageMap ?? null,
    atomElements: snapshot.elements,
    ghostSourceIndices: rendered.ghostSourceIndices ?? null,
    selectedBondIndices: null,
    bondOpacityOverrides: null,
    periodicTopology: topology,
  };
  outputs.set("bond", bond);

  return outputs;
}
