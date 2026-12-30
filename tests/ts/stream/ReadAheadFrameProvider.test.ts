import { afterEach, describe, expect, it, vi } from "vitest";
import { bondSearch, rememberBonds } from "@/pipeline/distanceBonds";
import { ReadAheadFrameProvider, type ReadAheadOptions } from "@/stream/ReadAheadFrameProvider";
import type { Frame, TrajectoryMeta } from "@/types";

const META: TrajectoryMeta = { nFrames: 50, timestepPs: 1, nAtoms: 2 };

function frame(id: number): Frame {
  return { frameId: id, nAtoms: META.nAtoms, positions: new Float32Array(META.nAtoms * 3) };
}

/**
 * A source that records what it is asked for, and answers when the test says so.
 * It takes any number of requests at a time unless the test sets `maxRequests`.
 */
class TestProvider extends ReadAheadFrameProvider {
  readonly calls: number[][] = [];

  constructor(opts: Partial<ReadAheadOptions> = {}) {
    super(META, { maxCacheSize: 32, prefetchAhead: 3, maxRequests: 99, ...opts });
    this.getFrame(0);
  }

  protected fetchFrames(indices: number[]): void {
    this.calls.push(indices);
  }

  arrive(...ids: number[]): void {
    for (const id of ids) this.deliver(frame(id));
  }

  arriveAs(frame: Frame): void {
    this.deliver(frame);
  }

  giveUp(id: number): void {
    this.fail(id);
  }

  disconnect(): void {
    this.dropRequests();
  }

  /** The frames asked for since the last call. */
  asked(): number[] {
    return this.calls.splice(0).flat();
  }

  holds(...ids: number[]): boolean[] {
    return ids.map((id) => this.held(id) !== null);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ReadAheadFrameProvider: what is asked for", () => {
  it("asks for the first frames at construction, all in one call", () => {
    const p = new TestProvider();
    expect(p.kind).toBe("stream");
    expect(p.meta).toBe(META);
    expect(p.calls).toEqual([[0, 1, 2, 3]]);
  });

  it("reads ahead as playback goes on, and asks for each frame once", () => {
    const p = new TestProvider();
    p.asked();
    p.getFrame(1);
    p.getFrame(1);
    expect(p.asked()).toEqual([4]);
    p.arrive(0, 1, 2, 3, 4);
    p.getFrame(2);
    expect(p.asked()).toEqual([5]);
    expect(p.getFrame(2)?.frameId).toBe(2);
    expect(p.asked()).toEqual([]);
  });

  it("asks only for the frame itself after a jump, until playback goes on from there", () => {
    const p = new TestProvider();
    p.asked();
    expect(p.getFrame(20)).toBeNull();
    p.getFrame(20);
    expect(p.asked()).toEqual([20]);
    p.getFrame(21);
    expect(p.asked()).toEqual([21, 22, 23, 24]);
  });

  it("asks for one jump at a time, the last one made, when the timeline is dragged", () => {
    const p = new TestProvider();
    p.asked();
    p.getFrame(20);
    p.getFrame(30);
    p.getFrame(40);
    expect(p.asked()).toEqual([20]);
    p.arrive(1); // asked for before the jump
    expect(p.asked()).toEqual([]);
    p.arrive(20);
    expect(p.asked()).toEqual([40]);
    p.getFrame(10);
    p.giveUp(40);
    expect(p.asked()).toEqual([10]);
  });

  it("asks for frames to read ahead a few at a time, and at once for the one that is wanted", () => {
    const p = new TestProvider({ prefetchAhead: 6, maxRequests: 4, minReadAhead: 2 });
    expect(p.calls.splice(0)).toEqual([[0, 1, 2, 3]]);
    p.arrive(0);
    expect(p.calls).toEqual([]);
    p.arrive(1);
    expect(p.calls.splice(0)).toEqual([[4, 5]]);
    p.arrive(2, 3, 4, 5);
    // One frame is left of the window, and each step adds another.
    expect(p.calls).toEqual([]);
    p.getFrame(1);
    expect(p.calls.splice(0)).toEqual([[6, 7]]);
    p.arrive(6);
    p.getFrame(30);
    expect(p.calls.splice(0)).toEqual([[30]]);
  });

  it("asks for nothing outside the trajectory", () => {
    const p = new TestProvider();
    p.asked();
    expect(p.getFrame(-1)).toBeNull();
    expect(p.getFrame(META.nFrames)).toBeNull();
    expect(p.asked()).toEqual([]);
  });

  it("reads ahead across the end of the trajectory", () => {
    const p = new TestProvider({ prefetchAhead: 4 });
    p.arrive(0);
    p.getFrame(47);
    p.asked();
    p.getFrame(48);
    // 0 is here and 1, 2 are on their way already.
    expect(p.asked()).toEqual([48, 49]);
    p.setLoopRange(10, 49);
    p.getFrame(49);
    expect(p.asked()).toEqual([10, 11, 12, 13]);
  });

  it("follows the loop range, however it is typed, and stops where a short loop closes", () => {
    const p = new TestProvider({ prefetchAhead: 10 });
    p.getFrame(21);
    p.asked();
    p.setLoopRange(22, 18);
    p.getFrame(22);
    expect(p.asked()).toEqual([22, 18, 19, 20]);
  });

  it("reads ahead into a loop range that the playhead has yet to enter", () => {
    const p = new TestProvider({ prefetchAhead: 10 });
    p.getFrame(39);
    p.getFrame(40);
    p.asked();
    p.setLoopRange(30, 32);
    p.getFrame(40);
    expect(p.asked()).toEqual([30, 31, 32]);
  });

  it("never reads further ahead than the cache holds", () => {
    const p = new TestProvider({ prefetchAhead: 10, maxCacheSize: 3 });
    expect(p.asked()).toEqual([0, 1, 2]);
  });
});

