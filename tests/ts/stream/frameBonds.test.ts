import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DistanceBonds } from "@/parsers/inferBondsJS";
import { bondSearch, findBonds, searchBonds } from "@/pipeline/distanceBonds";
import type { FrameBondsRequest } from "@/stream/bonds.worker";

/** The workers the page started. */
const workers: FakeWorker[] = [];
/** Thrown by the worker's constructor, if set. */
let refusal: Error | null = null;

class FakeWorker {
  onmessage: ((event: { data: DistanceBonds }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly requests: FrameBondsRequest[] = [];
  readonly terminate = vi.fn();

  constructor() {
    if (refusal) throw refusal;
    workers.push(this);
  }

  postMessage(request: FrameBondsRequest, transfer: Transferable[]): void {
    this.requests.push(structuredClone(request, { transfer }));
  }

  /** Answer the oldest request that has no answer yet. */
  answer(): void {
    const { positions, search } = this.requests.shift()!;
    this.onmessage!({ data: searchBonds(positions, search) });
  }
}

vi.mock("@/stream/bonds.worker?worker&inline", () => ({ default: FakeWorker }));

/** Atoms in a row, the first two of them bonded. */
function row(nAtoms: number) {
  const positions = Float32Array.from({ length: nAtoms * 3 }, (_, i) => (i % 3 === 0 ? i : 0));
  positions[3] = 1.5;
  const search = bondSearch({ elements: new Uint8Array(nAtoms).fill(6), nAtoms, box: null });
  return { positions, search };
}

describe("findFrameBonds", () => {
  let frameBonds: typeof import("@/stream/frameBonds");

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
    workers.length = 0;
    refusal = null;
    vi.resetModules();
    frameBonds = await import("@/stream/frameBonds");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the bonds a worker finds, frame by frame", async () => {
    const { findFrameBonds, MIN_ATOMS } = frameBonds;
    const { rememberedBytes } = await import("@/pipeline/distanceBonds");
    const frames = [row(MIN_ATOMS), row(MIN_ATOMS)];
    const done = vi.fn();
    frames.forEach(({ positions, search }, i) => findFrameBonds(positions, search, () => done(i)));
    expect(workers).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    for (const [i, { positions }] of frames.entries()) {
      expect(rememberedBytes(positions)).toBe(0);
      workers[0].answer();
      expect(done).toHaveBeenLastCalledWith(i);
      expect(rememberedBytes(positions)).toBe(8);
      // The page's own positions stay with it.
      expect(positions).toHaveLength(MIN_ATOMS * 3);
    }
  });

  it("sends a frame's positions only, not all of the message they came in", () => {
    const { findFrameBonds, MIN_ATOMS } = frameBonds;
    const { positions, search } = row(MIN_ATOMS);
    const message = new Float32Array(3 * positions.length);
    message.set(positions, 6);
    const view = message.subarray(6, 6 + positions.length);
    findFrameBonds(view, search, () => {});
    const sent = workers[0].requests[0].positions;
    expect(sent.buffer.byteLength).toBe(positions.byteLength);
    // `structuredClone` makes the arrays of another realm.
    expect(Float32Array.from(sent)).toEqual(positions);
    expect(message[6 + 3]).toBe(1.5);
  });

  it("leaves small systems, and frames nobody bonds by distance, to the viewer", () => {
    const { findFrameBonds, MIN_ATOMS } = frameBonds;
    const small = row(MIN_ATOMS - 1);
    const done = vi.fn();
    findFrameBonds(small.positions, small.search, done);
    findFrameBonds(row(MIN_ATOMS).positions, null, done);
    expect(done).toHaveBeenCalledTimes(2);
    expect(workers).toHaveLength(0);
  });

  it("stops the worker when it has had nothing to do for a while, and starts it again", () => {
    const { findFrameBonds, IDLE_MS, MIN_ATOMS } = frameBonds;
    const { positions, search } = row(MIN_ATOMS);
    const find = () => findFrameBonds(positions, search, () => {});
    find();
    vi.advanceTimersByTime(IDLE_MS);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    workers[0].answer();
    vi.advanceTimersByTime(IDLE_MS - 1);
    find();
    vi.advanceTimersByTime(IDLE_MS);
    workers[0].answer();
    expect(workers[0].terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(IDLE_MS);
    expect(workers[0].terminate).toHaveBeenCalled();
    find();
    expect(workers).toHaveLength(2);
  });

  it("hands the frames on without bonds when the worker fails, and starts no other", () => {
    const { findFrameBonds, MIN_ATOMS } = frameBonds;
    const { positions, search } = row(MIN_ATOMS);
    const done = vi.fn();
    findFrameBonds(positions, search, done);
    findFrameBonds(positions, search, done);
    workers[0].onerror!();
    expect(done).toHaveBeenCalledTimes(2);
    expect(workers[0].terminate).toHaveBeenCalled();
    findFrameBonds(positions, search, done);
    expect(done).toHaveBeenCalledTimes(3);
    expect(workers).toHaveLength(1);
  });

  it("does without a worker where the page refuses one or has none", async () => {
    const { positions, search } = row(frameBonds.MIN_ATOMS);
    const done = vi.fn();
    refusal = new DOMException("blocked", "SecurityError");
    frameBonds.findFrameBonds(positions, search, done);
    expect(done).toHaveBeenCalledTimes(1);

    vi.stubGlobal("Worker", undefined);
    vi.resetModules();
    (await import("@/stream/frameBonds")).findFrameBonds(positions, search, done);
    expect(done).toHaveBeenCalledTimes(2);
    expect(workers).toHaveLength(0);
  });
});

describe("bonds.worker", () => {
  it("answers with the bonds, packed and transferred", async () => {
    const { positions, search } = row(4);
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("@/stream/bonds.worker");
    self.onmessage!(new MessageEvent("message", { data: { positions, search } }));
    self.onmessage = null;
    const bonds = findBonds(positions, search);
    expect(bonds.pairs).toEqual(new Uint32Array([0, 1]));
    expect(post).toHaveBeenCalledExactlyOnceWith(bonds, { transfer: [expect.any(ArrayBuffer)] });
  });
});
