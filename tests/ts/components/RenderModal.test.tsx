import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import * as React from "react";

// Mock exporters before importing the component
vi.mock("three/examples/jsm/exporters/GLTFExporter.js", () => ({
  GLTFExporter: class {
    parseAsync() {
      return Promise.resolve(new ArrayBuffer(8));
    }
  },
}));

vi.mock("three/examples/jsm/exporters/OBJExporter.js", () => ({
  OBJExporter: class {
    parse() {
      return "# OBJ\n";
    }
  },
}));

// Mock gif.js dynamic import used by captureGif
vi.mock("gif.js", () => ({ default: class {} }));

// Real implementations except downloadBlob; a test can replace the captures, to
// hold an export open (`exporting === true`) and assert what Escape does then,
// or to seek as an animation export does.
vi.mock("@/renderer/RenderCapture", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/RenderCapture")>();
  return {
    ...actual,
    captureSnapshot: vi.fn(actual.captureSnapshot),
    captureGif: vi.fn(actual.captureGif),
    downloadBlob: vi.fn(),
  };
});

import {
  RenderModal,
  RESOLUTION_PRESETS,
  STUDIO_SAMPLE_OPTIONS,
  defaultResolutionFor,
} from "@/components/RenderModal";
import { captureGif, captureSnapshot, DEFAULT_STUDIO_SAMPLES } from "@/renderer/RenderCapture";
import { STUDIO_STYLES } from "@/renderer/studio/presets";
import type { MoleculeRenderer } from "@/renderer/MoleculeRenderer";
import { usePlaybackStore } from "@/stores/usePlaybackStore";
import type { FrameProvider } from "@/pipeline/types";
import type { Frame } from "@/types";

function makeCanvas(w = 800, h = 600): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  // clientWidth/clientHeight are read-only in jsdom; use defineProperty to override.
  Object.defineProperty(canvas, "clientWidth", { value: w, configurable: true });
  Object.defineProperty(canvas, "clientHeight", { value: h, configurable: true });
  return canvas;
}

function makeRendererRef(
  overrides?: Partial<MoleculeRenderer>,
): React.RefObject<MoleculeRenderer | null> {
  const renderer: Partial<MoleculeRenderer> = {
    getScene: vi.fn().mockReturnValue({ background: null }),
    getRenderer: vi.fn().mockReturnValue({
      getClearAlpha: () => 1,
      getClearColor: (target: { set: (hex: number) => unknown }) => target.set(0xffffff),
      setClearColor: vi.fn(),
    }),
    getCanvas: vi.fn().mockReturnValue(makeCanvas()),
    getLabelOverlay: vi.fn().mockReturnValue(null),
    resizeForCapture: vi.fn().mockReturnValue(() => undefined),
    renderSingleFrame: vi.fn(),
    ...overrides,
  };
  return { current: renderer as MoleculeRenderer };
}

afterEach(() => {
  cleanup();
});

