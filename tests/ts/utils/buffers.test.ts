import { afterEach, describe, expect, it, vi } from "vitest";
import { freeArray, joinBuffers, withBytes } from "@/utils/buffers";

afterEach(() => vi.restoreAllMocks());

const bufferOf = (...bytes: number[]) => new Uint8Array(bytes).buffer;

describe("freeArray", () => {
  it("empties the array and every other view of its buffer", () => {
    const array = new Float32Array(6);
    const view = new Uint8Array(array.buffer, 4, 8);
    freeArray(view);
    expect(array).toHaveLength(0);
    expect(view.buffer.byteLength).toBe(0);
    expect(() => freeArray(array)).not.toThrow(); // it already is
  });

  it("leaves the array to the collector where a buffer cannot be transferred", () => {
    vi.spyOn(ArrayBuffer.prototype as { transfer?: unknown }, "transfer", "get").mockReturnValue(
      undefined,
    );
    const array = new Uint8Array(3);
    freeArray(array);
    expect(array).toHaveLength(3);
  });
});

describe("withBytes", () => {
  it("gives what is read from the bytes and frees them, also when that fails", () => {
    const read = bufferOf(1, 2, 3);
    expect(withBytes(read, (bytes) => bytes[2])).toBe(3);
    expect(read.byteLength).toBe(0);

    const unreadable = bufferOf(1);
    const fail = () => {
      throw new Error("not a frame");
    };
    expect(() => withBytes(unreadable, fail)).toThrow("not a frame");
    expect(unreadable.byteLength).toBe(0);
  });
});

describe("joinBuffers", () => {
  it("puts the bytes of all parts in one buffer and frees the parts", () => {
    const parts = [bufferOf(1, 2), bufferOf(), bufferOf(3)];
    expect(joinBuffers(parts)).toEqual(bufferOf(1, 2, 3));
    expect(parts.map((part) => part.byteLength)).toEqual([0, 0, 0]);
  });

  it("gives a single part as it is", () => {
    const part = bufferOf(1, 2);
    expect(joinBuffers([part])).toBe(part);
    expect(part.byteLength).toBe(2);
  });
});
