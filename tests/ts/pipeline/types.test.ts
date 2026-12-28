import { describe, it, expect } from "vitest";
import {
  canConnect,
  defaultParams,
  DEFAULT_DRAWING_BOUNDARY_TOLERANCE,
  NODE_PORTS,
  NODE_TYPE_LABELS,
  NODE_CATEGORY,
  DATA_TYPE_COLORS,
  MemoryFrameProvider,
  frameBytes,
} from "@/pipeline/types";
import type { PipelineNodeType } from "@/pipeline/types";

// ─── canConnect ─────────────────────────────────────────────────────

describe("canConnect", () => {
  it("allows particle → viewport particle", () => {
    expect(canConnect("load_structure", "particle", "viewport", "particle")).toBe(true);
  });

  it("allows trajectory → viewport trajectory", () => {
    expect(canConnect("load_structure", "trajectory", "viewport", "trajectory")).toBe(true);
  });

  it("allows cell → viewport cell", () => {
    expect(canConnect("load_structure", "cell", "viewport", "cell")).toBe(true);
  });

  it("allows particle → filter (generic node accepts particle)", () => {
    expect(canConnect("load_structure", "particle", "filter", "in")).toBe(true);
  });

  it("allows particle → modify (generic node accepts particle)", () => {
    expect(canConnect("load_structure", "particle", "modify", "in")).toBe(true);
  });

  // A generic node passes its input type through, so its output must be judged
  // by what the node can carry rather than by the "particle" placeholder on its
  // declared output port. Fading or hiding a species' bonds runs
  // `add_bond -> filter -> modify -> viewport.bond`, and that branch is the only
  // way to reach the viewport's bond stream.
  it("allows filter → viewport bond (generic output carries the bond stream)", () => {
    expect(canConnect("filter", "out", "viewport", "bond")).toBe(true);
  });

  it("allows modify → viewport bond (generic output carries the bond stream)", () => {
    expect(canConnect("modify", "out", "viewport", "bond")).toBe(true);
  });

  it("still allows modify → viewport particle", () => {
    expect(canConnect("modify", "out", "viewport", "particle")).toBe(true);
  });

  it("rejects modify → viewport cell (modify carries neither cells)", () => {
    expect(canConnect("modify", "out", "viewport", "cell")).toBe(false);
  });

  it("rejects color → viewport bond (color accepts particle only)", () => {
    expect(canConnect("color", "out", "viewport", "bond")).toBe(false);
  });

  it("rejects mismatched types: trajectory → viewport particle", () => {
    expect(canConnect("load_structure", "trajectory", "viewport", "particle")).toBe(false);
  });

  it("rejects cell → filter (generic only accepts particle/bond)", () => {
    expect(canConnect("load_structure", "cell", "filter", "in")).toBe(false);
  });

  it("returns false for null source handle", () => {
    expect(canConnect("load_structure", null, "viewport", "particle")).toBe(false);
  });

  it("returns false for null target handle", () => {
    expect(canConnect("load_structure", "particle", "viewport", null)).toBe(false);
  });

  it("returns false for non-existent source handle", () => {
    expect(canConnect("load_structure", "nonexistent", "viewport", "particle")).toBe(false);
  });

  it("returns false for non-existent target handle", () => {
    expect(canConnect("load_structure", "particle", "viewport", "nonexistent")).toBe(false);
  });

  it("allows bond → viewport bond (add_bond output → viewport)", () => {
    expect(canConnect("add_bond", "bond", "viewport", "bond")).toBe(true);
  });

  it("allows label → viewport label", () => {
    expect(canConnect("label_generator", "label", "viewport", "label")).toBe(true);
  });

  it("allows mesh → viewport mesh", () => {
    expect(canConnect("polyhedron_generator", "mesh", "viewport", "mesh")).toBe(true);
  });

  it("requires Coordination data for Polyhedra", () => {
    expect(
      canConnect("coordination_generator", "coordination", "polyhedron_generator", "coordination"),
    ).toBe(true);
    expect(canConnect("load_structure", "particle", "polyhedron_generator", "coordination")).toBe(
      false,
    );
  });

  it("allows particle → add_bond particle", () => {
    expect(canConnect("load_structure", "particle", "add_bond", "particle")).toBe(true);
  });
});

