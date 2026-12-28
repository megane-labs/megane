/**
 * WebSocket-based frame provider for streaming trajectory playback.
 * Fetches the frames the player asks for, and the ones it reaches next (see
 * `ReadAheadFrameProvider`), with the `request_frame` WebSocket command.
 *
 * Designed to work with an external WebSocketClient - does not create
 * its own WebSocket connection. The owning hook (useMeganeWebSocket)
 * feeds received frames via `receiveFrame()` and reports a dropped connection
 * via `connectionLost()`; requests go out through the shared client.
 */

import type { Frame, TrajectoryMeta } from "../types";
import type { WebSocketClient } from "./WebSocketClient";
import { ReadAheadFrameProvider } from "./ReadAheadFrameProvider";

const DEFAULT_CACHE_SIZE = 128;

/** How long playback waits for a server that sends nothing at all. */
const ANSWER_TIMEOUT_MS = 10_000;

export class StreamFrameProvider extends ReadAheadFrameProvider {
  private readonly client: WebSocketClient;

  /**
   * `maxCacheSize` caps the cache in frames; it is capped in bytes too (see
   * `frameCacheCapacity`), so a large system keeps fewer frames.
   */
  constructor(
    client: WebSocketClient,
    meta: TrajectoryMeta,
    maxCacheSize = DEFAULT_CACHE_SIZE,
    maxCacheBytes?: number,
  ) {
    super(meta, { maxCacheSize, maxCacheBytes, answerTimeoutMs: ANSWER_TIMEOUT_MS });
    this.client = client;
    this.getFrame(0);
  }

  /** Called by the owning hook when a frame is received from WebSocket. */
  receiveFrame(frame: Frame): void {
    if (this.inflight.has(frame.frameId)) {
      // The server answers in the order of the requests and leaves out a frame
      // it cannot read, so one asked for before this frame will not come.
      for (const index of this.inflight) {
        if (index === frame.frameId) break;
        this.fail(index);
      }
    }
    this.deliver(frame);
  }

  /** Called by the owning hook when the connection drops: no request is answered any more. */
  connectionLost(): void {
    this.dropRequests();
  }

  protected fetchFrames(indices: number[]): void {
    for (const frame of indices) {
      if (!this.client.send({ type: "request_frame", frame })) this.fail(frame);
    }
  }
}
