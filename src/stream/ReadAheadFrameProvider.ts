/**
 * Base of the frame providers whose frames arrive some time after they are
 * asked for: decoded in a worker (`LazyFrameProvider`), or sent by a server
 * (`StreamFrameProvider`) or by a Jupyter kernel (`KernelFrameProvider`).
 *
 * It keeps the frames that arrived, bounded in number and bytes, and knows
 * which ones are on their way, so each is asked for once and a player can wait
 * for it (`pending`). While the frames asked for follow playback it reads ahead:
 * it also asks for the ones the player visits next, so they are there in time.
 *
 * Someone who drags the timeline wants the frame under the pointer, not the
 * ones it passed. A jump therefore asks for its own frame only, takes the place
 * of whatever is still waiting to be asked for (at most `maxRequests` frames are
 * on their way at a time), and waits for the frame of the jump before it.
 *
 * A subclass says how frames are fetched: `fetchFrames` gets all the frames to
 * ask for in one call, and each of them ends in `deliver` or `fail`. It may call
 * `getFrame(0)` at the end of its constructor, so that Play starts at once.
 */

import type { Frame, TrajectoryMeta } from "../types";
import { rememberedBytes, type BondSearch } from "../pipeline/distanceBonds";
import { frameBytes, type FrameProvider } from "../pipeline/types";
import { nextPlaybackFrame, type PlaybackBounds } from "../logic/playbackLoop";
import { frameCacheCapacity } from "./frameCacheCapacity";

const DEFAULT_PREFETCH_AHEAD = 16;

export interface ReadAheadOptions {
  /** Most frames the cache keeps. */
  maxCacheSize: number;
  /**
   * Most bytes of frames the cache keeps (default 32 MiB), with the vectors and
   * the bonds that came with them; see `frameCacheCapacity`. The cache always
   * keeps at least two frames.
   */
  maxCacheBytes?: number;
  /** Frames read ahead of the requested one; never more than the cache holds. */
  prefetchAhead?: number;
  /**
   * Fewest frames to ask for at once as long as all of them are read ahead
   * (default 1): for a source that every request costs something.
   */
  minReadAhead?: number;
  /** Most frames on their way at a time (default: the requested one and all those read ahead). */
  maxRequests?: number;
  /**
   * How long the source may leave requests without any answer before playback
   * stops waiting for it. Not needed when every request is sure to end.
   */
  answerTimeoutMs?: number;
  /** The search to start with, for the frames fetched before `setBondSearch` is called. */
  bondSearch?: BondSearch | null;
}

export abstract class ReadAheadFrameProvider implements FrameProvider {
  readonly kind = "stream" as const;
  readonly meta: TrajectoryMeta;

  /** The frames that arrived, the oldest first. */
  private readonly cache = new Map<number, Frame>();
  /** The frames to ask for, the most urgent first. */
  private queue: number[] = [];
  /** The frames asked for that have not come yet, in the order they were asked for. */
  protected readonly inflight = new Set<number>();
  /** Frames that did not come when last asked for, so playback does not wait for them. */
  private readonly failed = new Set<number>();
  private readonly frameListeners = new Set<(frame: Frame) => void>();
  /** The search for the bonds a frame is drawn with, if they depend on the frame. */
  protected bondSearch: BondSearch | null;
  private readonly maxCacheSize: number;
  private readonly maxCacheBytes: number | undefined;
  /** How many frames the cache has room for, going by the last one that arrived. */
  private capacity: number;
  private readonly maxPrefetchAhead: number;
  private readonly minReadAhead: number;
  private readonly maxRequests: number | undefined;
  private readonly answerTimeoutMs: number;
  private bounds: PlaybackBounds;
  /** The frame `getFrame` was last asked for, and whether playback led to it. */
  protected lastIndex: number | null = null;
  private continuesPlayback = true;
  /** The frame of the last jump that was asked for. */
  private lastJump = -1;
  /** Since when requests have been waiting without a frame arriving. */
  private silentSince = 0;
  /** Whether the source has answered within `answerTimeoutMs`. */
  private answering = true;
  /** How long to wait for an answer before asking again. */
  private patience: number;

  constructor(meta: TrajectoryMeta, opts: ReadAheadOptions) {
    this.meta = meta;
    this.maxCacheSize = opts.maxCacheSize;
    this.maxCacheBytes = opts.maxCacheBytes;
    this.capacity = this.capacityFor(meta.nAtoms * 3 * Float32Array.BYTES_PER_ELEMENT);
    this.maxPrefetchAhead = opts.prefetchAhead ?? DEFAULT_PREFETCH_AHEAD;
    this.minReadAhead = opts.minReadAhead ?? 1;
    this.maxRequests = opts.maxRequests;
    this.answerTimeoutMs = opts.answerTimeoutMs ?? Infinity;
    this.patience = this.answerTimeoutMs;
    this.bondSearch = opts.bondSearch ?? null;
    this.bounds = { totalFrames: meta.nFrames, loopStart: 0, loopEnd: meta.nFrames - 1 };
  }

  /**
   * Start fetching `indices`, the most urgent first. Hand each frame that
   * comes to `deliver`, and name each one that will not come to `fail`.
   */
  protected abstract fetchFrames(indices: number[]): void;

