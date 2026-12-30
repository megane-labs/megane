import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { StructureParseResult } from "@/parsers/structure";

const parseMock = vi.hoisted(() => vi.fn());
const shouldLazyMock = vi.hoisted(() => vi.fn(() => false));
const moreFramesMock = vi.hoisted(() => vi.fn());
vi.mock("@/parsers/structure", () => ({
  parseStructureFile: parseMock,
  shouldUseLazyStructure: shouldLazyMock,
}));
vi.mock("@/parsers/frameSniff", () => ({ mayHaveMoreFrames: moreFramesMock }));

import { useNodeLoadHandlers } from "@/hooks/useNodeLoadHandlers";
import { usePipelineStore } from "@/pipeline/store";
import { globalLoadHandlers } from "@/stores/loadHandlers";

// The hook registers into the load-handler slots rather than a module-level
// setter, so the test reads the registered handler back off the global bundle
// — which is what `useLoadHandlers()` resolves to with no provider mounted.
const captured = {
  get structure() {
    return globalLoadHandlers.structure;
  },
  set structure(fn) {
    globalLoadHandlers.setStructure(fn);
  },
};

function makeResult(overrides: Partial<StructureParseResult> = {}): StructureParseResult {
  return {
    snapshot: {
      nAtoms: 3,
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      elements: new Uint8Array([6, 1, 1]),
      bonds: new Uint32Array(0),
      box: null,
    },
    frames: [],
    meta: null,
    labels: null,
    vectorChannels: [],
    ...overrides,
  } as unknown as StructureParseResult;
}

function seedStore(nodeId = "n1") {
  usePipelineStore.setState({
    nodes: [
      {
        id: nodeId,
        type: "load_structure",
        position: { x: 0, y: 0 },
        data: {
          params: { type: "load_structure", fileName: "", hasTrajectory: false, hasCell: false },
          enabled: true,
        },
      } as never,
    ],
    setNodeSnapshot: vi.fn(),
    updateNodeParams: vi.fn(),
    setNodeParseError: vi.fn(),
    clearNodeParseError: vi.fn(),
    setFileVectors: vi.fn(),
  });
}

