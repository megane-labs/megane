import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook } from "@testing-library/react";
import type { StructureParseResult } from "@/parsers/structure";

const localMock = vi.hoisted(() => ({
  loadFile: vi.fn(),
  loadXtc: vi.fn(),
  seekFrame: vi.fn(),
  snapshot: null,
  frame: null,
  meta: null,
  currentFrame: 0,
  currentFrameRef: { current: 0 },
}));

vi.mock("@/hooks/useMeganeLocal", () => ({
  useMeganeLocal: () => localMock,
}));
vi.mock("@/hooks/useMeganeWebSocket", () => ({
  useMeganeWebSocket: () => ({ snapshot: null, meta: null }),
}));

import { useDataSource } from "@/hooks/useDataSource";

describe("useDataSource.uploadStructure", () => {
  beforeEach(() => {
    localMock.loadFile.mockClear();
  });

  it("does not load a file again that the Load Structure node has parsed", () => {
    const { result } = renderHook(() => useDataSource("local"));
    const file = new File(["x"], "mol.pdb");
    const preParsed = { snapshot: { nAtoms: 1 } } as unknown as StructureParseResult;

    result.current.uploadStructure(file, preParsed);

    expect(localMock.loadFile).not.toHaveBeenCalled();
  });

  it("loads a file that comes unparsed", () => {
    const { result } = renderHook(() => useDataSource("local"));
    const file = new File(["x"], "mol.pdb");

    result.current.uploadStructure(file);

    expect(localMock.loadFile).toHaveBeenCalledTimes(1);
    expect(localMock.loadFile).toHaveBeenCalledWith(file);
  });
});

describe("useDataSource.seekFrame", () => {
  it("moves the local source, and leaves a streamed frame to the playback store", () => {
    localMock.seekFrame.mockClear();
    renderHook(() => useDataSource("local")).result.current.seekFrame(3);
    expect(localMock.seekFrame).toHaveBeenCalledExactlyOnceWith(3);
    localMock.seekFrame.mockClear();
    renderHook(() => useDataSource("streaming")).result.current.seekFrame(3);
    expect(localMock.seekFrame).not.toHaveBeenCalled();
  });
});
