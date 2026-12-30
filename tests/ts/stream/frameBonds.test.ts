import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DistanceBonds } from "@/parsers/inferBondsJS";
import {
  bondBuffers,
  bondSearch,
  findBonds,
  packBonds,
  searchBonds,
  type BondSearch,
} from "@/pipeline/distanceBonds";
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
  private search!: BondSearch;

  constructor() {
    if (refusal) throw refusal;
    workers.push(this);
  }

  postMessage(request: FrameBondsRequest, transfer: Transferable[]): void {
    this.requests.push(structuredClone(request, { transfer }));
  }

  /** Answer the oldest request that has no answer yet. */
  answer(): void {
    const { positions, box, search } = this.requests.shift()!;
    this.search = search ?? this.search;
    this.onmessage!({ data: searchBonds(positions, { ...this.search, box }) });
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

  it("sends the atoms once, and again when they or the criterion change", () => {
    const { findFrameBonds, MIN_ATOMS } = frameBonds;
    const { positions, search } = row(MIN_ATOMS);
    const message = new Uint8Array(3 * MIN_ATOMS);
    const atoms = { ...search, elements: message.subarray(8, 8 + MIN_ATOMS) };
    const cell = Float32Array.from([50, 0, 0, 0, 50, 0, 0, 0, 50]);
    const sent = (next: BondSearch) => {
      findFrameBonds(positions, next, () => {});
      return workers[0].requests.pop()!;
    };
    const { box, search: first } = sent(atoms);
    expect(box).toBeNull();
    expect(first!.elements.buffer.byteLength).toBe(MIN_ATOMS);
    expect(sent({ ...atoms }).search).toBeUndefined();
    // The cell of a frame may be its own.
    const inCell = sent({ ...atoms, box: cell });
    expect(Float32Array.from(inCell.box!)).toEqual(cell);
    expect(inCell.search).toBeUndefined();
    expect(sent({ ...atoms, scale: 1.1 }).search).toMatchObject({ scale: 1.1 });
    expect(sent({ ...atoms, scale: 1.1 }).search).toBeUndefined();
    expect(sent({ ...atoms, elements: atoms.elements.slice() }).search).toBeDefined();
    expect(cell).toHaveLength(9);
    expect(message).toHaveLength(3 * MIN_ATOMS);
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
    // The new worker does not know the atoms.
    expect(workers[1].requests[0].search).toBeDefined();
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
  it("answers with the bonds, packed and transferred, and keeps no positions", async () => {
    const { positions, search } = row(4);
    const post = vi.spyOn(self, "postMessage").mockImplementation(() => {});
    await import("@/stream/bonds.worker");
    const ask = (request: Omit<FrameBondsRequest, "positions">) => {
      const data = { positions: positions.slice(), ...request };
      self.onmessage!(new MessageEvent("message", { data }));
      expect(data.positions).toHaveLength(0);
      const [bonds, options] = post.mock.lastCall!;
      expect(options).toEqual({ transfer: bondBuffers(bonds) });
      return bonds;
    };
    const bonds = findBonds(positions, search);
    expect(bonds.pairs).toEqual(new Uint32Array([0, 1]));
    expect(ask({ box: null, search })).toEqual(bonds);
    // The atoms of the request before, in a cell of its own: the last atom, at x = 9,
    // is next to the first one's repeat at x = 10.
    const box = Float32Array.from([10, 0, 0, 0, 10, 0, 0, 0, 10]);
    const inCell = findBonds(positions, { ...search, box });
    expect(inCell.pairs).toHaveLength(4);
    expect(ask({ box })).toEqual(packBonds(inCell));
    self.onmessage = null;
  });
});
