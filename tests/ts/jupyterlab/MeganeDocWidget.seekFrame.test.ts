import { describe, it, expect, vi } from "vitest";

// Mock all heavy dependencies so MeganeDocWidget.tsx can be imported without
// a real JupyterLab runtime or WASM build.
vi.mock("@megane/components/MeganeViewer", () => ({ MeganeViewer: vi.fn(() => null) }));
vi.mock("@megane/hooks/useMeganeLocal", () => ({ useMeganeLocal: vi.fn(() => ({})) }));
vi.mock("@megane/tour/useTour", () => ({ useTour: vi.fn() }));
vi.mock("@megane/components/ThemeSync", () => ({ ThemeSync: vi.fn(() => null) }));
vi.mock("@megane/styles/megane.css", () => ({}));
vi.mock("../../../jupyterlab-megane/src/wasmLoader", () => ({ ensureWasmUrl: vi.fn() }));
vi.mock("../../../jupyterlab-megane/src/filetypes", () => ({
  STRUCTURE_FILETYPES_BINARY: [],
}));
vi.mock("../../../jupyterlab-megane/src/frameSubscription", () => {
  const factory = () => {
    const listeners = new Set<(value: unknown) => void>();
    return {
      subscribe(cb: (value: unknown) => void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      emit(value: unknown) {
        for (const cb of listeners) cb(value);
      },
    };
  };
  return { createFrameSubscription: factory, createSubscription: factory };
});

import { MeganeReactView } from "../../../jupyterlab-megane/src/MeganeDocWidget";
import type { TabStores } from "../../../jupyterlab-megane/src/tabStores";

function makeContext() {
  return {
    path: "/test.pdb",
    model: { toString: () => "" },
    ready: Promise.resolve(),
    contentsModel: null,
  } as Parameters<typeof MeganeReactView>[0];
}

describe("MeganeReactView.seekFrame", () => {
  it("seeks the player of its own tab", () => {
    const view = new MeganeReactView(makeContext());
    const { playback } = (view as unknown as { tab: TabStores }).tab.stores;
    const getFrame = vi.fn(() => null);
    playback.getState().setProvider({
      kind: "memory",
      meta: { nFrames: 10_000, timestepPs: 1, nAtoms: 1 },
      getFrame,
    } as never);
    for (const index of [42, 9999, 0]) {
      view.seekFrame(index);
      expect(getFrame).toHaveBeenLastCalledWith(index);
      expect(playback.getState().currentFrame).toBe(index);
    }
  });
});

describe("MeganeReactView.subscribeSelectionChange / subscribeMeasurementChange", () => {
  it("forwards selection state to subscribers when the viewer reports a change", () => {
    const view = new MeganeReactView(makeContext()) as unknown as {
      subscribeSelectionChange: (cb: (s: { atoms: number[] }) => void) => () => void;
      _handleSelectionChange: (s: { atoms: number[] }) => void;
    };
    const received: Array<{ atoms: number[] }> = [];
    view.subscribeSelectionChange((s) => received.push(s));
    view._handleSelectionChange({ atoms: [1, 2, 3] });
    expect(received).toEqual([{ atoms: [1, 2, 3] }]);
  });

  it("forwards measurement (and null) to subscribers", () => {
    const view = new MeganeReactView(makeContext()) as unknown as {
      subscribeMeasurementChange: (cb: (m: { label: string } | null) => void) => () => void;
      _handleMeasurementChange: (m: { label: string } | null) => void;
    };
    const received: Array<{ label: string } | null> = [];
    view.subscribeMeasurementChange((m) => received.push(m));
    view._handleMeasurementChange({ label: "1.23 Å" });
    view._handleMeasurementChange(null);
    expect(received).toEqual([{ label: "1.23 Å" }, null]);
  });

  it("render() wires the new selection/measurement handlers onto DocBody", () => {
    const view = new MeganeReactView(makeContext()) as unknown as {
      render: () => {
        props: { children: { props: { children: { props: Record<string, unknown> } } } };
      };
    };
    // render() wraps DocBody in an <ErrorBoundary> and a <MeganeProvider>; the
    // DocBody element (with the wired callbacks) is the provider's single child.
    const docBody = view.render().props.children.props.children;
    expect(typeof docBody.props.onSelectionChange).toBe("function");
    expect(typeof docBody.props.onMeasurementChange).toBe("function");
  });

  it("returns an unsubscribe function from subscribeSelectionChange", () => {
    const view = new MeganeReactView(makeContext()) as unknown as {
      subscribeSelectionChange: (cb: (s: { atoms: number[] }) => void) => () => void;
      _handleSelectionChange: (s: { atoms: number[] }) => void;
    };
    const received: Array<{ atoms: number[] }> = [];
    const unsub = view.subscribeSelectionChange((s) => received.push(s));
    view._handleSelectionChange({ atoms: [42] });
    unsub();
    view._handleSelectionChange({ atoms: [99] });
    expect(received).toEqual([{ atoms: [42] }]);
  });
});
