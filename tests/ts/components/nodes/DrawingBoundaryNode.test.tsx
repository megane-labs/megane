import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DrawingBoundaryNode } from "@/components/nodes/DrawingBoundaryNode";
import { usePipelineStore } from "@/pipeline/store";
import { defaultParams } from "@/pipeline/types";

vi.mock("@xyflow/react", () => import("./_xyflowMock"));

function props() {
  return {
    id: "boundary",
    type: "drawing_boundary",
    data: { params: defaultParams("drawing_boundary"), enabled: true },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("DrawingBoundaryNode", () => {
  beforeEach(() => cleanup());

  it("exposes independent fractional min/max controls for a, b, and c", () => {
    render(<DrawingBoundaryNode {...props()} />);
    expect(screen.getByLabelText("a minimum")).toHaveValue(0);
    expect(screen.getByLabelText("a maximum")).toHaveValue(1);
    expect(screen.getByLabelText("b minimum")).toHaveValue(0);
    expect(screen.getByLabelText("c maximum")).toHaveValue(1);
  });

  it("updates an arbitrary bound", () => {
    const updateNodeParams = vi.fn();
    usePipelineStore.setState({ updateNodeParams });
    render(<DrawingBoundaryNode {...props()} />);
    fireEvent.change(screen.getByLabelText("a minimum"), { target: { value: "-0.2" } });
    expect(updateNodeParams).toHaveBeenCalledWith("boundary", { xMin: -0.2 });
  });

  it("shows the default boundary tolerance in ångström", () => {
    render(<DrawingBoundaryNode {...props()} />);
    expect(screen.getByTestId("drawing-boundary-tolerance")).toHaveValue(0.01);
  });

  it("updates the tolerance and ignores negative or blank values", () => {
    const updateNodeParams = vi.fn();
    usePipelineStore.setState({ updateNodeParams });
    render(<DrawingBoundaryNode {...props()} />);
    const input = screen.getByTestId("drawing-boundary-tolerance");
    fireEvent.change(input, { target: { value: "0.25" } });
    expect(updateNodeParams).toHaveBeenCalledWith("boundary", { tolerance: 0.25 });
    fireEvent.change(input, { target: { value: "0" } });
    expect(updateNodeParams).toHaveBeenCalledWith("boundary", { tolerance: 0 });
    updateNodeParams.mockClear();
    fireEvent.change(input, { target: { value: "-1" } });
    expect(updateNodeParams).not.toHaveBeenCalled();
  });

  it("updates an upper bound", () => {
    const updateNodeParams = vi.fn();
    usePipelineStore.setState({ updateNodeParams });
    render(<DrawingBoundaryNode {...props()} />);
    fireEvent.change(screen.getByLabelText("c maximum"), { target: { value: "2" } });
    expect(updateNodeParams).toHaveBeenCalledWith("boundary", { zMax: 2 });
  });
});
