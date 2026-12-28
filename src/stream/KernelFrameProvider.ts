/**
 * Frame provider of the Jupyter widget. The Python kernel reads the trajectory
 * and sends the frames the player asks for, and the ones it reaches next (see
 * `ReadAheadFrameProvider`), in custom messages of the widget. It is asked for
 * nothing until the playhead moves: many a viewer in a notebook is never played.
 *
 *   request  { type: "megane:frames", epoch, indices }
 *   answer   { type: "megane:frames", epoch, failed }, one MSG_FRAME per buffer
 *
 * `epoch` is the number of the trajectory (`_trajectory_epoch`), and `failed`
 * lists the frames the kernel could not read. A request may be answered in
 * several messages, and every view of the widget receives them all: what one
 * view asks for is there for the others too. The kernel's side is
 * `MolecularViewer._on_frames_request` in `python/megane/widget.py`.
 */

import type { Frame, TrajectoryMeta } from "../types";
import { frameAtoms } from "../pipeline/distanceBonds";
import { decodeFrame } from "../protocol/protocol";
import { findFrameBonds } from "./frameBonds";
import { ReadAheadFrameProvider } from "./ReadAheadFrameProvider";

const FRAMES_MESSAGE = "megane:frames";

const MAX_CACHED_FRAMES = 128;

/**
 * Most frames on their way at a time, and most bytes of them (but at least two
 * frames): enough to play at full speed from a kernel 100 ms away, and little
 * enough for a jump, which has to wait for them, over a slow connection.
 */
const MAX_REQUESTS = 8;
const MAX_REQUESTED_BYTES = 4 * 1024 * 1024;

/** How long playback waits for a kernel that sends nothing at all. */
const ANSWER_TIMEOUT_MS = 3000;

export class KernelFrameProvider extends ReadAheadFrameProvider {
  private readonly send: (request: unknown) => void;
  private readonly epoch: number;

  /** `send` hands a custom message to the kernel; it throws when it cannot. */
  constructor(send: (request: unknown) => void, epoch: number, meta: TrajectoryMeta) {
    const frames = Math.floor(MAX_REQUESTED_BYTES / (meta.nAtoms * 12));
    const maxRequests = Math.max(2, Math.min(frames, MAX_REQUESTS));
    super(meta, {
      maxCacheSize: MAX_CACHED_FRAMES,
      maxRequests,
      // While one half is on its way, the other half is there to be shown.
      minReadAhead: Math.floor(maxRequests / 2),
      answerTimeoutMs: ANSWER_TIMEOUT_MS,
    });
    this.send = send;
    this.epoch = epoch;
  }

  /** Take in a custom message of the widget, if it brings frames of this trajectory. */
  receive(content: unknown, buffers: MessageBuffer[]): void {
    const { type, epoch, failed } = (content ?? {}) as Partial<FramesAnswer>;
    if (type !== FRAMES_MESSAGE || epoch !== this.epoch) return;
    for (const buffer of buffers) {
      const frame = decodeFrame(ownBuffer(buffer));
      // Another view may have asked for it, and its bonds may take a while.
      this.expect(frame.frameId);
      const search = this.bondSearch && {
        ...this.bondSearch,
        ...frameAtoms(frame, this.bondSearch),
      };
      findFrameBonds(frame.positions, search, () => this.deliver(frame));
    }
    for (const index of failed ?? []) this.fail(index);
  }

  /** Note where the playhead is, when it was not `getFrame` that moved it. */
  playheadAt(index: number): void {
    this.lastIndex = index;
  }

  /** Frame `index` if it is here. Unlike `getFrame`, this does not ask for it. */
  override held(index: number): Frame | null {
    return super.held(index);
  }

  protected fetchFrames(indices: number[]): void {
    try {
      this.send({ type: FRAMES_MESSAGE, epoch: this.epoch, indices });
    } catch {
      // No kernel, or a host without custom messages.
      for (const index of indices) this.fail(index);
    }
  }
}

interface FramesAnswer {
  type: typeof FRAMES_MESSAGE;
  epoch: number;
  failed: number[];
}

/** A buffer of a custom message. JupyterLab hands over DataViews, other hosts also the other types. */
export type MessageBuffer = ArrayBuffer | ArrayBufferView<ArrayBuffer>;

/**
 * The bytes of one buffer of a message, 4-aligned as `decodeFrame` needs them.
 * They are copied out of a larger buffer, which the frame would otherwise keep
 * in memory as a whole.
 */
function ownBuffer(data: MessageBuffer): ArrayBuffer {
  if (!ArrayBuffer.isView(data)) return data;
  const { buffer, byteOffset, byteLength } = data;
  if (byteLength === buffer.byteLength) return buffer;
  return buffer.slice(byteOffset, byteOffset + byteLength);
}
