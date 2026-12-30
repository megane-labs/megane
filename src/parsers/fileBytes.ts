/**
 * `File`s that hosts hand to the parsers in place of a picked one: files whose
 * bytes the page already holds, and files whose bytes stay with the host.
 *
 * The JupyterLab DocWidget (Contents model) and the VSCode webview (extension
 * host message) receive a document's bytes as a plain buffer and wrap them in a
 * `File` only because every parser takes one. Reading that File back
 * (`file.arrayBuffer()`, `file.slice().text()`) is an asynchronous round-trip
 * through the browser's blob storage: on a 73 MB trajectory it measured 0.7–2.2 s
 * in JupyterLab while the viewer's first frame was rendering, versus ~50 ms to
 * copy the buffer we already had. `fileFromBytes` remembers the buffer next to
 * the File it builds, and the `read*` helpers use it when it is there — any
 * other File (a user pick, a drag-drop) reads exactly as before.
 *
 * A large file does not come over at all: `rangedFile` stands for it and asks
 * its holder for each range when something reads it, so a trajectory opens
 * without being sent and costs the page only the frames it shows.
 */

import type { FrameIndex, RangeReader, ScannedKind } from "./frameIndex";

const resident = new WeakMap<Blob, Uint8Array>();

/** Wrap `bytes` in a `File` whose reads skip the Blob API (see module docs). */
export function fileFromBytes(bytes: Uint8Array, name: string, options?: FilePropertyBag): File {
  const file = new File([bytes as Uint8Array<ArrayBuffer>], name, options);
  resident.set(file, bytes);
  return file;
}

/** Whether `blob` was built by {@link fileFromBytes} (its bytes are in memory). */
export function isResident(blob: Blob): boolean {
  return resident.has(blob);
}

function residentRange(blob: Blob, start: number, end: number | undefined): Uint8Array | null {
  const bytes = resident.get(blob);
  if (!bytes) return null;
  return bytes.subarray(start, end ?? bytes.length);
}

/**
 * The bytes of `blob[start, end)` as a fresh ArrayBuffer the caller owns (safe
 * to transfer to a worker; the resident copy stays intact).
 */
export function readBlobBuffer(blob: Blob, start = 0, end?: number): Promise<ArrayBuffer> {
  const range = residentRange(blob, start, end);
  if (range) return Promise.resolve(range.slice().buffer);
  const whole = start === 0 && end === undefined;
  return (whole ? blob : blob.slice(start, end)).arrayBuffer();
}

/** `blob[start, end)` decoded as UTF-8, like `blob.slice(start, end).text()`. */
export function readBlobText(blob: Blob, start = 0, end?: number): Promise<string> {
  const range = residentRange(blob, start, end);
  if (range) return Promise.resolve(new TextDecoder().decode(range));
  const whole = start === 0 && end === undefined;
  return (whole ? blob : blob.slice(start, end)).text();
}

/** What a {@link rangedFile} asks of whoever holds the file. */
export interface RangedSource {
  read: RangeReader;
  /** Index the file's frames where the file is; null when the holder cannot. */
  frames?: (kind: ScannedKind) => Promise<FrameIndex | null>;
}

const ranged = new WeakMap<Blob, RangedSource>();

/**
 * A `File` of `size` bytes that `source` holds. `size`, `slice`, `arrayBuffer`
 * and `text` work as on any File, each read fetching the bytes it covers. The
 * bytes are not in the File, so it cannot be posted to a worker: `parseClient`
 * reads it on the worker's behalf.
 */
export function rangedFile(name: string, size: number, source: RangedSource): File {
  const clamp = (at: number) => Math.min(size, Math.max(0, at < 0 ? size + at : at));
  const file = Object.defineProperties(new File([], name), {
    size: { value: size },
    slice: {
      value: (start = 0, end = size): File => {
        const from = clamp(start);
        return rangedFile(name, Math.max(0, clamp(end) - from), {
          read: (s, e) => source.read(from + s, from + e),
        });
      },
    },
    arrayBuffer: { value: () => source.read(0, size) },
    text: { value: async () => new TextDecoder().decode(await source.read(0, size)) },
  });
  ranged.set(file, source);
  return file;
}

