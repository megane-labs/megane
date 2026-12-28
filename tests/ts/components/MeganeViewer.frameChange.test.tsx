import { describe, it, expect, vi, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";

vi.mock("@/components/Viewport", () => ({ Viewport: vi.fn(() => null) }));
vi.mock("@/components/Tooltip", () => ({ Tooltip: vi.fn(() => null) }));
vi.mock("@/components/MeasurementPanel", () => ({ MeasurementPanel: vi.fn(() => null) }));
vi.mock("@/components/Timeline", () => ({ Timeline: vi.fn(() => null) }));
vi.mock("@/components/PipelineEditor", () => ({ PipelineEditor: vi.fn(() => null) }));
vi.mock("@/parsers/inferBondsJS", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/parsers/inferBondsJS")>()),
  inferDistanceBonds: vi.fn(() => ({ pairs: new Uint32Array(0), shifts: null })),
}));

import { MeganeViewer } from "@/components/MeganeViewer";
import { PipelineEditor } from "@/components/PipelineEditor";
import { usePlaybackStore } from "@/stores/usePlaybackStore";

describe("MeganeViewer.onFrameChange", () => {
  afterEach(() => {
    cleanup();
    act(() => {
      usePlaybackStore.setState({ currentFrame: 0 });
    });
  });

  it("does not fire on initial mount", () => {
    const onFrameChange = vi.fn();
    render(<MeganeViewer onUploadStructure={() => {}} onFrameChange={onFrameChange} />);
    expect(onFrameChange).not.toHaveBeenCalled();
  });

  it("fires when the playback store's currentFrame changes", () => {
    const onFrameChange = vi.fn();
    render(<MeganeViewer onUploadStructure={() => {}} onFrameChange={onFrameChange} />);

    act(() => {
      usePlaybackStore.setState({ currentFrame: 5 });
    });
    expect(onFrameChange).toHaveBeenCalledTimes(1);
    expect(onFrameChange).toHaveBeenLastCalledWith(5);

    act(() => {
      usePlaybackStore.setState({ currentFrame: 12 });
    });
    expect(onFrameChange).toHaveBeenCalledTimes(2);
    expect(onFrameChange).toHaveBeenLastCalledWith(12);
  });

  it("does not fire when currentFrame is set to the same value", () => {
    const onFrameChange = vi.fn();
    render(<MeganeViewer onUploadStructure={() => {}} onFrameChange={onFrameChange} />);

    act(() => {
      usePlaybackStore.setState({ currentFrame: 3 });
    });
    expect(onFrameChange).toHaveBeenCalledTimes(1);

    act(() => {
      usePlaybackStore.setState({ currentFrame: 3 });
    });
    expect(onFrameChange).toHaveBeenCalledTimes(1);
  });
});

describe("MeganeViewer during playback", () => {
  afterEach(() => {
    cleanup();
    act(() => {
      usePlaybackStore.setState({ currentFrame: 0 });
    });
  });

  it("gives the memoized pipeline editor the same props on every frame", () => {
    render(<MeganeViewer onUploadStructure={() => {}} />);
    const propsOfLastRender = () => vi.mocked(PipelineEditor).mock.lastCall![0];
    const before = propsOfLastRender();
    act(() => {
      usePlaybackStore.setState({ currentFrame: 5 });
    });
    const after = propsOfLastRender();
    expect(after).not.toBe(before); // the viewer did render
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const [name, value] of Object.entries(after)) {
      expect(value, name).toBe(before[name as keyof typeof before]);
    }
  });
});
