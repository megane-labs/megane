import { describe, it, expect, vi } from "vitest";
import { LazyFrameProvider } from "@/stream/LazyFrameProvider";
import { streamedVectorChannels } from "@/stream/vectorChannelStream";
import type { VectorChannel } from "@/types";

/** A one-atom, four-frame provider: frame i of channel c reads [i, c, 0]. */
function provider(names: string[], opts: { maxCacheSize?: number; base?: boolean } = {}) {
  const decode = vi.fn(async (_id: number, frame: number) => ({
    positions: new Float32Array(3).fill(frame),
    vectors: Float32Array.from(names.flatMap((_, channel) => [frame, channel, 0])),
    vectorChannelCount: names.length,
  }));
  return {
    decode,
    provider: new LazyFrameProvider(
      { trajectoryId: 1, index: { nAtoms: 1, nFrames: 4 - (opts.base ? 1 : 0) } },
      { nFrames: 4, timestepPs: 1, nAtoms: 1 },
      {
        decode,
        prefetchAhead: 0,
        maxCacheSize: opts.maxCacheSize,
        basePositions: opts.base ? new Float32Array(3) : null,
      },
    ),
  };
}

const decoded = () => new Promise((done) => setTimeout(done));

describe("streamedVectorChannels", () => {
  it("names every channel and frame at once, as an eager parse does", () => {
    const { provider: p } = provider(["velocity", "force"]);
    const channels = streamedVectorChannels(p, ["velocity", "force"]);
    expect(channels.map((c) => c.name)).toEqual(["velocity", "force"]);
    expect(channels[1].frames.map((f) => f.frame)).toEqual([0, 1, 2, 3]);
  });

  it("reads a frame's vectors from the provider's decoded frame", async () => {
    const { provider: p, decode } = provider(["velocity", "force"]);
    const [velocity, force] = streamedVectorChannels(p, ["velocity", "force"]);
    decode.mockClear();
    // Not decoded yet: empty, and the provider goes for it.
    expect(velocity.frames[2].vectors).toHaveLength(0);
    expect(decode).toHaveBeenCalledExactlyOnceWith(1, 2, null);
    await decoded();
    expect(Array.from(velocity.frames[2].vectors)).toEqual([2, 0, 0]);
    expect(Array.from(force.frames[2].vectors)).toEqual([2, 1, 0]);
  });

  it("lets the vectors go with the frame, and gets them back with it", async () => {
    const { provider: p, decode } = provider(["velocity"], { maxCacheSize: 2 });
    const [velocity] = streamedVectorChannels(p, ["velocity"]);
    for (const frame of [1, 2, 3]) {
      p.getFrame(frame);
      await decoded();
    }
    // Two frames fit: 1 fell out when 3 came in, vectors included.
    expect(p.heldBytes()).toBe(2 * 2 * 3 * 4);
    decode.mockClear();
    expect(velocity.frames[1].vectors).toHaveLength(0);
    await decoded();
    expect(decode).toHaveBeenCalledExactlyOnceWith(1, 1, null);
    expect(Array.from(velocity.frames[1].vectors)).toEqual([1, 0, 0]);
  });

  it("keeps a structure's frame 0 channels, which the provider does not decode", async () => {
    const { provider: p } = provider(["momenta"], { base: true });
    const momenta0 = Float32Array.from([7, 8, 9]);
    const seed: VectorChannel[] = [{ name: "momenta", frames: [{ frame: 0, vectors: momenta0 }] }];
    const [momenta] = streamedVectorChannels(p, ["momenta"], seed);
    expect(momenta.frames.map((f) => f.frame)).toEqual([0, 1, 2, 3]);
    expect(momenta.frames[0].vectors).toBe(momenta0);
    p.getFrame(1);
    await decoded();
    expect(Array.from(momenta.frames[1].vectors)).toEqual([0, 0, 0]); // file frame 0
  });

  it("keeps a seeded channel the frames do not carry as seeded", () => {
    const { provider: p } = provider([]);
    const vel: VectorChannel = {
      name: "vel",
      frames: [{ frame: 0, vectors: Float32Array.from([1, 2, 3]) }],
    };
    expect(streamedVectorChannels(p, [], [vel])).toEqual([vel]);
  });

  it("has nothing to offer for a file without channels", () => {
    expect(streamedVectorChannels(provider([]).provider, [])).toEqual([]);
  });
});
