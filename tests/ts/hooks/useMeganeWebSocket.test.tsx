import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MSG_METADATA } from "@/protocol/protocol";
import { makeSnapshotBuffer } from "../protocol/snapshotMessage";
import { frameMessage } from "../protocol/trajectoryMessage";

/** The client the hook made last, with the callbacks it passed in. */
const socket = vi.hoisted(() => ({
  send: vi.fn(),
  disconnect: vi.fn(),
  onMessage: (_data: ArrayBuffer) => {},
  onStatus: (_connected: boolean) => {},
}));

vi.mock("@/stream/WebSocketClient", () => ({
  WebSocketClient: class {
    send = socket.send;
    connect = vi.fn();
    disconnect = socket.disconnect;
    constructor(
      _url: string,
      onMessage: typeof socket.onMessage,
      onStatus: typeof socket.onStatus,
    ) {
      Object.assign(socket, { onMessage, onStatus });
    }
  },
}));

import { useMeganeWebSocket } from "@/hooks/useMeganeWebSocket";
import { MeganeProvider } from "@/stores/MeganeProvider";
import { createMeganeStores, type MeganeStores } from "@/stores/meganeStores";

const SNAPSHOT = makeSnapshotBuffer({
  nAtoms: 2,
  nBonds: 0,
  positions: [0, 0, 0, 1, 0, 0],
  elements: [8, 1],
  bonds: [],
});

function metadata(nFrames: number): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(20));
  view.setUint32(0, 0x4e47454d, true); // "MEGN" little-endian
  view.setUint8(4, MSG_METADATA);
  view.setUint32(8, nFrames, true);
  view.setFloat32(12, 1, true);
  view.setUint32(16, 2, true);
  return view.buffer;
}

const frame = (id: number) => frameMessage(id, [id, 0, 0, 1, 0, 0]).buffer as ArrayBuffer;

describe("useMeganeWebSocket", () => {
  let stores: MeganeStores;
  let renders: number;

  function mount() {
    renders = 0;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MeganeProvider stores={stores}>{children}</MeganeProvider>
    );
    return renderHook(
      () => {
        renders++;
        return useMeganeWebSocket("ws://server/ws");
      },
      { wrapper },
    );
  }

  const receive = (...messages: ArrayBuffer[]) => act(() => messages.forEach(socket.onMessage));
  const requested = () => socket.send.mock.calls.splice(0).map(([command]) => command.frame);

  beforeEach(() => {
    socket.send.mockReset().mockReturnValue(true);
    socket.disconnect.mockReset();
    stores = createMeganeStores();
  });

  describe("with a streaming node", () => {
    let nodeId: string;
    const provider = () =>
      stores.pipeline.getState().nodeStreamingData[nodeId]?.streamProvider ?? null;

    beforeEach(() => {
      nodeId = stores.pipeline.getState().addNode("streaming");
    });

    it("gives it the snapshot and a provider that requests the first frames", () => {
      const { result } = mount();
      receive(SNAPSHOT);
      expect(provider()).toBeNull();
      receive(metadata(3));
      expect(provider()?.meta.nFrames).toBe(3);
      expect(requested()).toEqual([0, 1, 2]);
      expect(result.current.snapshot?.nAtoms).toBe(2);
      expect(result.current.meta?.nFrames).toBe(3);
    });

    it("hands received frames to the provider without rendering", () => {
      mount();
      receive(SNAPSHOT, metadata(3));
      const before = renders;
      receive(frame(0), frame(1));
      expect(provider()?.getFrame(1)?.positions[0]).toBe(1);
      expect(renders).toBe(before);
    });

    it("drops the frames and requests of the last trajectory when another one is served", () => {
      mount();
      receive(SNAPSHOT, metadata(3), frame(0));
      const last = provider();
      requested();
      receive(SNAPSHOT, metadata(5));
      expect(provider()).not.toBe(last);
      expect(requested()).toEqual([0, 1, 2, 3, 4]);
      expect(provider()?.getFrame(0)).toBeNull();
      receive(frame(0));
      expect(provider()?.getFrame(0)?.frameId).toBe(0);
    });

    it("does not leave playback waiting when the connection drops", () => {
      const { result } = mount();
      act(() => socket.onStatus(true));
      receive(SNAPSHOT, metadata(3));
      expect(provider()?.pending?.(1)).toBe(true);
      act(() => socket.onStatus(false));
      expect(provider()?.pending?.(1)).toBe(false);
      expect(result.current.connected).toBe(false);
    });

    it("takes the node's data back when it unmounts", () => {
      const { unmount } = mount();
      receive(SNAPSHOT, metadata(3), frame(0));
      const last = provider();
      unmount();
      expect(socket.disconnect).toHaveBeenCalledTimes(1);
      expect(provider()).toBeNull();
      expect(last?.heldBytes?.()).toBe(0);
    });
  });

  it("requests no frames when the pipeline has no streaming node", () => {
    const { result } = mount();
    receive(SNAPSHOT, metadata(3), frame(0));
    act(() => socket.onStatus(false));
    expect(result.current.meta?.nFrames).toBe(3);
    expect(requested()).toEqual([]);
  });
});
