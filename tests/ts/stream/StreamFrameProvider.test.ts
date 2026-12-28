import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamFrameProvider } from "@/stream/StreamFrameProvider";
import type { WebSocketClient } from "@/stream/WebSocketClient";
import type { Frame, TrajectoryMeta } from "@/types";

function makeFrame(id: number, nAtoms = 2): Frame {
  return {
    frameId: id,
    nAtoms,
    positions: new Float32Array(nAtoms * 3),
  };
}

const META: TrajectoryMeta = { nFrames: 100, timestepPs: 1, nAtoms: 2 };

describe("StreamFrameProvider", () => {
  const send = vi.fn((_command: Record<string, unknown>) => true);
  const client = { send } as unknown as WebSocketClient;
  /** The frames requested from the server since the last call. */
  const requested = () => send.mock.calls.splice(0).map(([command]) => command.frame);

  beforeEach(() => {
    send.mockReset().mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("kind is 'stream' and meta matches the constructor argument", () => {
    const provider = new StreamFrameProvider(client, META);
    expect(provider.kind).toBe("stream");
    expect(provider.meta).toEqual(META);
  });

  it("requests the first frames at construction, and then the ones playback comes to", () => {
    const provider = new StreamFrameProvider(client, META);
    expect(send).toHaveBeenNthCalledWith(1, { type: "request_frame", frame: 0 });
    expect(requested()).toEqual(Array.from({ length: 17 }, (_, i) => i));
    provider.receiveFrame(makeFrame(0));
    expect(provider.getFrame(1)).toBeNull();
    expect(requested()).toEqual([17]);
  });

  it("caches a received frame, hands it to onFrameReady, and does not request it again", () => {
    const provider = new StreamFrameProvider(client, META);
    const onReady = vi.fn();
    provider.onFrameReady(onReady);
    requested();

    const frame = makeFrame(0);
    provider.receiveFrame(frame);
    expect(onReady).toHaveBeenCalledExactlyOnceWith(frame);
    expect(provider.getFrame(0)).toBe(frame);
    expect(requested()).toEqual([]);
  });

  it("caps the cache in frames and in bytes", () => {
    // 2 atoms = 24 bytes a frame: a 50-byte budget holds 2 of the 128 frames.
    for (const provider of [
      new StreamFrameProvider(client, META, 2),
      new StreamFrameProvider(client, META, 128, 50),
    ]) {
      for (const id of [0, 1, 2]) provider.receiveFrame(makeFrame(id));
      expect(provider.heldBytes()).toBe(2 * 24);
      expect(provider.getFrame(2)?.frameId).toBe(2);
      expect(provider.getFrame(0)).toBeNull();
    }
  });

  it("does not wait for a frame it could not send the request for, and tries again", () => {
    send.mockReturnValue(false);
    const provider = new StreamFrameProvider(client, META);
    expect(provider.getFrame(0)).toBeNull();
    expect(provider.pending(0)).toBe(false);
    requested();
    send.mockReturnValue(true);
    provider.getFrame(0);
    expect(requested()).toContain(0);
  });

  it("does not wait for a frame the server left out: it answers in order", () => {
    const provider = new StreamFrameProvider(client, META);
    provider.receiveFrame(makeFrame(0));
    expect(provider.pending(1)).toBe(true);
    provider.receiveFrame(makeFrame(2));
    expect(provider.pending(1)).toBe(false);
    expect(provider.pending(3)).toBe(true);
    // A frame that was not asked for says nothing about the others.
    provider.receiveFrame(makeFrame(50));
    expect(provider.pending(3)).toBe(true);
  });

  it("does not wait for the requests of a lost connection", () => {
    const provider = new StreamFrameProvider(client, META);
    expect(provider.pending(5)).toBe(true);
    provider.connectionLost();
    expect(provider.pending(5)).toBe(false);
  });

  it("stops waiting for a server that has sent nothing for 10 seconds", () => {
    vi.useFakeTimers();
    const provider = new StreamFrameProvider(client, META);
    vi.advanceTimersByTime(9_900);
    provider.getFrame(0);
    expect(provider.pending(0)).toBe(true);
    vi.advanceTimersByTime(200);
    provider.getFrame(0);
    expect(provider.pending(0)).toBe(false);
  });
});