// ─── defaultParams ──────────────────────────────────────────────────

describe("defaultParams", () => {
  it("returns correct defaults for load_structure", () => {
    const params = defaultParams("load_structure");
    expect(params).toEqual({
      type: "load_structure",
      fileName: null,
      hasTrajectory: false,
      hasCell: false,
    });
  });

  it("returns correct defaults for filter", () => {
    const params = defaultParams("filter");
    expect(params).toEqual({
      type: "filter",
      query: "",
      bond_query: "",
    }); // bond_query is included in defaults
  });

  it("returns correct defaults for modify", () => {
    const params = defaultParams("modify");
    expect(params).toEqual({
      type: "modify",
      scale: 1.0,
      opacity: 1.0,
    });
  });

  it("returns correct defaults for color", () => {
    const params = defaultParams("color");
    expect(params).toEqual({
      type: "color",
      mode: "uniform",
      uniformColor: "#ff8800",
    });
  });

  it("returns correct defaults for representation", () => {
    const params = defaultParams("representation");
    expect(params).toEqual({
      type: "representation",
      mode: "atoms",
    });
  });

  it("returns correct defaults for viewport", () => {
    const params = defaultParams("viewport");
    expect(params).toEqual({
      type: "viewport",
      perspective: false,
      cellAxesVisible: true,
      pivotMarkerVisible: true,
    });
  });

  it("returns correct defaults for add_bond", () => {
    const params = defaultParams("add_bond");
    expect(params).toEqual({
      type: "add_bond",
      bondSource: "distance",
    });
  });

  it("returns correct defaults for polyhedron_generator", () => {
    const params = defaultParams("polyhedron_generator");
    expect(params).toEqual({
      type: "polyhedron_generator",
      opacity: 0.5,
      showEdges: false,
      edgeColor: "#dddddd",
      edgeWidth: 3,
    });
  });

  it("keeps Drawing Boundary and Coordination defaults separate", () => {
    expect(defaultParams("drawing_boundary")).toEqual({
      type: "drawing_boundary",
      xMin: 0,
      xMax: 1,
      yMin: 0,
      yMax: 1,
      zMin: 0,
      zMax: 1,
      tolerance: DEFAULT_DRAWING_BOUNDARY_TOLERANCE,
    });
    expect(DEFAULT_DRAWING_BOUNDARY_TOLERANCE).toBe(0.01);
    expect(defaultParams("coordination_generator")).toEqual({
      type: "coordination_generator",
      excludedCenters: [],
      excludedLigands: [],
      centerQuery: "",
      neighborQuery: "",
      cutoffTolerance: 1.15,
      boundaryMode: "complete",
    });
  });

  it("returns correct defaults for label_generator", () => {
    const params = defaultParams("label_generator");
    expect(params).toEqual({
      type: "label_generator",
      source: "element",
    });
  });

  it("returns correct defaults for vector_overlay", () => {
    const params = defaultParams("vector_overlay");
    expect(params).toEqual({
      type: "vector_overlay",
      scale: 1.0,
    });
  });

  it("returns correct defaults for load_trajectory", () => {
    const params = defaultParams("load_trajectory");
    expect(params).toEqual({
      type: "load_trajectory",
      fileName: null,
      source: "file",
    });
  });

  it("returns correct defaults for streaming", () => {
    const params = defaultParams("streaming");
    expect(params).toEqual({
      type: "streaming",
      connected: false,
    });
  });

  it("returns correct defaults for load_vector", () => {
    const params = defaultParams("load_vector");
    expect(params).toEqual({
      type: "load_vector",
      fileName: null,
    });
  });
});

