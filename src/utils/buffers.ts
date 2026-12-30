/**
 * Give the memory of an array nobody uses any more back at once. The array is
 * empty afterwards, as is every other view of its buffer.
 *
 * Left to the garbage collector, tens of megabytes of dead arrays pile up in a
 * worker that goes through some for every frame of a trajectory: it collects
 * once its own small heap or some 64 MB of buffers is full. A browser without
 * `ArrayBuffer.transfer` (Chrome 114, Firefox 122 and Safari 17.4 have it) still
 * leaves them to it.
 */
export function freeArray(array: ArrayBufferView): void {
  const buffer = array.buffer as Partial<TransferableBuffer>;
  if (!buffer.detached) buffer.transfer?.(0);
}

/** What newer browsers add to an `ArrayBuffer`. */
interface TransferableBuffer {
  detached: boolean;
  transfer(length: number): unknown;
}

/** What `read` makes of the bytes in `buffer`, which are freed then. */
export function withBytes<T>(buffer: ArrayBuffer, read: (bytes: Uint8Array) => T): T {
  const bytes = new Uint8Array(buffer);
  try {
    return read(bytes);
  } finally {
    freeArray(bytes);
  }
}

/** The bytes of `parts` in one buffer; the parts are freed if there are several. */
export function joinBuffers(parts: ArrayBuffer[]): ArrayBuffer {
  if (parts.length === 1) return parts[0];
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    const { byteLength } = part;
    withBytes(part, (bytes) => joined.set(bytes, at));
    at += byteLength;
  }
  return joined.buffer;
}
