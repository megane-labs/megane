import { afterEach, describe, expect, it, vi } from "vitest";
import type { Node } from "@xyflow/react";
import * as kernel from "@/parsers/inferBondsJS";
import {
  bondSearch,
  distanceBondParams,
  findBonds,
  packBonds,
  rememberBonds,
  rememberedBytes,
  searchBonds,
  searchFrameBonds,
  type BondSearch,
  type DistanceBondParams,
} from "@/pipeline/distanceBonds";
import type { PipelineNodeData } from "@/pipeline/execute";
import { computeFrameDistanceBonds, executeAddBond } from "@/pipeline/executors/addBond";
import type { AddBondParams, BondData, ParticleData } from "@/pipeline/types";
import type { Snapshot } from "@/types";

const BOX = new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]);

/** An O–H inside the cell and a C–C across its x face. */
function atoms(): { positions: Float32Array; search: BondSearch } {
  return {
    positions: new Float32Array([5, 5, 5, 6, 5, 5, 0.4, 2, 2, 9.3, 2, 2]),
    search: bondSearch({ elements: new Uint8Array([8, 1, 6, 6]), nAtoms: 4, box: BOX }),
  };
}

/** Bonds no search finds here, to tell a remembered answer from a new one. */
const MARKER = { pairs: new Uint32Array([0, 3]), shifts: null };

afterEach(() => vi.restoreAllMocks());

describe("distanceBondParams", () => {
  const node = (params: Partial<AddBondParams>, enabled = true) =>
    ({
      type: "add_bond",
      data: { params: { type: "add_bond", ...params }, enabled },
    }) as unknown as Node<PipelineNodeData>;
  const distance = node({ bondSource: "distance", bondScale: 1.5 });
  const structure = node({ bondSource: "structure" });

  it("gives the params object of the node that bonds by distance", () => {
    expect(distanceBondParams([structure, distance])).toBe(distance.data.params);
    expect(distanceBondParams([structure])).toBeUndefined();
    expect(distanceBondParams([node({ bondSource: "distance" }, false)])).toBeUndefined();
    expect(distanceBondParams([])).toBeUndefined();
  });
});

describe("bondSearch", () => {
  const { search } = atoms();
  const { elements, nAtoms, box } = search;
  const criterion = (params?: DistanceBondParams) => {
    const { scale, options } = bondSearch({ elements, nAtoms, box }, params);
    return { scale, options };
  };

  it("takes the atoms as they are and nothing else of what holds them", () => {
    const snapshot = { ...search, positions: new Float32Array(12), nBonds: 0 };
    expect(bondSearch(snapshot)).toEqual(search);
    expect(bondSearch(snapshot).elements).toBe(elements);
  });

  it("resolves the scale and options of each radius set", () => {
    const covalent = { radiusSet: "covalent", radii: undefined, metalMetal: undefined };
    expect(criterion()).toEqual({ scale: 1.3, options: covalent });
    expect(
      criterion({ bondScale: 1.5, vdwScale: 9, bondRadii: { Al: 1 }, metalMetalBonds: true }),
    ).toEqual({
      scale: 1.5,
      options: { radiusSet: "covalent", radii: { Al: 1 }, metalMetal: true },
    });
    const vdw = { radiusSet: "vdw", radii: undefined };
    expect(criterion({ bondRadiusSet: "vdw" })).toEqual({ scale: 0.6, options: vdw });
    expect(criterion({ bondRadiusSet: "vdw", vdwScale: 0.8 }).scale).toBe(0.8);
  });
});

describe("findBonds", () => {
  it("searches when nothing is known about the positions", () => {
    const { positions, search } = atoms();
    const infer = vi.spyOn(kernel, "inferDistanceBonds");
    const { pairs, shifts } = findBonds(positions, search);
    expect(Array.from(pairs)).toEqual([0, 1, 2, 3]);
    expect(Array.from(shifts!)).toEqual([0, 0, 0, -1, 0, 0]);
    expect(infer).toHaveBeenCalledTimes(1);
  });

  it("answers with the bonds that came with the positions", () => {
    const { positions, search } = atoms();
    rememberBonds(positions, search, MARKER);
    const infer = vi.spyOn(kernel, "inferDistanceBonds");
    expect(findBonds(positions, search)).toBe(MARKER);
    // A node may spell out the defaults, or keep settings that do not apply.
    for (const params of [
      { bondScale: 1.3 },
      { bondRadii: {}, metalMetalBonds: false },
      { bondRadiusSet: "covalent", vdwScale: 0.9 },
    ] satisfies DistanceBondParams[]) {
      expect(findBonds(positions, bondSearch(search, params))).toBe(MARKER);
    }
    expect(infer).not.toHaveBeenCalled();
  });

  it("searches again for anything but the same atoms, cell and criterion", () => {
    const { positions, search } = atoms();
    rememberBonds(positions, search, MARKER);
    const others: [Float32Array, BondSearch][] = [
      [positions.slice(), search],
      [positions, { ...search, elements: search.elements.slice() }],
      [positions, { ...search, nAtoms: 3 }],
      [positions, { ...search, box: null }],
      [positions, { ...search, box: BOX.slice() }],
      [positions, bondSearch(search, { bondScale: 1.2 })],
      [positions, bondSearch(search, { bondRadii: { O: 0.7 } })],
      [positions, bondSearch(search, { metalMetalBonds: true })],
      [positions, bondSearch(search, { bondRadiusSet: "vdw", vdwScale: 1.3 })],
    ];
    for (const [p, s] of others) {
      expect(findBonds(p, s)).toEqual(searchBonds(p, s));
    }
  });
});

