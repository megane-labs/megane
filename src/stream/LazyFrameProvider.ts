/**
 * Worker-backed frame provider for lazy/streaming trajectory playback.
 *
 * Instead of decoding every frame up-front, the owning code builds a frame
 * index in the parse worker (which keeps the file bytes resident) and hands the
 * resulting handle to this provider, which has the worker decode the frames the
 * player asks for and the ones it reaches next (see `ReadAheadFrameProvider`).
 *
 * Two shapes are supported:
 *  - Trajectory files (XTC / LAMMPS dump): provider frame `i` == decoder frame
 *    `i`; frame 0 is a real decoded frame.
 *  - Structure files with extra frames (multi-frame XYZ / multi-MODEL PDB):
 *    `basePositions` is the eager snapshot (provider frame 0), and provider
 *    frame `i > 0` decodes the underlying "extra" frame `i - 1`.
 */

import type { Frame, TrajectoryMeta } from "../types";
import { frameBytes } from "../pipeline/types";
import type { DecodedLazyFrame } from "../parsers/parseClient";
import { ReadAheadFrameProvider, type ReadAheadOptions } from "./ReadAheadFrameProvider";

/**
 * Minimal handle shape this provider needs — satisfied by both
 * `TrajectoryLazyHandle` (XTC / LAMMPS dump) and `StructureLazyHandle`
 * (multi-frame XYZ / PDB). Only the decoder id matters here; the index fields
 * (counts, times, box, vector names) are consumed upstream when the provider's
 * `meta` is built.
 */
export interface LazyFrameHandle {
  trajectoryId: number;
}

const DEFAULT_CACHE_SIZE = 256;

/**
 * The worker decodes one frame at a time and cannot be told to skip one, so
 * whatever is queued there delays a jump. One frame waiting behind the one
 * being decoded is enough to keep it busy.
 */
const DEFAULT_MAX_REQUESTS = 2;

export interface LazyFrameProviderOptions extends Partial<ReadAheadOptions> {
  /** Decode one underlying frame (defaults to the worker `decodeTrajectoryFrame`). */
  decode?: (trajectoryId: number, frame: number) => Promise<DecodedLazyFrame>;
  /** Dispose the worker decoder (defaults to `disposeTrajectoryLazy`). */
  dispose?: (trajectoryId: number) => void;
  /**
   * Eager frame-0 positions for the structure-file convention. When set,
   * provider frame 0 returns these synchronously and provider frame `i > 0`
   * decodes underlying frame `i - 1`. Omit for trajectory files (frame 0 is a
   * real decoded frame).
   */
  basePositions?: Float32Array | null;
  /**
   * Pre-decoded frame-0 positions for the trajectory-file convention (frame 0 is
   * a real decodable frame). Seeds the cache so the first paint after a
   * phase-1→phase-2 provider swap needs no worker round-trip and doesn't flicker.
   * Ignored when `basePositions` is set (that convention already has a
   * synchronous frame 0).
   */
  seedFrame0?: Float32Array | null;
  /**
   * Frame 0's own cell, for a trajectory whose frames each carry one (an NPT
   * run): rides on the seeded frame 0 like `box` on every decoded frame, so
   * returning to frame 0 shows its cell rather than the last one shown.
   */
  seedBox0?: Float32Array | null;
}

export class LazyFrameProvider extends ReadAheadFrameProvider {
  private readonly trajectoryId: number;
  /** A structure file's frame 0, which is not decoded. */
  private readonly baseFrame: Frame | null;
  private readonly decode: (trajectoryId: number, frame: number) => Promise<DecodedLazyFrame>;
  private readonly disposeFn: (trajectoryId: number) => void;
  private onVectors:
    | ((frameId: number, vectors: Float32Array, channelCount: number) => void)
    | null = null;
  private onProgress: ((decoded: number, total: number) => void) | null = null;
  private decodedCountHW = 0;
  private disposed = false;

  constructor(handle: LazyFrameHandle, meta: TrajectoryMeta, opts: LazyFrameProviderOptions = {}) {
    super(meta, {
      ...opts,
      maxCacheSize: opts.maxCacheSize ?? DEFAULT_CACHE_SIZE,
      maxRequests: opts.maxRequests ?? DEFAULT_MAX_REQUESTS,
    });
    this.trajectoryId = handle.trajectoryId;
    this.baseFrame = opts.basePositions
      ? { frameId: 0, nAtoms: meta.nAtoms, positions: opts.basePositions }
      : null;
    this.decode = opts.decode ?? (() => Promise.reject(new Error("no decode fn")));
    this.disposeFn = opts.dispose ?? (() => {});
    // Seed a pre-decoded frame 0 (trajectory convention) so the cache serves it
    // synchronously — the phase-1 partial-read result carries over the swap with
    // no re-decode and no flicker.
    if (opts.seedFrame0 && !this.baseFrame) {
      const seeded: Frame = { frameId: 0, nAtoms: meta.nAtoms, positions: opts.seedFrame0 };
      if (opts.seedBox0) seeded.box = opts.seedBox0;
      this.deliver(seeded);
      this.decodedCountHW = 1;
    }
    this.getFrame(0);
  }

  /** Register a callback for a frame's embedded vector channels (LAMMPS velocity/force). */
  setOnVectors(
    callback: (frameId: number, vectors: Float32Array, channelCount: number) => void,
  ): void {
    this.onVectors = callback;
  }

  /** Register a decode-progress callback: (distinct frames decoded, total). */
  setOnProgress(callback: (decoded: number, total: number) => void): void {
    this.onProgress = callback;
  }

  /** Number of distinct frames decoded so far (monotonic high-water mark). */
  decodedCount(): number {
    return this.decodedCountHW;
  }

  /** Bytes of the frames in the cache and of a structure's base frame. */
  override heldBytes(): number {
    return super.heldBytes() + (this.baseFrame ? frameBytes(this.baseFrame) : 0);
  }

  /** Free the worker decoder and drop the cache. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeFn(this.trajectoryId);
    this.clear();
  }

  protected override held(index: number): Frame | null {
    return index === 0 && this.baseFrame ? this.baseFrame : super.held(index);
  }

  protected fetchFrames(indices: number[]): void {
    for (const index of indices) {
      if (this.disposed) this.fail(index);
      else this.decodeFrame(index);
    }
  }

  private decodeFrame(index: number): void {
    // The decoder knows nothing of a synthetic frame 0.
    const fileFrame = this.baseFrame ? index - 1 : index;
    this.decode(this.trajectoryId, fileFrame)
      .then((decoded) => {
        if (this.disposed) return;
        const frame: Frame = {
          frameId: index,
          nAtoms: this.meta.nAtoms,
          positions: decoded.positions,
        };
        // A trajectory whose frames each carry a cell (DCD, NetCDF NPT runs).
        if (decoded.box) frame.box = decoded.box;
        const isNew = this.held(index) === null;
        this.deliver(frame);
        if (isNew) {
          this.decodedCountHW += 1;
          this.onProgress?.(this.decodedCountHW, this.meta.nFrames);
        }
        if (decoded.vectors && decoded.vectors.length > 0) {
          this.onVectors?.(index, decoded.vectors, decoded.vectorChannelCount);
        }
      })
      // The viewer holds the last frame shown; the next getFrame retries.
      .catch(() => this.fail(index));
  }
}