describe("ReadAheadFrameProvider: requests on their way", () => {
  it("lets the requested frame and all those read ahead be on their way by default", () => {
    const p = new TestProvider({ maxRequests: undefined });
    expect(p.asked()).toEqual([0, 1, 2, 3]);
    p.getFrame(20);
    expect(p.asked()).toEqual([]);
    p.arrive(0);
    expect(p.asked()).toEqual([20]);
  });

  it("keeps at most maxRequests of them, and asks for the rest as frames come in", () => {
    const p = new TestProvider({ maxRequests: 2 });
    expect(p.asked()).toEqual([0, 1]);
    p.arrive(0);
    expect(p.asked()).toEqual([2]);
    p.arrive(1, 2);
    expect(p.asked()).toEqual([3]);
  });

  it("lets a jump take the place of what has not been asked for yet", () => {
    const p = new TestProvider({ maxRequests: 2 });
    p.asked();
    p.getFrame(20);
    p.getFrame(30);
    expect(p.asked()).toEqual([]);
    expect([20, 30, 2].map((i) => p.pending(i))).toEqual([false, true, false]);
    p.arrive(0);
    expect(p.asked()).toEqual([30]);
    p.arrive(1, 30);
    expect(p.asked()).toEqual([]);
    expect(p.getFrame(30)?.frameId).toBe(30);
  });

  it("is waiting for a frame from the moment it is asked for until it arrives", () => {
    const p = new TestProvider();
    expect(p.pending(3)).toBe(true);
    expect(p.pending(4)).toBe(false);
    p.arrive(3);
    expect(p.pending(3)).toBe(false);
  });

  it("does not wait for a frame that failed, and asks again only when it is wanted itself", () => {
    const p = new TestProvider();
    p.giveUp(2);
    expect(p.pending(2)).toBe(false);
    p.asked();
    p.getFrame(1);
    expect(p.asked()).toEqual([4]); // read ahead past 2
    p.getFrame(2);
    expect(p.asked()).toEqual([2, 5]);
    expect(p.pending(2)).toBe(false);
    p.arrive(2);
    p.clear();
    p.getFrame(2);
    expect(p.pending(2)).toBe(true);
  });

  it("asks for the next frame when one fails", () => {
    const p = new TestProvider({ maxRequests: 1 });
    expect(p.asked()).toEqual([0]);
    p.giveUp(0);
    expect(p.asked()).toEqual([1]);
  });

  it("waits for a source that is slow but keeps answering", () => {
    vi.useFakeTimers();
    const p = new TestProvider({ answerTimeoutMs: 1000 });
    p.asked();
    vi.advanceTimersByTime(900);
    p.arrive(1);
    vi.advanceTimersByTime(900);
    p.getFrame(0);
    expect(p.pending(0)).toBe(true);
    expect(p.asked()).toEqual([]);
  });

  it("stops waiting for a source that has gone silent, until it answers again", () => {
    vi.useFakeTimers();
    const p = new TestProvider({ answerTimeoutMs: 1000 });
    p.asked();
    vi.advanceTimersByTime(1001);
    p.getFrame(0);
    // The requests may be lost: one is made again, but nothing waits for it.
    expect(p.asked()).toEqual([0]);
    expect(p.pending(0)).toBe(false);
    p.getFrame(1);
    expect(p.asked()).toEqual([]);
    p.arrive(0);
    expect(p.asked()).toEqual([1, 2, 3, 4]);
    expect(p.pending(1)).toBe(true);
  });

  it("asks a silent source ever more rarely, since it may only be busy", () => {
    vi.useFakeTimers();
    const p = new TestProvider({ answerTimeoutMs: 1000 });
    const askedAfter = (seconds: number): number[] => {
      p.asked();
      vi.advanceTimersByTime(1000 * seconds + 1);
      p.getFrame(0);
      return p.asked();
    };
    expect(askedAfter(1)).toEqual([0]);
    expect(askedAfter(1)).toEqual([]);
    expect(askedAfter(1)).toEqual([0]);
    expect(askedAfter(3)).toEqual([]);
    expect(askedAfter(1)).toEqual([0]);
    p.arrive(1);
    expect(askedAfter(1)).toEqual([0]);
  });

  it("counts the silence from the first request, not from the last frame", () => {
    vi.useFakeTimers();
    const p = new TestProvider({ answerTimeoutMs: 1000 });
    p.arrive(0, 1, 2, 3);
    vi.advanceTimersByTime(5000);
    p.getFrame(20);
    expect(p.pending(20)).toBe(true);
  });

  it("forgets requests that nobody answers any more", () => {
    const p = new TestProvider({ maxRequests: 2 });
    p.asked();
    p.disconnect();
    expect([0, 1, 2, 3].map((i) => p.pending(i))).toEqual([false, false, false, false]);
    p.getFrame(0);
    expect(p.asked()).toEqual([0, 1]);
  });
});

