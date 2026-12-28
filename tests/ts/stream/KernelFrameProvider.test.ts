import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bondSearch, type BondSearch } from "@/pipeline/distanceBonds";
import { findFrameBonds } from "@/stream/frameBonds";
import { KernelFrameProvider } from "@/stream/KernelFrameProvider";
import type { TrajectoryMeta } from "@/types";
import { frameMessage } from "../protocol/trajectoryMessage";

vi.mock("@/stream/frameBonds", () => ({
  findFrameBonds: vi.fn((_positions: Float32Array, _search: BondSearch | null, done: () => void) =>
    done(),
  ),
}));

const EPOCH = 3;
const META: TrajectoryMeta = { nFrames: 100, timestepPs: 0, nAtoms: 2 };

const message = (id: number) => new DataView(frameMessage(id, [id, 0, 0, 0, 0, id]).buffer);

describe("KernelFrameProvider", () => {
  const send = vi.fn();
  /** The frames asked for since the last call, one list per request. */
  const requested = () => send.mock.calls.splice(0).map(([request]) => request.indices);
  const open = (meta = META) => {
    const provider = new KernelFrameProvider(send, EPOCH, meta);
    provider.playheadAt(0);
    return provider;
  };
  const answer = (provider: KernelFrameProvider, ids: number[], failed: number[] = []) =>
    provider.receive({ type: "megane:frames", epoch: EPOCH, failed }, ids.map(message));

  beforeEach(() => {
    send.mockReset();
    vi.mocked(findFrameBonds).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks the kernel for nothing until a frame is wanted", () => {
    const provider = open();
    expect(provider.meta).toBe(META);
    expect(provider.held(0)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for the next frames of playback in one message, and for each frame once", () => {
    const provider = open();
    expect(provider.getFrame(1)).toBeNull();
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "megane:frames",
      epoch: EPOCH,
      indices: [1, 2, 3, 4, 5, 6, 7, 8],
    });
    requested();
    expect(provider.pending(1)).toBe(true);
    answer(provider, [1, 2]);
    expect(Array.from(provider.getFrame(1)!.positions)).toEqual([1, 0, 0, 0, 0, 1]);
    expect(provider.held(2)?.frameId).toBe(2);
    expect(requested()).toEqual([]);
    answer(provider, [3, 4]);
    expect(requested()).toEqual([[9, 10, 11, 12]]);
  });

  it("asks only for the frame itself after a jump", () => {
    const provider = open();
    provider.getFrame(50);
    expect(requested()).toEqual([[50]]);
  });

  it("goes on reading ahead from a frame that something else moved the playhead to", () => {
    const provider = open();
    provider.playheadAt(50);
    provider.getFrame(51);
    expect(requested()).toEqual([[51, 52, 53, 54, 55, 56, 57, 58]]);
  });

  it.each([
    ["100,000", 100_000, 3],
    ["1,000,000", 1_000_000, 2],
  ])("asks for fewer frames at a time when they have %s atoms", (_, nAtoms, frames) => {
    open({ ...META, nAtoms }).getFrame(1);
    expect(requested()[0]).toHaveLength(frames);
  });

  it("takes in frames that another view has asked for", () => {
    const provider = open();
    const ready = vi.fn();
    provider.onFrameReady(ready);
    answer(provider, [7]);
    expect(ready.mock.calls.map(([frame]) => frame.frameId)).toEqual([7]);
    provider.getFrame(1);
    expect(requested()).toEqual([[1, 2, 3, 4, 5, 6, 8, 9]]);
  });

  it("does not ask for a frame of another view's whose bonds are still searched for", () => {
    const provider = open();
    vi.mocked(findFrameBonds).mockImplementationOnce(() => {});
    answer(provider, [7]);
    provider.getFrame(1);
    expect(requested()).toEqual([[1, 2, 3, 4, 5, 6, 8]]);
    expect(provider.pending(7)).toBe(true);
  });

  it("has a frame's bonds found before it hands the frame out", () => {
    const provider = open();
    const elements = new Uint8Array([6, 8]);
    const search = bondSearch({ elements, nAtoms: 2, box: null }, { bondScale: 1.1 });
    provider.setBondSearch(search);
    provider.getFrame(1);
    let found = () => {};
    vi.mocked(findFrameBonds).mockImplementationOnce((_positions, _search, done) => {
      found = done;
    });
    answer(provider, [1]);
    expect(provider.held(1)).toBeNull();
    expect(provider.pending(1)).toBe(true);
    found();
    const frame = provider.held(1)!;
    expect(findFrameBonds).toHaveBeenCalledWith(frame.positions, search, expect.any(Function));
    provider.setBondSearch(null);
    answer(provider, [2]);
    expect(findFrameBonds).toHaveBeenLastCalledWith(
      provider.held(2)!.positions,
      null,
      expect.any(Function),
    );
  });

  it("leaves other messages alone, and frames of another trajectory", () => {
    const provider = open();
    provider.receive({ type: "megane:frames", epoch: EPOCH - 1, failed: [] }, [message(1)]);
    provider.receive({ type: "saved", epoch: EPOCH }, [message(1)]);
    provider.receive("hello", []);
    provider.receive(null, []);
    expect(provider.held(1)).toBeNull();
  });

  it("does not wait for a frame that the kernel cannot read", () => {
    const provider = open();
    provider.getFrame(1);
    answer(provider, [1, 3], [2]);
    expect(provider.getFrame(2)).toBeNull();
    expect(provider.pending(2)).toBe(false);
    expect(provider.held(3)?.frameId).toBe(3);
  });

  it("does not wait for a host that cannot send messages", () => {
    send.mockImplementation(() => {
      throw new Error("no comm");
    });
    const provider = open();
    expect(provider.getFrame(1)).toBeNull();
    expect(provider.pending(1)).toBe(false);
  });

  it("waits no longer than 3 s for a kernel that does not answer", () => {
    vi.useFakeTimers();
    const provider = open();
    provider.getFrame(1);
    vi.advanceTimersByTime(2900);
    provider.getFrame(1);
    expect(provider.pending(1)).toBe(true);
    vi.advanceTimersByTime(200);
    provider.getFrame(1);
    expect(provider.pending(1)).toBe(false);
  });

  it("keeps the buffer of a frame, but not a larger one that it came in", () => {
    const provider = open();
    const alone = message(1);
    // Behind another message, at an offset that is not a multiple of 4.
    const shared = new Uint8Array(3 + alone.byteLength);
    shared.set(new Uint8Array(message(2).buffer), 3);
    // Not every host makes DataViews of them.
    const bare = message(3).buffer;
    provider.receive({ type: "megane:frames", epoch: EPOCH, failed: [] }, [
      alone,
      new DataView(shared.buffer, 3),
      bare,
    ]);
    expect(provider.held(1)!.positions.buffer).toBe(alone.buffer);
    expect(provider.held(2)!.positions.buffer.byteLength).toBe(alone.byteLength);
    expect(Array.from(provider.held(2)!.positions)).toEqual([2, 0, 0, 0, 0, 2]);
    expect(provider.held(3)!.positions.buffer).toBe(bare);
  });
});
