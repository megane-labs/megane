// @vitest-environment node
/** The webview's half of the files the VS Code extension host keeps. */
import { describe, expect, it } from "vitest";
import {
  createHostFiles,
  MAX_RANGE_BYTES,
  type HostFileReply,
  type HostFileRequest,
} from "@/hosts/hostFiles";
import { isResident, rangedSource, readBlobBuffer } from "@/parsers/fileBytes";

/** The webview's half, what it asked for, and a way to answer. */
function openChannel() {
  const asked: HostFileRequest[] = [];
  const files = createHostFiles((request) => asked.push(request));
  const answer = (request: HostFileRequest, reply: Partial<HostFileReply>) =>
    files.receive({ type: "hostFileReply", requestId: request.requestId, ...reply });
  return { asked, files, answer };
}

const settled = () => new Promise((resolve) => setTimeout(resolve));

function rangeOf(request: HostFileRequest): [number, number] {
  if (request.type !== "readFileRange") throw new Error(`asked for ${request.type}`);
  return [request.start, request.end];
}

describe("a file that comes with its bytes", () => {
  it("is read without asking for anything", async () => {
    const { asked, files } = openChannel();
    const contentBytes = new Uint8Array([1, 2, 3]).buffer;
    const file = files.open({ filename: "a.pdb", contentBytes });
    expect(file.name).toBe("a.pdb");
    expect(isResident(file)).toBe(true);
    expect(new Uint8Array(await readBlobBuffer(file, 1))).toEqual(new Uint8Array([2, 3]));
    expect(asked).toEqual([]);
  });
});

describe("a file that is only announced", () => {
  it("is asked for the ranges that are read", async () => {
    const { asked, files, answer } = openChannel();
    const file = files.open({ filename: "w.xtc", fileId: 7, size: 1000 });
    expect([file.name, file.size]).toEqual(["w.xtc", 1000]);
    expect(asked).toEqual([]);

    const [first, second] = [readBlobBuffer(file, 0, 2), readBlobBuffer(file, 500, 503)];
    expect(asked).toEqual([
      { type: "readFileRange", fileId: 7, start: 0, end: 2, requestId: 0 },
      { type: "readFileRange", fileId: 7, start: 500, end: 503, requestId: 1 },
    ]);
    // Answers find their question whatever order they come in.
    expect(answer(asked[1], { bytes: new Uint8Array([5, 6, 7]).buffer })).toBe(true);
    expect(answer(asked[0], { bytes: new Uint8Array([1, 2]).buffer })).toBe(true);
    expect(new Uint8Array(await first)).toEqual(new Uint8Array([1, 2]));
    expect(new Uint8Array(await second)).toEqual(new Uint8Array([5, 6, 7]));
  });

  it("is asked for a long range in parts, three at a time", async () => {
    const { asked, files, answer } = openChannel();
    const file = files.open({ filename: "w.traj", fileId: 1, size: 4.5 * MAX_RANGE_BYTES });
    const whole = readBlobBuffer(file);
    /** The ranges asked for so far, in parts of the longest one request takes. */
    const parts = () => asked.map((r) => rangeOf(r).map((at) => at / MAX_RANGE_BYTES));
    /** Answer the `i`th request with bytes that tell which part of the file they are. */
    const give = async (i: number) => {
      const [start, end] = rangeOf(asked[i]);
      const bytes = new Uint8Array(end - start).fill(1 + start / MAX_RANGE_BYTES).buffer;
      answer(asked[i], { bytes });
      await settled();
    };
    expect(parts()).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
    await give(1);
    expect(parts().slice(3)).toEqual([[3, 4]]);
    await give(3);
    expect(parts().slice(4)).toEqual([[4, 4.5]]);
    for (const i of [4, 2, 0]) await give(i);
    expect(asked).toHaveLength(5);

    const bytes = new Uint8Array(await whole);
    expect(bytes.length).toBe(file.size);
    for (let p = 0; p < 5; p++) {
      const from = p * MAX_RANGE_BYTES;
      const to = Math.min(file.size, from + MAX_RANGE_BYTES);
      expect([bytes[from], bytes[to - 1]]).toEqual([p + 1, p + 1]);
    }
  });

  it("fails a read with the reason given, asking for no more of it", async () => {
    const { asked, files, answer } = openChannel();
    const file = files.open({ filename: "w.traj", fileId: 1, size: 10 * MAX_RANGE_BYTES });
    const whole = readBlobBuffer(file);
    answer(asked[0], { error: "it has changed on disk" });
    await expect(whole).rejects.toThrow("it has changed on disk");
    answer(asked[1], { bytes: new ArrayBuffer(MAX_RANGE_BYTES) });
    await settled();
    expect(asked).toHaveLength(3);
  });

  it("is indexed by the extension host, unless that cannot", async () => {
    const { asked, files, answer } = openChannel();
    const file = files.open({ filename: "w.xtc", fileId: 3, size: 1000 });
    const { frames } = rangedSource(file)!;
    const [index, none] = [frames!("xtc"), frames!("pdb")];
    expect(asked).toEqual([
      { type: "indexFileFrames", fileId: 3, kind: "xtc", requestId: 0 },
      { type: "indexFileFrames", fileId: 3, kind: "pdb", requestId: 1 },
    ]);
    const built = { nAtoms: 3 } as HostFileReply["frames"];
    answer(asked[0], { frames: built });
    answer(asked[1], { frames: null });
    expect(await index).toBe(built);
    expect(await none).toBeNull();
  });
});

describe("messages of the extension host", () => {
  it("are left to others unless they answer a question", () => {
    const { files } = openChannel();
    expect(files.receive({ type: "loadFile" })).toBe(false);
    expect(files.receive({})).toBe(false);
    // An answer to a question of a page this one replaced.
    const stale: HostFileReply = { type: "hostFileReply", requestId: 12, error: "gone" };
    expect(files.receive(stale)).toBe(true);
  });
});
