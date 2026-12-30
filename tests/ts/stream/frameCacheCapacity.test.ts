import { describe, it, expect } from "vitest";
import {
  DEFAULT_FRAME_CACHE_BYTES,
  MIN_FRAME_CACHE_FRAMES,
  frameCacheCapacity,
} from "@/stream/frameCacheCapacity";

const MiB = 1024 * 1024;
/** Bytes of one frame's positions. */
const positions = (nAtoms: number) => nAtoms * 12;

describe("frameCacheCapacity", () => {
  it("keeps the frame limit for a small system", () => {
    // 3000 atoms = 36 KB a frame: 256 frames are 9 MB, under the budget.
    expect(frameCacheCapacity(positions(3000), 256)).toBe(256);
    // Still the 16-frame read-ahead plus the frame on screen at 160k atoms.
    expect(frameCacheCapacity(positions(160_000), 256)).toBeGreaterThanOrEqual(17);
  });

  it("caps a large system by bytes", () => {
    // 100k atoms = 1.2 MB a frame: 32 MiB holds 27 of them, not 256.
    const frameBytes = positions(100_000);
    const capacity = frameCacheCapacity(frameBytes, 256);
    expect(capacity).toBe(27);
    expect(capacity).toBe(Math.floor(DEFAULT_FRAME_CACHE_BYTES / frameBytes));
    expect(capacity * frameBytes).toBeLessThanOrEqual(DEFAULT_FRAME_CACHE_BYTES);
  });

  it("takes an explicit byte budget", () => {
    // 1 MiB of 1000-atom (12 000-byte) frames is 87 frames.
    expect(frameCacheCapacity(positions(1000), 256, MiB)).toBe(87);
  });

  it("always keeps at least two frames", () => {
    // 10M atoms = 120 MB a frame: one would already blow a 64 MiB budget.
    expect(frameCacheCapacity(positions(10_000_000), 256, 64 * MiB)).toBe(MIN_FRAME_CACHE_FRAMES);
    expect(frameCacheCapacity(positions(10), 1)).toBe(MIN_FRAME_CACHE_FRAMES);
  });

  it("treats an empty system as tiny frames", () => {
    expect(frameCacheCapacity(0, 64)).toBe(64);
  });
});