describe("useNodeLoadHandlers — double-parse fix", () => {
  beforeEach(() => {
    captured.structure = null;
    parseMock.mockReset();
    shouldLazyMock.mockReset();
    shouldLazyMock.mockReturnValue(false);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("parses the file once and forwards the parsed result to onUploadStructure for the primary node", async () => {
    seedStore("n1");
    const result = makeResult();
    parseMock.mockResolvedValue(result);
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const file = new File(["dummy"], "mol.pdb");
    await act(async () => {
      captured.structure?.("n1", file);
      await Promise.resolve();
    });

    // The file is read + WASM-parsed exactly ONCE (previously twice).
    expect(parseMock).toHaveBeenCalledTimes(1);
    // The legacy load path receives the already-parsed result, not just the file.
    expect(onUploadStructure).toHaveBeenCalledTimes(1);
    expect(onUploadStructure).toHaveBeenCalledWith(file, result);
    // The node snapshot is still populated from the same parse.
    expect(usePipelineStore.getState().setNodeSnapshot).toHaveBeenCalledTimes(1);
  });

  it("does NOT drive the legacy load path for a non-primary node", async () => {
    seedStore("n1");
    parseMock.mockResolvedValue(makeResult());
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const file = new File(["dummy"], "mol.pdb");
    await act(async () => {
      captured.structure?.("n2", file);
      await Promise.resolve();
    });

    expect(parseMock).toHaveBeenCalledTimes(1);
    expect(onUploadStructure).not.toHaveBeenCalled();
  });

  it.each([
    ["big.xyz", "xyz"],
    ["md.traj", "traj"],
    ["models.pdb", "pdb"],
    ["md.lammpstrj", "lammpstrj"],
    ["md.dump", "lammpstrj"],
    ["md.trj", "lammpstrj"],
    ["dump.melt.100", "lammpstrj"],
  ])(
    "routes a large multi-frame %s to the lazy loader without an eager parse",
    async (name, kind) => {
      seedStore("n1");
      shouldLazyMock.mockReturnValue(true);
      moreFramesMock.mockResolvedValue(true);
      const onUploadStructure = vi.fn();

      renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

      const file = new File(["dummy"], name);
      await act(async () => {
        captured.structure?.("n1", file);
        await Promise.resolve();
      });

      // No eager full-file parse; the file is handed to the lazy loader (no preParsed).
      expect(parseMock).not.toHaveBeenCalled();
      expect(onUploadStructure).toHaveBeenCalledExactlyOnceWith(file);
      expect(shouldLazyMock).toHaveBeenCalledWith(kind, file.size);
      expect(moreFramesMock).toHaveBeenCalledWith(file, kind);
    },
  );

  it("parses a large file with one frame eagerly instead of streaming it", async () => {
    seedStore("n1");
    shouldLazyMock.mockReturnValue(true);
    moreFramesMock.mockResolvedValue(false);
    const result = makeResult();
    parseMock.mockResolvedValue(result);
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const file = new File(["dummy"], "water_100k.pdb");
    await act(async () => {
      captured.structure?.("n1", file);
    });
    await vi.waitFor(() => expect(onUploadStructure).toHaveBeenCalled());

    // One parse on the node's own path; the legacy loader reuses it.
    expect(parseMock).toHaveBeenCalledExactlyOnceWith(file);
    expect(onUploadStructure).toHaveBeenCalledExactlyOnceWith(file, result);
    expect(usePipelineStore.getState().setNodeSnapshot).toHaveBeenCalledTimes(1);
  });

  it("falls back to the eager path when a large file's head cannot be read", async () => {
    seedStore("n1");
    shouldLazyMock.mockReturnValue(true);
    moreFramesMock.mockRejectedValue(new Error("unreadable"));
    parseMock.mockRejectedValue(new Error("unreadable"));
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    await act(async () => {
      captured.structure?.("n1", new File(["dummy"], "broken.pdb"));
    });

    // The eager parse surfaces the read error on the node.
    await vi.waitFor(() =>
      expect(usePipelineStore.getState().setNodeParseError).toHaveBeenCalledWith(
        "n1",
        "Failed to parse file: unreadable",
      ),
    );
    expect(onUploadStructure).not.toHaveBeenCalled();
  });

  it("does not stream a file that a newer one replaced while its head was read", async () => {
    seedStore("n1");
    shouldLazyMock.mockReturnValueOnce(true).mockReturnValue(false);
    let answer!: (more: boolean) => void;
    moreFramesMock.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    parseMock.mockResolvedValue(makeResult());
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const newer = new File(["dummy"], "small.xyz");
    await act(async () => {
      captured.structure?.("n1", new File(["dummy"], "big.xyz"));
      captured.structure?.("n1", newer);
    });
    await act(async () => answer(true));
    expect(onUploadStructure).toHaveBeenCalledExactlyOnceWith(newer, expect.anything());
  });

  it("keeps the eager path for a small XYZ (lazy declined)", async () => {
    seedStore("n1");
    shouldLazyMock.mockReturnValue(false);
    parseMock.mockResolvedValue(makeResult());
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const file = new File(["dummy"], "small.xyz");
    await act(async () => {
      captured.structure?.("n1", file);
      await Promise.resolve();
    });

    expect(parseMock).toHaveBeenCalledTimes(1);
    expect(onUploadStructure).toHaveBeenCalledWith(file, expect.anything());
  });

  describe("two loads into one node finishing out of order", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it("keeps the later file when the earlier parse finishes last", async () => {
      seedStore("n1");
      const big = deferred<StructureParseResult>();
      const small = deferred<StructureParseResult>();
      parseMock.mockReturnValueOnce(big.promise).mockReturnValueOnce(small.promise);
      const onUploadStructure = vi.fn();
      renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

      const bigFile = new File(["big"], "big.pdb");
      const smallFile = new File(["small"], "small.xyz");
      await act(async () => {
        captured.structure?.("n1", bigFile);
        captured.structure?.("n1", smallFile);
        small.resolve(makeResult());
        await small.promise;
        big.resolve(makeResult());
        await big.promise;
        await Promise.resolve();
      });

      expect(onUploadStructure).toHaveBeenCalledTimes(1);
      expect(onUploadStructure).toHaveBeenCalledWith(smallFile, expect.anything());
      expect(usePipelineStore.getState().setNodeSnapshot).toHaveBeenCalledTimes(1);
    });

    it("does not report the failure of a parse a later load replaced", async () => {
      seedStore("n1");
      const big = deferred<StructureParseResult>();
      parseMock.mockReturnValueOnce(big.promise).mockResolvedValueOnce(makeResult());
      const onUploadStructure = vi.fn();
      renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

      await act(async () => {
        captured.structure?.("n1", new File(["big"], "big.pdb"));
        captured.structure?.("n1", new File(["small"], "small.xyz"));
        await Promise.resolve();
        big.reject(new Error("malformed"));
        await big.promise.catch(() => {});
        await Promise.resolve();
      });

      expect(usePipelineStore.getState().setNodeParseError).not.toHaveBeenCalled();
      expect(onUploadStructure).toHaveBeenCalledTimes(1);
    });
  });

  it("does not call onUploadStructure when parsing fails", async () => {
    seedStore("n1");
    parseMock.mockRejectedValue(new Error("bad file"));
    const onUploadStructure = vi.fn();

    renderHook(() => useNodeLoadHandlers({ snapshot: null, onUploadStructure }));

    const file = new File(["dummy"], "mol.pdb");
    await act(async () => {
      captured.structure?.("n1", file);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onUploadStructure).not.toHaveBeenCalled();
    expect(usePipelineStore.getState().setNodeParseError).toHaveBeenCalledTimes(1);
  });
});
