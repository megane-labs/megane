// @vitest-environment node
// Node's Blob/File implement text()/arrayBuffer() on slices; jsdom's do not.
import { describe, it, expect, vi } from "vitest";
import {
  cachedReader,
  fileFromBytes,
  rangedFile,
  rangedSource,
  readBlobBuffer,
  readBlobText,
} from "@/parsers/fileBytes";

const encode = (s: string) => new TextEncoder().encode(s);

describe("fileFromBytes", () => {
  it("builds a real File with the bytes, name and options", async () => {
    const file = fileFromBytes(encode("ATOM\n"), "a.pdb", { type: "chemical/x-pdb" });
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("a.pdb");
    expect(file.type).toBe("chemical/x-pdb");
    expect(file.size).toBe(5);
    expect(await file.text()).toBe("ATOM\n");
  });
});

describe("reads of a resident File", () => {
  it("never touch the Blob API", async () => {
    const file = fileFromBytes(encode("HEAD\nBODY\nTAIL\n"), "m.xyz");
    const text = vi.spyOn(file, "text");
    const arrayBuffer = vi.spyOn(file, "arrayBuffer");
    const slice = vi.spyOn(file, "slice");
    expect(await readBlobText(file)).toBe("HEAD\nBODY\nTAIL\n");
    expect(await readBlobText(file, 5, 10)).toBe("BODY\n");
    expect(await readBlobText(file, 10)).toBe("TAIL\n");
    expect(new Uint8Array(await readBlobBuffer(file, 0, 4))).toEqual(encode("HEAD"));
    expect(text).not.toHaveBeenCalled();
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(slice).not.toHaveBeenCalled();
  });

  it("hand out a copy the caller may transfer without detaching the resident bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = fileFromBytes(bytes, "w.traj");
    const buffer = await readBlobBuffer(file);
    expect(buffer).not.toBe(bytes.buffer);
    expect(new Uint8Array(buffer)).toEqual(bytes);
    structuredClone(buffer, { transfer: [buffer] });
    expect(buffer.byteLength).toBe(0);
    expect(new Uint8Array(await readBlobBuffer(file))).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("copy only the requested range of a view into a larger buffer", async () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const file = fileFromBytes(backing.subarray(2, 5), "v.traj");
    expect(new Uint8Array(await readBlobBuffer(file))).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array(await readBlobBuffer(file, 1))).toEqual(new Uint8Array([2, 3]));
  });
});

describe("reads of any other Blob", () => {
  it("go through the Blob API as before", async () => {
    const file = new File(["ABCDEF"], "x.pdb");
    expect(await readBlobText(file)).toBe("ABCDEF");
    expect(await readBlobText(file, 2, 4)).toBe("CD");
    expect(new Uint8Array(await readBlobBuffer(file))).toEqual(encode("ABCDEF"));
    expect(new Uint8Array(await readBlobBuffer(file, 4))).toEqual(encode("EF"));
  });

  it("do not pick up the bytes of a slice of a resident File", async () => {
    const file = fileFromBytes(encode("0123456789"), "s.xyz");
    const part = file.slice(2, 5);
    expect(await readBlobText(part)).toBe("234");
  });
});

describe("isResident", () => {
  it("is true only for files built from bytes the host holds", async () => {
    const { fileFromBytes, isResident } = await import("@/parsers/fileBytes");
    expect(isResident(fileFromBytes(new Uint8Array([1]), "a.pdb"))).toBe(true);
    expect(isResident(new File(["x"], "b.pdb"))).toBe(false);
  });
});

/** A holder of the bytes 0, 1, 2, …, and the ranges asked of it. */
function holderOf(size: number) {
  const bytes = Uint8Array.from({ length: size }, (_, i) => i);
  const reads: [number, number][] = [];
  const read = vi.fn(async (start: number, end: number): Promise<ArrayBuffer> => {
    reads.push([start, end]);
    return bytes.slice(start, end).buffer;
  });
  return { bytes, reads, read };
}

describe("rangedFile", () => {
  it("is a File of the given name and size that holds no bytes", () => {
    const { read } = holderOf(10);
    const file = rangedFile("w.xtc", 5_000_000_000, { read });
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe("w.xtc");
    expect(file.size).toBe(5_000_000_000);
    expect(read).not.toHaveBeenCalled();
  });

  it("asks its holder for what is read, and for nothing else", async () => {
    const { bytes, read, reads } = holderOf(100);
    const file = rangedFile("w.xtc", 100, { read });
    expect(new Uint8Array(await readBlobBuffer(file, 10, 20))).toEqual(bytes.slice(10, 20));
    expect(new Uint8Array(await readBlobBuffer(file, 95))).toEqual(bytes.slice(95));
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(await readBlobText(file, 65, 70)).toBe("ABCDE");
    expect((await file.text()).slice(65, 70)).toBe("ABCDE");
    expect(reads).toEqual([
      [10, 20],
      [95, 100],
      [0, 100],
      [65, 70],
      [0, 100],
    ]);
  });

  it("is sliced as any File is", async () => {
    const { bytes, read } = holderOf(100);
    const file = rangedFile("w.xtc", 100, { read });
    for (const [start, end] of [[10, 30], [-20], [-20, -5], [90, 200], [30, 10], [0, 0], []]) {
      const slice = file.slice(start, end);
      const expected = bytes.slice(start, end);
      expect(slice.size).toBe(expected.length);
      expect(new Uint8Array(await slice.arrayBuffer())).toEqual(expected);
      expect(new Uint8Array(await slice.slice(2, -2).arrayBuffer())).toEqual(expected.slice(2, -2));
    }
  });

  it("gives its source back, also from a slice, which other files have none of", () => {
    const { read } = holderOf(100);
    const source = { read, frames: async () => null };
    const file = rangedFile("w.xtc", 100, source);
    expect(rangedSource(file)).toBe(source);
    // The frames of a file are not those of a part of it.
    expect(rangedSource(file.slice(0, 50))?.frames).toBeUndefined();
    expect(rangedSource(new File(["x"], "x.xtc"))).toBeNull();
    expect(rangedSource(fileFromBytes(new Uint8Array(1), "y.xtc"))).toBeNull();
  });
});

