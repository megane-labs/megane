/**
 * Editing the pipeline while the viewer is paused on a trajectory frame.
 *
 * The bond mesh then shows the frame's distance bonds, which the viewer puts
 * there next to the pipeline (`useFrameDistanceBonds`). What a run of the
 * pipeline says about bonds is about the structure's, so applying it has to
 * bring those back first, even though the run found the same bonds as the last
 * one: the executor keeps a structure's bonds between runs.
 */

import { describe, it, expect } from "vitest";
import type { Edge } from "@xyflow/react";
import * as THREE from "three";
import { MoleculeRenderer } from "@/renderer/MoleculeRenderer";
import { ImpostorAtomMesh } from "@/renderer/ImpostorAtomMesh";
import { ImpostorBondMesh } from "@/renderer/ImpostorBondMesh";
import { applyViewportState } from "@/pipeline/apply";
import { computeFrameDistanceBonds } from "@/pipeline/executors/addBond";
import { edges, node } from "@/pipeline/graphFactory";
import { createPipelineStore } from "@/pipeline/store";
import type { PipelineGraph } from "@/pipeline/graphFactory";
import type { ViewportState } from "@/pipeline/types";
import type { Snapshot } from "@/types";

function structure(positions: number[], elements: number[], bonds: number[]): Snapshot {
  return {
    nAtoms: elements.length,
    nBonds: bonds.length / 2,
    nFileBonds: 0,
    positions: new Float32Array(positions),
    elements: new Uint8Array(elements),
    bonds: new Uint32Array(bonds),
    bondOrders: null,
    box: null,
    boxOrigin: null,
    atomChainIds: null,
    atomBFactors: null,
  };
}

/** A viewer without WebGL that shows `snapshot` through the pipeline `graph`. */
function open(snapshot: Snapshot, graph: PipelineGraph) {
  const renderer = new MoleculeRenderer();
  const atom = new ImpostorAtomMesh(8);
  const bond = new ImpostorBondMesh(8);
  atom.loadSnapshot(snapshot);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = renderer as any;
  internals.scene = new THREE.Scene();
  internals.atomRenderer = atom;
  internals.bondRenderer = bond;
  internals.snapshot = snapshot;

  const store = createPipelineStore();
  store.setState(graph);
  store.getState().setNodeSnapshot("load", { snapshot, frames: null, meta: null, labels: null });
  expect(store.getState().nodeErrors).toEqual({});
  let shown: ViewportState | null = null;
  const apply = () => {
    const { viewportState } = store.getState();
    applyViewportState(renderer, viewportState, shown, "load");
    shown = viewportState;
  };
  apply();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mesh = bond as any;
  return {
    /** What `Viewport` and `useFrameDistanceBonds` do with a frame. */
    showFrame(positions: number[]) {
      const frame = { frameId: 5, nAtoms: snapshot.nAtoms, positions: new Float32Array(positions) };
      renderer.updateFrame(frame);
      const found = computeFrameDistanceBonds(
        frame.positions,
        snapshot.elements,
        snapshot.nAtoms,
        null,
      );
      renderer.updateBondsExt(
        found.bondIndices,
        found.bondOrders,
        found.positions,
        found.elements,
        found.nAtoms,
      );
    },
    edit(nodeId: string, params: Record<string, unknown>) {
      store.getState().updateNodeParams(nodeId, params);
      apply();
    },
    /** The bonds on screen as `[atom, atom, opacity]`, and the color of the first one's end. */
    bonds(): [number, number, number][] {
      const at = (i: number) => Math.round(mesh.opacityBuf[i] * 100) / 100;
      return Array.from({ length: mesh.geo.instanceCount }, (_, i) => [
        mesh.atomABuf[i],
        mesh.atomBBuf[i],
        mesh.bondMaterial.uniforms.uUsePerBondOverrides.value ? at(i) : 1,
      ]);
    },
    firstColor: () => Array.from(mesh.colorABuf.subarray(0, 3)),
  };
}

const LOAD = node("load", "load_structure", { fileName: "x.xyz" });
const BOND = node("bond", "add_bond", { bondSource: "distance" });
const VIEW = node("view", "viewport");
const BASE: Parameters<typeof edges> = [
  ["load", "bond", "particle"],
  ["load", "view", "particle"],
];
const graph = (nodes: PipelineGraph["nodes"], ...more: Parameters<typeof edges>) => ({
  nodes,
  edges: edges(...BASE, ...more) as Edge[],
});

describe("editing the pipeline while paused on a frame", () => {
  // Four carbons in a row: two pairs in the structure, the middle two in the frame.
  const carbons = structure([0, 0, 0, 1.5, 0, 0, 10, 0, 0, 11.5, 0, 0], [6, 6, 6, 6], [0, 1, 2, 3]);
  const middle = [0, 0, 0, 5, 0, 0, 6.5, 0, 0, 11.5, 0, 0];

  it("shows the structure's bonds once the bonds no longer go by distance", () => {
    const viewer = open(carbons, graph([LOAD, BOND, VIEW], ["bond", "view", "bond"]));
    const own = [
      [0, 1, 1],
      [2, 3, 1],
    ];
    expect(viewer.bonds()).toEqual(own);
    viewer.showFrame(middle);
    expect(viewer.bonds()).toEqual([[1, 2, 1]]);
    viewer.edit("bond", { bondSource: "structure" });
    expect(viewer.bonds()).toEqual(own);
  });

  it("fades the bonds a filter names, not those with the same number in the frame", () => {
    // Two C–C and, between them, a C–O, which the filter names. In the frame the
    // first C–C is broken.
    const at = (x: number) => [0, 0, 0, x, 0, 0, 10, 0, 0, 11.4, 0, 0, 20, 0, 0, 21.5, 0, 0];
    const viewer = open(
      structure(at(1.5), [6, 6, 6, 8, 6, 6], [0, 1, 2, 3, 4, 5]),
      graph(
        [
          LOAD,
          BOND,
          node("filter", "filter", { query: "all", bond_query: 'element == "O"' }),
          node("modify", "modify", { opacity: 0.2 }),
          VIEW,
        ],
        ["bond", "filter", "bond", "in"],
        ["filter", "modify", "out", "in"],
        ["modify", "view", "out", "bond"],
      ),
    );
    viewer.showFrame(at(4));
    viewer.edit("modify", { opacity: 0.1 });
    expect(viewer.bonds()).toContainEqual([2, 3, 0.1]);
    expect(viewer.bonds()).toContainEqual([4, 5, 1]);
  });

  it("recolors the bonds of a structure whose file has none", () => {
    // Two gold atoms: the parser never bonds metals, the node does.
    const viewer = open(structure([0, 0, 0, 2.8, 0, 0], [79, 79], []), {
      nodes: [
        LOAD,
        node("bond", "add_bond", { bondSource: "distance", metalMetalBonds: true }),
        node("color", "color", { mode: "uniform", uniformColor: "#ff0000" }),
        VIEW,
      ],
      edges: edges(
        ["load", "bond", "particle"],
        ["load", "color", "particle", "in"],
        ["color", "view", "out", "particle"],
        ["bond", "view", "bond"],
      ),
    });
    expect(viewer.firstColor()).toEqual([255, 0, 0]);
    viewer.edit("color", { uniformColor: "#0000ff" });
    expect(viewer.firstColor()).toEqual([0, 0, 255]);
  });
});