describe("ReadAheadFrameProvider: frames that arrived", () => {
  it("drops the oldest frame when the cache is full", () => {
    const p = new TestProvider({ maxCacheSize: 3 });
    p.arrive(0, 1, 2);
    p.arrive(0); // here again: now the newest
    p.arrive(3);
    expect(p.holds(0, 1, 2, 3)).toEqual([true, false, true, true]);
  });

  it("caps the cache by bytes as well as by frames", () => {
    // 2 atoms = 24 bytes a frame: a 50-byte budget holds 2 of the 32 frames.
    const p = new TestProvider({ maxCacheBytes: 50 });
    p.arrive(0, 1, 2);
    expect(p.holds(0, 1, 2)).toEqual([false, true, true]);
  });

  it("makes room for the bonds that come with the frames", () => {
    const search = bondSearch({ elements: new Uint8Array(2), nAtoms: 2, box: null });
    // Four frames of positions (24 bytes), or three with a bond each (32 bytes).
    const p = new TestProvider({ maxCacheBytes: 100, prefetchAhead: 10 });
    expect(p.asked()).toEqual([0, 1, 2, 3]);
    for (const id of [0, 1, 2, 3]) {
      const withBonds = frame(id);
      rememberBonds(withBonds.positions, search, { pairs: new Uint32Array(2), shifts: null });
      p.arriveAs(withBonds);
    }
    expect(p.holds(0, 1, 2, 3)).toEqual([false, true, true, true]);
    expect(p.heldBytes()).toBe(3 * 32);
    p.getFrame(1);
    // Reading further ahead would push out frames the player has yet to reach.
    expect(p.asked()).toEqual([]);
    p.getFrame(2);
    expect(p.asked()).toEqual([4]);
  });

  it("heldBytes sums the frames in the cache, and clear drops them and the requests", () => {
    const p = new TestProvider();
    expect(p.heldBytes()).toBe(0);
    p.arrive(0, 1);
    expect(p.heldBytes()).toBe(2 * 24);
    p.clear();
    expect(p.heldBytes()).toBe(0);
    expect(p.pending(2)).toBe(false);
  });

  it("tells every listener about each frame, until it unsubscribes", () => {
    const p = new TestProvider();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = p.onFrameReady(first);
    p.onFrameReady(second);
    p.arrive(5);
    unsubscribe();
    p.arrive(6);
    expect(first.mock.calls.map(([f]) => f.frameId)).toEqual([5]);
    expect(second.mock.calls.map(([f]) => f.frameId)).toEqual([5, 6]);
  });
});