// ─── NODE_PORTS completeness ────────────────────────────────────────

describe("NODE_PORTS", () => {
  const allNodeTypes: PipelineNodeType[] = [
    "load_structure",
    "load_trajectory",
    "load_vector",
    "streaming",
    "add_bond",
    "viewport",
    "filter",
    "modify",
    "color",
    "representation",
    "label_generator",
    "polyhedron_generator",
    "vector_overlay",
  ];

  it("defines ports for all node types", () => {
    for (const nodeType of allNodeTypes) {
      expect(NODE_PORTS[nodeType]).toBeDefined();
      expect(NODE_PORTS[nodeType].inputs).toBeInstanceOf(Array);
      expect(NODE_PORTS[nodeType].outputs).toBeInstanceOf(Array);
    }
  });

  it("load_structure has no inputs and 3 outputs", () => {
    const ports = NODE_PORTS["load_structure"];
    expect(ports.inputs).toHaveLength(0);
    expect(ports.outputs).toHaveLength(3);
  });

  it("viewport has 7 inputs and no outputs", () => {
    const ports = NODE_PORTS["viewport"];
    expect(ports.inputs).toHaveLength(7);
    expect(ports.outputs).toHaveLength(0);
  });
});

// ─── NODE_TYPE_LABELS ───────────────────────────────────────────────

describe("NODE_TYPE_LABELS", () => {
  it("has labels for all node types", () => {
    const allTypes: PipelineNodeType[] = [
      "load_structure",
      "load_trajectory",
      "load_vector",
      "add_bond",
      "viewport",
      "filter",
      "modify",
      "color",
      "representation",
      "label_generator",
      "polyhedron_generator",
      "vector_overlay",
    ];
    for (const t of allTypes) {
      expect(NODE_TYPE_LABELS[t]).toBeDefined();
      expect(typeof NODE_TYPE_LABELS[t]).toBe("string");
    }
  });
});

// ─── DATA_TYPE_COLORS ───────────────────────────────────────────────

describe("DATA_TYPE_COLORS", () => {
  it("defines colors for all data types", () => {
    const dataTypes = [
      "particle",
      "bond",
      "cell",
      "label",
      "mesh",
      "trajectory",
      "vector",
    ] as const;
    for (const dt of dataTypes) {
      expect(DATA_TYPE_COLORS[dt]).toBeDefined();
      expect(DATA_TYPE_COLORS[dt]).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });
});

// ─── frame byte accounting (performance HUD) ────────────────────────

describe("frameBytes", () => {
  it("counts positions alone for a fixed-topology frame", () => {
    expect(frameBytes({ frameId: 0, nAtoms: 2, positions: new Float32Array(6) })).toBe(24);
  });

  it("adds per-frame topology, cell and vector arrays when present", () => {
    const bytes = frameBytes({
      frameId: 0,
      nAtoms: 2,
      positions: new Float32Array(6),
      elements: new Uint8Array(2),
      bonds: new Uint32Array(2),
      nBonds: 1,
      box: new Float32Array(9),
      boxOrigin: new Float32Array(3),
      vectors: new Float32Array(12),
    });
    expect(bytes).toBe(24 + 2 + 8 + 36 + 12 + 48);
  });
});

describe("MemoryFrameProvider.heldBytes", () => {
  const meta = { nFrames: 3, timestepPs: 1, nAtoms: 2 };
  const frames = [1, 2].map((id) => ({ frameId: id, nAtoms: 2, positions: new Float32Array(6) }));

  it("sums every frame it holds", () => {
    expect(new MemoryFrameProvider(frames, meta).heldBytes()).toBe(48);
  });

  it("includes the base positions served as frame 0", () => {
    const p = new MemoryFrameProvider(frames, meta, new Float32Array(6));
    expect(p.heldBytes()).toBe(72);
    // Frames never change, so the total is computed once.
    expect(p.heldBytes()).toBe(72);
  });
});