describe("cachedReader", () => {
  const KEPT = 40;
  const BLOCK = 10;
  const setUp = (size: number, kept = KEPT, ahead = 0) => {
    const holder = holderOf(size);
    const cached = cachedReader(size, holder.read, kept, BLOCK, ahead);
    const expectRange = async (start: number, end: number) =>
      expect(new Uint8Array(await cached(start, end))).toEqual(holder.bytes.slice(start, end));
    return { ...holder, cached, expectRange };
  };

  it("reads whole blocks, neighbours in one request, and each only once", async () => {
    const { reads, expectRange } = setUp(95);
    await expectRange(12, 28);
    expect(reads).toEqual([[10, 30]]);
    await expectRange(10, 30);
    await expectRange(15, 16);
    await expectRange(20, 20);
    expect(reads).toHaveLength(1);
    // The blocks on either side of those held are two requests, the last one short.
    await expectRange(5, 35);
    expect(reads.slice(1)).toEqual([
      [0, 10],
      [30, 40],
    ]);
    await expectRange(91, 95);
    expect(reads[3]).toEqual([90, 95]);
  });

  it("shares a block between reads made at the same time", async () => {
    const { reads, expectRange } = setUp(100);
    await Promise.all([expectRange(0, 5), expectRange(5, 12), expectRange(12, 20)]);
    expect(reads).toEqual([
      [0, 10],
      [10, 20],
    ]);
  });

  it("drops what was used longest ago once it holds too much", async () => {
    const { reads, expectRange } = setUp(100);
    await expectRange(0, 40);
    await expectRange(0, 10); // used again
    await expectRange(40, 50); // the fifth block
    expect(reads).toHaveLength(2);
    await expectRange(0, 10);
    await expectRange(20, 50);
    expect(reads).toHaveLength(2);
    await expectRange(10, 20);
    expect(reads[2]).toEqual([10, 20]);
  });

  it("passes a read of more than it keeps straight through", async () => {
    const { reads, expectRange } = setUp(100);
    await expectRange(3, 83);
    await expectRange(3, 83);
    expect(reads).toEqual([
      [3, 83],
      [3, 83],
    ]);
  });

  it("reads ahead of ranges that follow one another, in pieces of their size", async () => {
    const { reads, expectRange } = setUp(200, 200, 40);
    await expectRange(0, 20);
    expect(reads).toEqual([[0, 20]]);
    await expectRange(20, 40);
    expect(reads.slice(1)).toEqual([
      [20, 40],
      [40, 60],
      [60, 80],
    ]);
    await expectRange(40, 60);
    expect(reads.slice(4)).toEqual([[80, 100]]);
    // Something else may lie between two frames, and the file ends somewhere.
    await expectRange(75, 95);
    await expectRange(155, 175);
    await expectRange(176, 195);
    expect(reads.slice(5)).toEqual([
      [100, 130],
      [130, 140],
      [150, 180],
      [180, 200],
    ]);
  });

  it("does not read ahead of a jump, or of a longer read from the same start", async () => {
    const { reads, expectRange } = setUp(200, 200, 40);
    await expectRange(0, 10);
    await expectRange(0, 20);
    await expectRange(100, 110);
    await expectRange(60, 70);
    expect(reads).toEqual([
      [0, 10],
      [10, 20],
      [100, 110],
      [60, 70],
    ]);
  });

  it("does not mind when reading ahead fails: the range is asked for when it is read", async () => {
    const { read, reads, expectRange } = setUp(200, 200, 20);
    await expectRange(0, 10);
    read.mockImplementation(async (start, end) => {
      if (start >= 20) throw new Error("disk error");
      return new Uint8Array(end - start).map((_, i) => start + i).buffer;
    });
    await expectRange(10, 20);
    read.mockRestore();
    reads.length = 0;
    await expectRange(20, 30);
    expect(reads[0]).toEqual([20, 30]);
  });

  it("asks again after a failed read", async () => {
    const { read, expectRange, cached } = setUp(100);
    read.mockRejectedValueOnce(new Error("disk error"));
    await expect(cached(0, 25)).rejects.toThrow("disk error");
    await expectRange(0, 25);
  });

  it("hands out bytes the caller may give away", async () => {
    const { cached, expectRange, reads } = setUp(100);
    const buffer = await cached(0, 10);
    structuredClone(buffer, { transfer: [buffer] });
    await expectRange(0, 10);
    expect(reads).toHaveLength(1);
  });
});
