import { describe, it, expect, vi } from "vitest";

// Mock the heavy dependencies so MeganePipelineDocWidget.tsx imports without a
// JupyterLab runtime or a WASM build.
vi.mock("@megane/components/MeganeViewer", () => ({ MeganeViewer: vi.fn(() => null) }));
vi.mock("@megane/tour/useTour", () => ({ useTour: vi.fn() }));
vi.mock("@megane/styles/megane.css", () => ({}));
vi.mock("@megane/parsers/structure", () => ({ prewarmParseWorker: vi.fn() }));
vi.mock("../../../jupyterlab-megane/src/wasmLoader", () => ({ ensureWasmUrl: vi.fn() }));

import { MeganePipelineReactView } from "../../../jupyterlab-megane/src/MeganePipelineDocWidget";

type Element<Props> = { props: Props };
type DocBodyElement = Element<{
  onFrameChange: (frame: number) => void;
  onSelectionChange: (selection: { atoms: number[] }) => void;
  onMeasurementChange: (measurement: unknown) => void;
}>;
type Boundary = Element<{ children: Element<{ children: DocBodyElement }> }>;

function makeView(): MeganePipelineReactView {
  const context = {
    path: "/pipe.megane.json",
    model: { toString: () => "" },
    ready: Promise.resolve(),
  };
  return new MeganePipelineReactView(context as never, {} as never, (async () => {}) as never);
}

/** The DocBody element the view renders, whose callbacks feed the subscriptions. */
function docBody(view: MeganePipelineReactView) {
  const rendered = (view as unknown as { render(): Boundary }).render();
  return rendered.props.children.props.children.props;
}

describe("MeganePipelineReactView events", () => {
  it("reports the viewer's frame, selection and measurement to subscribers", () => {
    const view = makeView();
    const frames: number[] = [];
    const selections: unknown[] = [];
    const measurements: unknown[] = [];
    const unsubscribe = view.subscribeFrameChange((f) => frames.push(f));
    view.subscribeSelectionChange((s) => selections.push(s));
    view.subscribeMeasurementChange((m) => measurements.push(m));

    const body = docBody(view);
    body.onFrameChange(4);
    body.onSelectionChange({ atoms: [1, 2] });
    body.onMeasurementChange(null);
    expect(frames).toEqual([4]);
    expect(selections).toEqual([{ atoms: [1, 2] }]);
    expect(measurements).toEqual([null]);

    unsubscribe();
    body.onFrameChange(5);
    expect(frames).toEqual([4]);
  });
});
