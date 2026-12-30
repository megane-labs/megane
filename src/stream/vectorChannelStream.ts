/**
 * Per-atom vector channels (velocities, forces, momenta) of a file whose
 * frames are decoded on demand. Each decoded frame carries its own
 * (`Frame.vectors`), so the page holds vectors for exactly the frames the
 * provider's cache holds, and a frame decoded again brings them back.
 */

import type { VectorChannel, VectorFrame } from "../types";
import type { FrameProvider } from "../pipeline/types";

const NOT_DECODED = new Float32Array(0);

/** Channel number `channel` of one frame, read from the provider's frame when asked for. */
class StreamedVectorFrame implements VectorFrame {
  constructor(
    readonly frame: number,
    private readonly provider: FrameProvider,
    private readonly channel: number,
  ) {}

  /**
   * Asking for a frame that is not decoded has the provider decode it, as for
   * its positions; it is announced through `onFrameReady` when it is there.
   */
  get vectors(): Float32Array {
    const stride = this.provider.meta.nAtoms * 3;
    const all = this.provider.getFrame(this.frame)?.vectors;
    return all?.subarray(this.channel * stride, (this.channel + 1) * stride) ?? NOT_DECODED;
  }
}

/**
 * The channels to offer to the load_vector node for the file `provider`
 * streams: `names`, which every decoded frame carries in this order, one entry
 * per trajectory frame as an eager parse gives them. `seed` holds the channels
 * of a structure's frame 0, which is not decoded through the provider; one the
 * other frames do not carry stays as it is (an extXYZ property only frame 0
 * declares).
 */
export function streamedVectorChannels(
  provider: FrameProvider,
  names: readonly string[],
  seed: readonly VectorChannel[] = [],
): VectorChannel[] {
  const streamed = names.map((name, channel) => {
    const frames: VectorFrame[] = Array.from(
      { length: provider.meta.nFrames },
      (_, frame) => new StreamedVectorFrame(frame, provider, channel),
    );
    const frame0 = seed.find((c) => c.name === name)?.frames[0];
    if (frame0) frames[0] = frame0;
    return { name, frames };
  });
  return [...streamed, ...seed.filter((c) => !names.includes(c.name))];
}
