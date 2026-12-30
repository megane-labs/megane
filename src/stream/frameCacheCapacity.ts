/**
 * How many decoded trajectory frames a frame provider keeps.
 *
 * A frame costs 12 bytes per atom, so a cache sized in frames alone grows with
 * the system: 256 frames of a 100k-atom trajectory pin ~300 MB, and of a
 * 1M-atom one ~3 GB, which takes the tab down. The cache is therefore capped
 * by bytes too; small systems still keep every frame up to the frame limit.
 *
 * The budget is small because a frame that fell out is cheap to get back: the
 * parse worker decodes a 100k-atom XTC frame and finds its bonds in ~20 ms,
 * off the main thread, and the provider decodes ahead of the playhead. 32 MiB
 * still holds that read-ahead window (16 frames) for systems up to ~160k atoms.
 */

/** Most bytes of frames a cache keeps by default (32 MiB). */
export const DEFAULT_FRAME_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * Fewest frames a cache keeps whatever their size: the frame on screen and
 * the next one, so stepping forward never evicts the frame just decoded.
 */
export const MIN_FRAME_CACHE_FRAMES = 2;

/**
 * Frames of `frameBytes` bytes a cache keeps: at most `maxFrames`, at most
 * `maxBytes` of them, and never fewer than {@link MIN_FRAME_CACHE_FRAMES}.
 */
export function frameCacheCapacity(
  frameBytes: number,
  maxFrames: number,
  maxBytes: number = DEFAULT_FRAME_CACHE_BYTES,
): number {
  const byBytes = Math.floor(maxBytes / Math.max(1, frameBytes));
  return Math.max(MIN_FRAME_CACHE_FRAMES, Math.min(maxFrames, byBytes));
}