  /**
   * Get a frame by index: the one held, or null while it is fetched (it then
   * arrives via `onFrameReady`).
   */
  getFrame(index: number): Frame | null {
    if (index !== this.lastIndex) {
      this.continuesPlayback = this.lastIndex === null || index === this.next(this.lastIndex);
      this.lastIndex = index;
    }
    if (this.inflight.size > 0 && Date.now() - this.silentSince > this.patience) {
      // Ask again, in case the requests got lost. A source that is only busy
      // will answer every one of them, so ask for little, and ever more rarely.
      this.answering = false;
      this.patience *= 2;
      this.inflight.clear();
    }
    // A frame that failed is asked for again only when it is wanted itself.
    const ahead = this.continuesPlayback
      ? this.framesAfter(index).filter((i) => !this.failed.has(i))
      : [];
    this.queue = [index, ...ahead].filter(
      (i) => i >= 0 && i < this.meta.nFrames && !this.inflight.has(i) && this.held(i) === null,
    );
    this.fetchQueued();
    return this.held(index);
  }

  pending(index: number): boolean {
    return (
      this.answering &&
      !this.failed.has(index) &&
      (this.inflight.has(index) || this.queue.includes(index))
    );
  }

  setLoopRange(start: number, end: number): void {
    this.bounds = { ...this.bounds, loopStart: start, loopEnd: end };
  }

  setBondSearch(search: BondSearch | null): void {
    this.bondSearch = search;
  }

  /** Call `listener` with every frame that arrives from now on. */
  onFrameReady(listener: (frame: Frame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Bytes of the frames in the cache. */
  heldBytes(): number {
    let bytes = 0;
    for (const frame of this.cache.values()) bytes += bytesOf(frame);
    return bytes;
  }

  /** Drop every frame and request. */
  clear(): void {
    this.cache.clear();
    this.failed.clear();
    this.dropRequests();
  }

  /** Frame `index` if it is here. */
  protected held(index: number): Frame | null {
    return this.cache.get(index) ?? null;
  }

  /** Take frame `index` to be on its way: it need not be asked for. */
  protected expect(index: number): void {
    if (this.inflight.size === 0) this.silentSince = Date.now();
    this.inflight.add(index);
  }

  /** Keep a frame that arrived, asked for or not, and tell the listeners. */
  protected deliver(frame: Frame): void {
    const id = frame.frameId;
    this.silentSince = Date.now();
    this.answering = true;
    this.patience = this.answerTimeoutMs;
    this.inflight.delete(id);
    this.failed.delete(id);
    this.cache.delete(id);
    this.capacity = this.capacityFor(bytesOf(frame));
    for (const oldest of this.cache.keys()) {
      if (this.cache.size < this.capacity) break;
      this.cache.delete(oldest);
    }
    this.cache.set(id, frame);
    this.fetchQueued();
    for (const listener of this.frameListeners) listener(frame);
  }

  /**
   * Stop waiting for frame `index`: it will not come. The next `getFrame` for
   * it asks again, but playback does not wait for it until it has arrived once.
   */
  protected fail(index: number): void {
    this.inflight.delete(index);
    this.failed.add(index);
    this.fetchQueued();
  }

  /** Forget the requests made so far: none of them is answered any more. */
  protected dropRequests(): void {
    this.inflight.clear();
    this.queue = [];
  }

  /** How many frames of `bytes` bytes the cache has room for. */
  private capacityFor(bytes: number): number {
    return frameCacheCapacity(bytes, this.maxCacheSize, this.maxCacheBytes);
  }

  /**
   * How many frames are read ahead. A window wider than the cache would evict
   * the frames it fetches before the playhead reaches them, and fetch them again.
   */
  private get prefetchAhead(): number {
    return Math.min(this.maxPrefetchAhead, this.capacity - 1);
  }

  /** The frames the player visits after `index`, as many as are read ahead. */
  private framesAfter(index: number): number[] {
    const frames: number[] = [];
    for (let i = this.next(index); frames.length < this.prefetchAhead; i = this.next(i)) {
      // A loop shorter than the window comes back to a frame it has passed.
      if (i === null || i === index || frames.includes(i)) break;
      frames.push(i);
    }
    return frames;
  }

  private next(index: number): number | null {
    return nextPlaybackFrame(index, this.bounds);
  }

  /** Ask for the most urgent frames in the queue, as many as may be on their way. */
  private fetchQueued(): void {
    if (!this.continuesPlayback && this.inflight.has(this.lastJump)) return;
    const most = this.answering ? (this.maxRequests ?? this.prefetchAhead + 1) : 1;
    const count = Math.min(most - this.inflight.size, this.queue.length);
    // Frames read ahead wait until a few of them make up a request.
    if (count < (this.queue[0] === this.lastIndex ? 1 : this.minReadAhead)) return;
    const batch = this.queue.splice(0, count);
    if (!this.continuesPlayback) this.lastJump = batch[0];
    for (const index of batch) this.expect(index);
    this.fetchFrames(batch);
  }
}

/** Bytes a frame takes in the cache, with the bonds that came with it. */
function bytesOf(frame: Frame): number {
  return frameBytes(frame) + rememberedBytes(frame.positions);
}