describe("rememberedBytes", () => {
  it("counts the arrays of the bonds kept for some positions", () => {
    const { positions, search } = atoms();
    expect(rememberedBytes(positions)).toBe(0);
    rememberBonds(positions, search, MARKER);
    expect(rememberedBytes(positions)).toBe(8);
    rememberBonds(positions, search, { ...MARKER, shifts: new Int8Array(3) });
    expect(rememberedBytes(positions)).toBe(11);
  });
});

describe("packBonds", () => {
  const pairs = new Uint32Array([0, 1, 2, 3]);

  it("drops the shifts when no bond leaves the cell", () => {
    expect(packBonds({ pairs, shifts: new Int32Array(6) })).toEqual({ pairs, shifts: null });
    expect(packBonds({ pairs, shifts: null })).toEqual({ pairs, shifts: null });
  });

  it("keeps every shift, in bytes when they fit", () => {
    const near = new Int32Array([0, 0, 0, -1, 2, 127]);
    expect(packBonds({ pairs, shifts: near }).shifts).toEqual(Int8Array.from(near));
    // An atom that diffused through more than a hundred cells.
    const far = new Int32Array([0, 0, 0, 128, 0, 0]);
    expect(packBonds({ pairs, shifts: far }).shifts).toBe(far);
  });
});

describe("searchFrameBonds", () => {
  it("gives the bonds packed, and frees what they were packed from", () => {
    const { positions, search } = atoms();
    const infer = vi.spyOn(kernel, "inferDistanceBonds");
    const found = () => infer.mock.results.at(-1)!.value as kernel.DistanceBonds;
    const bonds = searchFrameBonds(positions, search);
    expect(bonds).toEqual(packBonds(searchBonds(positions, search)));
    expect(bonds.shifts).toBeInstanceOf(Int8Array);
    expect((infer.mock.results[0].value as kernel.DistanceBonds).shifts).toHaveLength(0);
    // Shifts that did not fit are sent as they are.
    positions[9] = 9.3 + 200 * 10;
    const far = searchFrameBonds(positions, search);
    expect(far.shifts).toBe(found().shifts);
    expect(Array.from(far.shifts!)).toEqual([0, 0, 0, -201, 0, 0]);
    expect(searchFrameBonds(positions, { ...search, box: null }).shifts).toBeNull();
  });
});

describe("the Add Bond executor", () => {
  function particle(source: Snapshot): ParticleData {
    return {
      type: "particle",
      source,
      sourceNodeId: "ls",
      indices: null,
      scaleOverrides: null,
      opacityOverrides: null,
    } as unknown as ParticleData;
  }

  function structure({ positions, search }: ReturnType<typeof atoms>): Snapshot {
    return {
      ...search,
      positions,
      nBonds: 0,
      nFileBonds: 0,
      bonds: new Uint32Array(0),
      bondOrders: null,
      boxOrigin: null,
    } as unknown as Snapshot;
  }

  function addBond(source: Snapshot, params: Partial<AddBondParams> = {}): BondData {
    return executeAddBond(
      { type: "add_bond", bondSource: "distance", ...params },
      new Map([["particle", [particle(source)]]]),
    ).get("bond") as BondData;
  }

  it("draws a frame's bonds the same if a worker searched them", () => {
    const { positions, search } = atoms();
    const { elements, nAtoms, box } = search;
    const drawn = computeFrameDistanceBonds(positions, elements, nAtoms, box);
    expect(drawn.nBonds).toBe(3);

    for (const p of [positions, new Float32Array([5, 5, 5, 6, 5, 5, 2, 2, 2, 3.5, 2, 2])]) {
      const here = computeFrameDistanceBonds(p, elements, nAtoms, box);
      rememberBonds(p, search, packBonds(searchBonds(p, search)));
      const infer = vi.spyOn(kernel, "inferDistanceBonds");
      expect(computeFrameDistanceBonds(p, elements, nAtoms, box)).toEqual(here);
      expect(infer).not.toHaveBeenCalled();
      infer.mockRestore();
    }
  });

  it("gives a structure the same topology if a worker searched its bonds", () => {
    const { positions, search } = atoms();
    const snapshot = structure({ positions, search });
    const here = addBond(snapshot);
    expect(here.periodicTopology!.targetLatticeShifts).toEqual(new Int32Array([0, 0, 0, -1, 0, 0]));

    const found = searchBonds(positions, search);
    for (const bonds of [found, packBonds(found)]) {
      rememberBonds(positions, search, bonds);
      const infer = vi.spyOn(kernel, "inferDistanceBonds");
      expect(addBond(snapshot)).toEqual(here);
      expect(infer).not.toHaveBeenCalled();
      infer.mockRestore();
    }
  });

  it("searches a structure's bonds once for all runs of the pipeline", () => {
    const snapshot = structure(atoms());
    const infer = vi.spyOn(kernel, "inferDistanceBonds");
    const first = addBond(snapshot);
    // The next run gets the structure from the node before it, with other labels say.
    expect(addBond({ ...snapshot })).toEqual(first);
    expect(infer).toHaveBeenCalledTimes(1);
    // Another criterion is another search.
    expect(addBond(snapshot, { bondScale: 0.5 })).toBeUndefined();
    expect(addBond(snapshot)).toEqual(first);
    expect(infer).toHaveBeenCalledTimes(3);
  });

  it("keeps nothing with a frame, which is shown once", () => {
    const { positions, search } = atoms();
    computeFrameDistanceBonds(positions, search.elements, search.nAtoms, search.box);
    expect(rememberedBytes(positions)).toBe(0);
  });
});