/** The source behind a {@link rangedFile} (or a slice of one); null for any other blob. */
export function rangedSource(blob: Blob): RangedSource | null {
  return ranged.get(blob) ?? null;
}

/** Most bytes a {@link cachedReader} keeps. */
export const RANGE_CACHE_BYTES = 128 * 1024 * 1024;

/**
 * The unit a {@link cachedReader} reads and keeps. Small frames next to each
 * other share one, so playing them does not take a request per frame.
 */
export const RANGE_BLOCK_BYTES = 256 * 1024;

/**
 * How much a {@link cachedReader} fetches ahead of reads that follow one
 * another. A holder's answer can take longer than a frame is shown, and
 * whoever plays a trajectory asks for few frames at a time.
 */
export const RANGE_READ_AHEAD_BYTES = 4 * 1024 * 1024;

/**
 * A reader over a `size`-byte file that keeps the blocks it read, dropping the
 * least recently used beyond `maxBytes`, so frames shown again (a trajectory
 * playing in a loop) are not fetched again. Each read asks `read` only for the
 * blocks nobody has asked for yet, neighbours in one request. A read that goes
 * on from the one before also asks for the next `aheadBytes`.
 */
export function cachedReader(
  size: number,
  read: RangeReader,
  maxBytes = RANGE_CACHE_BYTES,
  blockBytes = RANGE_BLOCK_BYTES,
  aheadBytes = RANGE_READ_AHEAD_BYTES,
): RangeReader {
  /** Least recently used first. */
  const blocks = new Map<number, Promise<Uint8Array>>();
  let previous = { start: 0, end: 0 };

  /** Request the blocks `[from, to)`, none of which is held. */
  const fetchRun = (from: number, to: number): void => {
    const run = read(from * blockBytes, Math.min(size, to * blockBytes));
    for (let b = from; b < to; b++) {
      const at = (b - from) * blockBytes;
      const block = run.then((bytes) => new Uint8Array(bytes).subarray(at, at + blockBytes));
      blocks.set(b, block);
      // A failed read is not remembered: the next one asks again.
      block.catch(() => {
        if (blocks.get(b) === block) blocks.delete(b);
      });
    }
  };

  /** Request what is not held of the blocks `[from, to)`, up to `most` in one request. */
  const fetchMissing = (from: number, to: number, most = Infinity): void => {
    for (let b = from; b < to; b++) {
      if (blocks.has(b)) continue;
      let runEnd = b + 1;
      while (runEnd < to && runEnd - b < most && !blocks.has(runEnd)) runEnd++;
      fetchRun(b, runEnd);
    }
  };

  return async (start, end) => {
    if (end - start > maxBytes) return read(start, end);
    const first = Math.floor(start / blockBytes);
    const last = Math.ceil(end / blockBytes);
    fetchMissing(first, last);
    // Playing forward: frame after frame, maybe with something else between them.
    if (start > previous.start && start - previous.end <= end - start) {
      const ahead = Math.ceil(Math.min(size, end + aheadBytes) / blockBytes);
      // In pieces of this read's size, so the next frame does not wait for all of it.
      fetchMissing(last, ahead, last - first);
    }
    previous = { start, end };
    const parts: Promise<Uint8Array>[] = [];
    for (let b = first; b < last; b++) {
      const block = blocks.get(b)!;
      blocks.delete(b);
      blocks.set(b, block);
      parts.push(block);
    }
    for (const oldest of blocks.keys()) {
      if (blocks.size * blockBytes <= maxBytes) break;
      blocks.delete(oldest);
    }
    const out = new Uint8Array(end - start);
    for (let i = 0; i < parts.length; i++) {
      const blockStart = (first + i) * blockBytes;
      const part = (await parts[i]).subarray(Math.max(0, start - blockStart), end - blockStart);
      out.set(part, Math.max(0, blockStart - start));
    }
    return out.buffer;
  };
}