describe("RenderModal", () => {
  it("renders nothing when open=false", () => {
    render(
      <RenderModal
        open={false}
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    expect(screen.queryByTestId("render-modal")).toBeNull();
  });

  it("renders the modal when open=true", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    expect(screen.getByTestId("render-modal")).toBeTruthy();
  });

  // The modal has to claim Escape, otherwise it falls through to
  // MeganeViewer's window listener and wipes the selection behind the modal.
  it("closes on Escape and marks the event handled", () => {
    const onClose = vi.fn();
    render(
      <RenderModal
        open
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );

    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(ev);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  // Mid-export Escape must still be swallowed — otherwise it falls through to
  // MeganeViewer and clears the selection behind a modal that stays open.
  it("swallows Escape without closing while an export is running", async () => {
    const onClose = vi.fn();
    // Never resolves: the modal stays in its exporting state.
    vi.mocked(captureSnapshot).mockReturnValue(new Promise(() => {}) as never);

    render(
      <RenderModal
        open
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("render-modal-export"));
    await waitFor(() =>
      expect((screen.getByTestId("render-modal-export") as HTMLButtonElement).disabled).toBe(true),
    );

    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores keys other than Escape", () => {
    const onClose = vi.fn();
    render(
      <RenderModal
        open
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not listen for Escape while closed", () => {
    const onClose = vi.fn();
    render(
      <RenderModal
        open={false}
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );

    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(ev);
    expect(onClose).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });

  it("shows PNG, EPS and SVG format buttons in snapshot mode", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    expect(screen.getByText("PNG")).toBeTruthy();
    expect(screen.getByText("EPS")).toBeTruthy();
    expect(screen.getByText("SVG")).toBeTruthy();
  });

  it("shows glTF and OBJ format buttons in snapshot mode", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    expect(screen.getByText("glTF")).toBeTruthy();
    expect(screen.getByText("OBJ")).toBeTruthy();
  });

  it("hides resolution controls when glTF format is selected", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("glTF"));
    expect(screen.queryByText("Resolution")).toBeNull();
  });

  it("hides resolution controls when OBJ format is selected", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("OBJ"));
    expect(screen.queryByText("Resolution")).toBeNull();
  });

  it("shows resolution controls for PNG format (default)", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    expect(screen.getByText("Resolution")).toBeTruthy();
  });

  it("shows 'Export glTF (.glb)' on the button when glTF is selected", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("glTF"));
    expect(screen.getByText("Export glTF (.glb)")).toBeTruthy();
  });

  it("shows 'Export OBJ' on the button when OBJ is selected", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("OBJ"));
    expect(screen.getByText("Export OBJ")).toBeTruthy();
  });

  it("shows resolution controls for SVG format", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("SVG"));
    expect(screen.getByText("Resolution")).toBeTruthy();
  });

  it("shows 'Export SVG' on the button when SVG is selected", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("SVG"));
    expect(screen.getByText("Export SVG")).toBeTruthy();
  });

  it("calls onClose when the backdrop is clicked", () => {
    const onClose = vi.fn();
    render(
      <RenderModal
        open
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("render-modal-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not call onClose when the modal panel itself is clicked", () => {
    const onClose = vi.fn();
    render(
      <RenderModal
        open
        onClose={onClose}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("render-modal"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("restores PNG resolution controls after switching from glTF back to PNG", () => {
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={1}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByText("glTF"));
    expect(screen.queryByText("Resolution")).toBeNull();
    fireEvent.click(screen.getByText("PNG"));
    expect(screen.getByText("Resolution")).toBeTruthy();
  });
});

// The GIF export E2E (tests/e2e/lib/render-modal.ts, guarding issues #497 and
// #599) drives the modal entirely through these testids. Renaming one would
// otherwise surface as a Playwright timeout in the VSCode project — which needs
// code-server and only runs locally — so pin the contract here instead.
describe("RenderModal: animation export testids", () => {
  function renderTrajectoryModal() {
    return render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={5}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
  }

  it("marks the active tab and format so E2E can await the switch", () => {
    renderTrajectoryModal();

    const snapshotTab = screen.getByTestId("render-modal-tab-snapshot");
    const animationTab = screen.getByTestId("render-modal-tab-animation");
    expect(snapshotTab.getAttribute("data-active")).toBe("true");
    expect(animationTab.getAttribute("data-active")).toBe("false");

    fireEvent.click(animationTab);

    expect(screen.getByTestId("render-modal-tab-animation").getAttribute("data-active")).toBe(
      "true",
    );
    // GIF is the default animation format, and the E2E relies on that default.
    expect(screen.getByTestId("render-modal-format-gif").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("render-modal-format-mp4").getAttribute("data-active")).toBe("false");
  });

  it("exposes the resolution and frame-range inputs the GIF export drives", () => {
    renderTrajectoryModal();
    fireEvent.click(screen.getByTestId("render-modal-tab-animation"));

    const width = screen.getByTestId("render-modal-width") as HTMLInputElement;
    fireEvent.change(width, { target: { value: "160" } });
    expect((screen.getByTestId("render-modal-width") as HTMLInputElement).value).toBe("160");
    // Aspect stays locked by default, so height follows the 4:3 default
    // (1024×768) picked for the 800×600 canvas.
    expect((screen.getByTestId("render-modal-height") as HTMLInputElement).value).toBe("120");

    const endFrame = screen.getByTestId("render-modal-end-frame") as HTMLInputElement;
    expect(endFrame.value).toBe("4");
    fireEvent.change(endFrame, { target: { value: "1" } });
    expect((screen.getByTestId("render-modal-end-frame") as HTMLInputElement).value).toBe("1");
    expect((screen.getByTestId("render-modal-start-frame") as HTMLInputElement).value).toBe("0");
  });

  it("keeps the snapshot format testids addressable", () => {
    renderTrajectoryModal();
    for (const fmt of ["png", "eps", "svg", "gltf", "obj"]) {
      expect(screen.getByTestId(`render-modal-format-${fmt}`)).toBeTruthy();
    }
  });
});

describe("RenderModal: after an animation export", () => {
  /** Export a GIF from frame 3 of 5 and return the frames the modal seeked to. */
  async function seeksOfExport(currentFrame?: number) {
    vi.mocked(captureGif).mockImplementationOnce(async (_renderer, { seekFrame }) => {
      seekFrame(0);
      seekFrame(1);
      return new Blob();
    });
    usePlaybackStore.setState({ currentFrame: 3 });
    const seeks: number[] = [];
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={5}
        currentFrame={currentFrame}
        onSeek={(frame) => {
          seeks.push(frame);
          usePlaybackStore.setState({ currentFrame: frame });
        }}
      />,
    );
    fireEvent.click(screen.getByTestId("render-modal-tab-animation"));
    const button = screen.getByTestId("render-modal-export") as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    return seeks;
  }

  it("goes back to the frame that was shown before it", async () => {
    expect(await seeksOfExport()).toEqual([0, 1, 3]);
  });

  it("goes back to the frame its host gives", async () => {
    expect(await seeksOfExport(2)).toEqual([0, 1, 2]);
  });
});

describe("RenderModal: an animation export of frames that take time to come", () => {
  it("waits for the ones on their way, and not for the ones that will not come", async () => {
    const held = new Map<number, Frame>();
    const pending = new Set([1]);
    const provider = {
      kind: "stream",
      meta: { nFrames: 4, timestepPs: 0, nAtoms: 1 },
      getFrame: (index: number) => held.get(index) ?? null,
      pending: (index: number) => pending.has(index),
    } satisfies FrameProvider;
    held.set(0, { frameId: 0, nAtoms: 1, positions: new Float32Array(3) });
    const answers: boolean[] = [];
    vi.mocked(captureGif).mockImplementationOnce(async (_renderer, { framePending }) => {
      const ask = (index: number) => answers.push(framePending!(index));
      [0, 1, 2].forEach(ask);
      held.set(1, { frameId: 1, nAtoms: 1, positions: new Float32Array(3) });
      ask(1);
      usePlaybackStore.setState({ provider: null });
      ask(1);
      return new Blob();
    });
    usePlaybackStore.setState({ provider });
    render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={4}
        onSeek={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("render-modal-tab-animation"));
    const button = screen.getByTestId("render-modal-export") as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(answers).toEqual([false, true, false, false, false]);
  });
});

describe("RenderModal: animation tab availability", () => {
  function renderModal(totalFrames: number) {
    return render(
      <RenderModal
        open
        onClose={() => {}}
        rendererRef={makeRendererRef()}
        totalFrames={totalFrames}
        currentFrame={0}
        onSeek={() => {}}
      />,
    );
  }

  it("disables the Animation tab and explains why for a single-frame structure", () => {
    renderModal(1);

    const animationTab = screen.getByTestId("render-modal-tab-animation") as HTMLButtonElement;
    expect(animationTab.disabled).toBe(true);
    expect(animationTab.getAttribute("aria-disabled")).toBe("true");
    expect(animationTab.title).toMatch(/only 1 frame/);
    expect(screen.getByTestId("render-modal-animation-hint").textContent).toMatch(
      /Load a trajectory \(2\+ frames\)/,
    );

    fireEvent.click(animationTab);
    expect(animationTab.getAttribute("data-active")).toBe("false");
  });

  it("enables the Animation tab without a hint when a trajectory is loaded", () => {
    renderModal(5);

    const animationTab = screen.getByTestId("render-modal-tab-animation") as HTMLButtonElement;
    expect(animationTab.disabled).toBe(false);
    expect(animationTab.title).toBe("");
    expect(screen.queryByTestId("render-modal-animation-hint")).toBeNull();
  });

  describe("default resolution", () => {
    function openWithCanvas(w: number, h: number) {
      cleanup();
      render(
        <RenderModal
          open
          onClose={() => {}}
          rendererRef={makeRendererRef({ getCanvas: vi.fn().mockReturnValue(makeCanvas(w, h)) })}
          totalFrames={1}
          currentFrame={0}
          onSeek={() => {}}
        />,
      );
      return {
        width: (screen.getByTestId("render-modal-width") as HTMLInputElement).value,
        height: (screen.getByTestId("render-modal-height") as HTMLInputElement).value,
        preset: (screen.getByTestId("render-modal-preset") as HTMLSelectElement).value,
      };
    }

    it("uses a standard resolution instead of the raw viewport size", () => {
      expect(openWithCanvas(1451, 1151)).toEqual({
        width: "1024",
        height: "768",
        preset: "1024x768",
      });
    });

    it("matches the viewport aspect ratio", () => {
      expect(openWithCanvas(1600, 900)).toMatchObject({ width: "1280", height: "720" });
      expect(openWithCanvas(2560, 1000)).toMatchObject({ width: "1280", height: "720" });
      expect(openWithCanvas(700, 700)).toMatchObject({ width: "1024", height: "1024" });
      expect(openWithCanvas(600, 820)).toMatchObject({ width: "768", height: "1024" });
      expect(openWithCanvas(400, 900)).toMatchObject({ width: "720", height: "1280" });
    });

    it("falls back to HD for a zero-sized canvas", () => {
      expect(defaultResolutionFor(0, 0)).toEqual(RESOLUTION_PRESETS[0]);
      expect(defaultResolutionFor(800, 0)).toEqual(RESOLUTION_PRESETS[0]);
    });

    it("applies a preset and re-locks the aspect to it", () => {
      openWithCanvas(800, 600);
      fireEvent.change(screen.getByTestId("render-modal-preset"), {
        target: { value: "1920x1080" },
      });
      expect((screen.getByTestId("render-modal-width") as HTMLInputElement).value).toBe("1920");
      expect((screen.getByTestId("render-modal-height") as HTMLInputElement).value).toBe("1080");

      fireEvent.change(screen.getByTestId("render-modal-width"), { target: { value: "640" } });
      expect((screen.getByTestId("render-modal-height") as HTMLInputElement).value).toBe("360");
      expect((screen.getByTestId("render-modal-preset") as HTMLSelectElement).value).toBe("custom");
    });

    it("ignores an unknown preset value", () => {
      openWithCanvas(800, 600);
      fireEvent.change(screen.getByTestId("render-modal-preset"), { target: { value: "custom" } });
      expect((screen.getByTestId("render-modal-width") as HTMLInputElement).value).toBe("1024");
      expect((screen.getByTestId("render-modal-height") as HTMLInputElement).value).toBe("768");
    });
  });

  describe("publication quality", () => {
    function open() {
      render(
        <RenderModal
          open
          onClose={() => {}}
          rendererRef={makeRendererRef()}
          totalFrames={1}
          currentFrame={0}
          onSeek={() => {}}
        />,
      );
    }

    it("offers Standard and Publication for raster snapshots, and only there", () => {
      open();
      expect(screen.getByTestId("render-modal-quality-standard")).toBeTruthy();
      expect(screen.getByTestId("render-modal-quality-publication")).toBeTruthy();
      // The studio controls appear once Publication is picked.
      expect(screen.queryByTestId("render-modal-studio-style")).toBeNull();
      fireEvent.click(screen.getByTestId("render-modal-quality-publication"));
      expect(screen.getByTestId("render-modal-studio-style")).toBeTruthy();
      expect(screen.getByTestId("render-modal-studio-samples")).toBeTruthy();
      // A 3D export has no quality.
      fireEvent.click(screen.getByTestId("render-modal-format-gltf"));
      expect(screen.queryByTestId("render-modal-quality-standard")).toBeNull();
    });

    it("lists every lighting style and sample count", () => {
      open();
      fireEvent.click(screen.getByTestId("render-modal-quality-publication"));
      const style = screen.getByTestId("render-modal-studio-style") as HTMLSelectElement;
      expect([...style.options].map((o) => o.value)).toEqual([...STUDIO_STYLES]);
      const samples = screen.getByTestId("render-modal-studio-samples") as HTMLSelectElement;
      expect([...samples.options].map((o) => Number(o.value))).toEqual(
        STUDIO_SAMPLE_OPTIONS.map((o) => o.samples),
      );
      expect(samples.value).toBe(String(DEFAULT_STUDIO_SAMPLES));
    });

    it("passes the quality, style and samples to the snapshot export", async () => {
      vi.mocked(captureSnapshot).mockResolvedValueOnce(new Blob(["x"], { type: "image/png" }));
      open();
      fireEvent.click(screen.getByTestId("render-modal-quality-publication"));
      fireEvent.change(screen.getByTestId("render-modal-studio-style"), {
        target: { value: "dramatic" },
      });
      fireEvent.change(screen.getByTestId("render-modal-studio-samples"), {
        target: { value: "1024" },
      });
      fireEvent.click(screen.getByTestId("render-modal-export"));
      await waitFor(() => expect(captureSnapshot).toHaveBeenCalled());
      expect(vi.mocked(captureSnapshot).mock.lastCall![1]).toMatchObject({
        quality: "publication",
        studio: { samples: 1024, style: "dramatic" },
        onProgress: expect.any(Function),
      });
    });

    it("exports standard quality by default", async () => {
      vi.mocked(captureSnapshot).mockResolvedValueOnce(new Blob(["x"], { type: "image/png" }));
      open();
      fireEvent.click(screen.getByTestId("render-modal-export"));
      await waitFor(() => expect(captureSnapshot).toHaveBeenCalled());
      expect(vi.mocked(captureSnapshot).mock.lastCall![1]).toMatchObject({ quality: "standard" });
    });
  });
});
