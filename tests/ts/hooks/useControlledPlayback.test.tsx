import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  REST_DELAY_MS,
  useControlledPlayback,
  type ControlledPlaybackOptions,
} from "@/hooks/useControlledPlayback";
import type { FrameProvider } from "@/pipeline/types";
import type { Frame } from "@/types";

/**
 * Drives the hook like WidgetViewer does: the host owns the playhead and
 * feeds every `onSeek` back as `currentFrame` on the next render.
 */
function setup(totalFrames: number, currentFrame = 0) {
  const seeks: number[] = [];
  let props: ControlledPlaybackOptions;
  const onSeek = vi.fn((frame: number) => {
    seeks.push(frame);
    props = { ...props, currentFrame: frame };
    hook.rerender(props);
  });
  props = { currentFrame, totalFrames, onSeek };
  const hook = renderHook((p: ControlledPlaybackOptions) => useControlledPlayback(p), {
    initialProps: props,
  });
  return {
    hook,
    seeks,
    onSeek,
    get current() {
      return hook.result.current;
    },
    setProps(next: Partial<ControlledPlaybackOptions>) {
      props = { ...props, ...next };
      hook.rerender(props);
    },
  };
}

describe("useControlledPlayback", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts paused at 30 fps with the loop range covering the trajectory", () => {
    const p = setup(5);
    expect(p.current.playing).toBe(false);
    expect(p.current.fps).toBe(30);
    expect(p.current.speedMultiplier).toBe(1);
    expect(p.current.loopStart).toBe(0);
    expect(p.current.loopEnd).toBe(4);
  });

  it("plays through the host, wrapping at the loop end", () => {
    const p = setup(3);
    act(() => p.current.onFpsChange(10));
    act(() => p.current.onPlayPause());
    expect(p.current.playing).toBe(true);
    act(() => vi.advanceTimersByTime(100 * 4));
    expect(p.seeks).toEqual([1, 2, 0, 1]);

    act(() => p.current.onPlayPause());
    expect(p.current.playing).toBe(false);
    act(() => vi.advanceTimersByTime(1000));
    expect(p.seeks).toHaveLength(4);
  });

  it("re-arms the interval on a speed change", () => {
    const p = setup(100);
    act(() => p.current.onFpsChange(10));
    act(() => p.current.onPlayPause());
    act(() => p.current.onSpeedChange(2));
    expect(p.current.speedMultiplier).toBe(2);
    act(() => vi.advanceTimersByTime(200));
    expect(p.seeks).toEqual([1, 2, 3, 4]);
  });

  it("will not play a single-frame trajectory", () => {
    const p = setup(1);
    act(() => p.current.onPlayPause());
    expect(p.current.playing).toBe(false);
    act(() => vi.advanceTimersByTime(1000));
    expect(p.onSeek).not.toHaveBeenCalled();
  });

  it("stops when the host swaps in a single-frame structure mid-playback", () => {
    const p = setup(10);
    act(() => p.current.onPlayPause());
    act(() => p.setProps({ totalFrames: 1, currentFrame: 0 }));
    expect(p.current.playing).toBe(false);
    p.onSeek.mockClear();
    act(() => vi.advanceTimersByTime(1000));
    expect(p.onSeek).not.toHaveBeenCalled();
  });

  it("clears the interval on unmount", () => {
    const p = setup(10);
    act(() => p.current.onPlayPause());
    p.hook.unmount();
    p.onSeek.mockClear();
    vi.advanceTimersByTime(1000);
    expect(p.onSeek).not.toHaveBeenCalled();
  });

  it("pauses when the user scrubs", () => {
    const p = setup(10);
    act(() => p.current.onPlayPause());
    act(() => p.current.onSeek(7));
    expect(p.current.playing).toBe(false);
    expect(p.seeks).toEqual([7]);
  });

  it("steps within the clamped loop range", () => {
    const p = setup(10, 5);
    act(() => p.current.onLoopRangeChange(4, 99));
    expect(p.current.loopStart).toBe(4);
    expect(p.current.loopEnd).toBe(9);
    act(() => p.current.onLoopRangeChange(4, 6));
    act(() => p.current.onStepForward());
    act(() => p.current.onStepForward());
    expect(p.seeks).toEqual([6, 6]);
    act(() => p.current.onStepBackward());
    act(() => p.current.onStepBackward());
    act(() => p.current.onStepBackward());
    expect(p.seeks).toEqual([6, 6, 5, 4, 4]);
  });

  it("keeps playing (and sending frames to the host) when the loop start is past the end", () => {
    const p = setup(100, 78);
    // Mid-edit in the Timeline: start typed as 80 while the end is still 20.
    act(() => p.current.onLoopRangeChange(80, 20));
    // The inputs keep showing what was typed.
    expect([p.current.loopStart, p.current.loopEnd]).toEqual([80, 20]);
    act(() => p.current.onPlayPause());
    for (let i = 0; i < 4; i++) act(() => vi.advanceTimersByTime(1000 / 30 + 1));
    expect(p.seeks).toEqual([79, 80, 20, 21]);
  });

  it("resets the loop range when a new trajectory arrives", () => {
    const p = setup(10);
    act(() => p.current.onLoopRangeChange(2, 3));
    act(() => p.setProps({ totalFrames: 20 }));
    expect(p.current.loopStart).toBe(0);
    expect(p.current.loopEnd).toBe(19);
    act(() => p.setProps({ totalFrames: 0 }));
    expect(p.current.loopEnd).toBe(0);
  });

  /** A provider whose frames come when `arrive` says so. */
  function slowFrames() {
    const here = new Set<number>();
    const wanted = new Set<number>();
    const frames = {
      getFrame: vi.fn((index: number) => {
        wanted.add(index);
        return here.has(index) ? ({ frameId: index } as Frame) : null;
      }),
      pending: vi.fn((index: number) => wanted.has(index) && !here.has(index)),
      setLoopRange: vi.fn(),
    };
    return {
      ...frames,
      provider: frames as unknown as FrameProvider,
      arrive: (index: number) => here.add(index),
    };
  }

  it("waits for a frame that is on its way, asking for the first one at once", () => {
    const frames = slowFrames();
    const p = setup(10);
    act(() => p.setProps({ frames: frames.provider }));
    act(() => p.current.onFpsChange(10));
    act(() => p.current.onPlayPause());
    expect(frames.getFrame.mock.calls).toEqual([[1]]);
    act(() => vi.advanceTimersByTime(500));
    expect(p.seeks).toEqual([]);
    frames.arrive(1);
    act(() => vi.advanceTimersByTime(500));
    expect(p.seeks).toEqual([1]);
    frames.arrive(2);
    frames.arrive(3);
    act(() => vi.advanceTimersByTime(500));
    expect(p.seeks).toEqual([1, 2, 3]);
  });

  it("goes past a frame that will not come", () => {
    const frames = slowFrames();
    frames.pending.mockReturnValue(false);
    const p = setup(10);
    act(() => p.setProps({ frames: frames.provider }));
    act(() => p.current.onFpsChange(10));
    act(() => p.current.onPlayPause());
    act(() => vi.advanceTimersByTime(200));
    expect(p.seeks).toEqual([1, 2]);
  });

  it("tells the frame provider the loop range", () => {
    const frames = slowFrames();
    const p = setup(10);
    act(() => p.setProps({ frames: frames.provider }));
    expect(frames.setLoopRange).toHaveBeenLastCalledWith(0, 9);
    act(() => p.current.onLoopRangeChange(2, 5));
    expect(frames.setLoopRange).toHaveBeenLastCalledWith(2, 5);
    const other = slowFrames();
    act(() => p.setProps({ frames: other.provider }));
    expect(other.setLoopRange).toHaveBeenLastCalledWith(2, 5);
  });

  it("tells the host when the playhead has come to rest", () => {
    const onRest = vi.fn();
    const p = setup(100);
    act(() => p.setProps({ onRest }));
    act(() => p.current.onPlayPause());
    act(() => vi.advanceTimersByTime(10 * REST_DELAY_MS));
    expect(onRest).not.toHaveBeenCalled();
    act(() => p.current.onPlayPause());
    act(() => vi.advanceTimersByTime(REST_DELAY_MS - 1));
    expect(onRest).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onRest).toHaveBeenCalledTimes(1);

    // Dragging the timeline: not at rest until the pointer stops.
    for (const frame of [40, 41, 42]) {
      act(() => p.current.onSeek(frame));
      act(() => vi.advanceTimersByTime(REST_DELAY_MS - 1));
    }
    expect(onRest).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(onRest).toHaveBeenCalledTimes(2);
  });
});
