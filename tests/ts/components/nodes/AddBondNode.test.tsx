import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { usePipelineStore } from "@/pipeline/store";
import { AddBondNode } from "@/components/nodes/AddBondNode";
import type { AddBondParams } from "@/pipeline/types";
import { seedPipelineStore } from "./_helpers";

vi.mock("@xyflow/react", () => import("./_xyflowMock"));
vi.mock("@/parsers/structure", () => ({
  parseTopBonds: vi.fn(async () => new Uint32Array([0, 1, 2, 3])),
  parsePsfBonds: vi.fn(async () => new Uint32Array([])),
}));

import { parseTopBonds } from "@/parsers/structure";

const mockedParseTopBonds = vi.mocked(parseTopBonds);

/**
 * Build a File whose `.text()` resolves to the given string. jsdom's File
 * does not implement `text()` in the version bundled with vitest, and the
 * production code awaits it.
 */
function makeFileWithText(name: string, text: string): File {
  const file = new File([text], name, { type: "text/plain" });
  Object.defineProperty(file, "text", {
    value: () => Promise.resolve(text),
    configurable: true,
  });
  return file;
}

function nodeProps(id: string, params: AddBondParams, enabled = true) {
  return {
    id,
    type: "add_bond" as const,
    data: { params, enabled },
    selected: false,
    isConnectable: true,
    xPos: 0,
    yPos: 0,
    zIndex: 0,
    dragging: false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("AddBondNode", () => {
  beforeEach(() => {
    cleanup();
    mockedParseTopBonds.mockClear();
    mockedParseTopBonds.mockResolvedValue(new Uint32Array([0, 1, 2, 3]));
  });

  it("renders three tab buttons: File / Distance / Topology", () => {
    const seeded = seedPipelineStore("add_bond", { id: "ab1" });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    expect(screen.getByRole("tab", { name: "File" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Distance" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Topology" })).toBeInTheDocument();
  });

  it("clicking a tab calls updateNodeParams with the new bondSource", () => {
    const updateNodeParams = vi.fn();
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance" },
    });
    usePipelineStore.setState({ updateNodeParams });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    fireEvent.click(screen.getByRole("tab", { name: "File" }));
    expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondSource: "structure" });

    fireEvent.click(screen.getByRole("tab", { name: "Topology" }));
    expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondSource: "file" });
  });

  it("hides the topology upload UI when bondSource !== 'file'", () => {
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance" },
    });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    expect(screen.queryByText("Load .top / .psf...")).toBeNull();
    expect(screen.queryByText("No topology loaded")).toBeNull();
  });

  it("shows 'No topology loaded' placeholder when bondSource='file' and no file selected", () => {
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "file" },
    });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    expect(screen.getByText("No topology loaded")).toBeInTheDocument();
    expect(screen.getByText("Load .top / .psf...")).toBeInTheDocument();
  });

  it("shows the topology filename when bondSource='file' and bondFileName is set", () => {
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "file", bondFileName: "system.top" },
    });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    expect(screen.getByText("system.top")).toBeInTheDocument();
    expect(screen.queryByText("No topology loaded")).toBeNull();
  });

  it("uploading a .top file parses it and dispatches the parsed bonds to the store", async () => {
    const updateNodeParams = vi.fn();
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "file" },
    });
    usePipelineStore.setState({ updateNodeParams });

    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    const fileText = "[ bonds ]\n1 2";
    const file = makeFileWithText("system.top", fileText);
    const input = screen
      .getByText("Load .top / .psf...")
      .parentElement!.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [file],
      writable: false,
      configurable: true,
    });
    fireEvent.change(input);

    await waitFor(() => {
      expect(mockedParseTopBonds).toHaveBeenCalledTimes(1);
    });
    expect(mockedParseTopBonds).toHaveBeenCalledWith(fileText, 0xffffffff);
    expect(updateNodeParams).toHaveBeenCalledWith("ab1", {
      bondSource: "file",
      bondFileName: "system.top",
      bondFileData: expect.any(Uint32Array),
    });
    const dispatchedData = updateNodeParams.mock.calls[0][1].bondFileData as Uint32Array;
    expect(Array.from(dispatchedData)).toEqual([0, 1, 2, 3]);
  });

  it("shows the distance controls only when bondSource='distance'", () => {
    const distance = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance" },
    });
    const { rerender } = render(
      <AddBondNode {...nodeProps("ab1", distance.data.params as AddBondParams)} />,
    );
    expect(screen.getByTestId("add-bond-scale")).toBeInTheDocument();
    expect(screen.getByTestId("add-bond-metal-metal")).toBeInTheDocument();
    expect(screen.getByText("Element radii (Å)")).toBeInTheDocument();

    const file = seedPipelineStore("add_bond", {
      id: "ab2",
      params: { bondSource: "file" },
    });
    rerender(<AddBondNode {...nodeProps("ab2", file.data.params as AddBondParams)} />);
    expect(screen.queryByTestId("add-bond-scale")).toBeNull();
    expect(screen.queryByTestId("add-bond-metal-metal")).toBeNull();
  });

  it("defaults the threshold slider to 1.3 and displays the value", () => {
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance" },
    });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    const slider = screen.getByTestId("add-bond-scale") as HTMLInputElement;
    expect(slider.value).toBe("1.3");
    expect(screen.getByText("1.30")).toBeInTheDocument();
    expect((screen.getByTestId("add-bond-metal-metal") as HTMLInputElement).checked).toBe(false);
  });

  it("reflects an explicit bondScale and dispatches changes via updateNodeParams", () => {
    const updateNodeParams = vi.fn();
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance", bondScale: 1.5 },
    });
    usePipelineStore.setState({ updateNodeParams });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    const slider = screen.getByTestId("add-bond-scale") as HTMLInputElement;
    expect(slider.value).toBe("1.5");
    expect(screen.getByText("1.50")).toBeInTheDocument();

    fireEvent.change(slider, { target: { value: "1.2" } });
    expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondScale: 1.2 });
  });

  it("toggles metal–metal bonds", () => {
    const updateNodeParams = vi.fn();
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "distance", metalMetalBonds: true },
    });
    usePipelineStore.setState({ updateNodeParams });
    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    const toggle = screen.getByTestId("add-bond-metal-metal") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(updateNodeParams).toHaveBeenCalledWith("ab1", { metalMetalBonds: false });
  });

  describe("radius set", () => {
    function renderSet(params: Partial<AddBondParams>) {
      const updateNodeParams = vi.fn();
      const seeded = seedPipelineStore("add_bond", {
        id: "ab1",
        params: { bondSource: "distance", ...params },
      });
      usePipelineStore.setState({ updateNodeParams });
      render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);
      return updateNodeParams;
    }

    it("defaults to covalent and switches to the legacy vdW set", () => {
      const updateNodeParams = renderSet({});
      const covalent = screen.getByTestId("add-bond-radius-set-covalent");
      expect(covalent).toHaveAttribute("aria-selected", "true");
      expect(screen.getByTestId("add-bond-radius-set-vdw")).toHaveTextContent("vdW (legacy)");
      fireEvent.click(screen.getByTestId("add-bond-radius-set-vdw"));
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondRadiusSet: "vdw" });
    });

    it("shows the vdW threshold, range and radii, and no metal toggle", () => {
      const updateNodeParams = renderSet({ bondRadiusSet: "vdw", bondScale: 1.5 });
      expect(screen.getByTestId("add-bond-radius-set-vdw")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const slider = screen.getByTestId("add-bond-scale") as HTMLInputElement;
      expect([slider.value, slider.min, slider.max]).toEqual(["0.6", "0.3", "1.2"]);
      expect(screen.getByText("0.60")).toBeInTheDocument();
      fireEvent.change(slider, { target: { value: "0.7" } });
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { vdwScale: 0.7 });
      expect(screen.queryByTestId("add-bond-metal-metal")).toBeNull();
      // The radius placeholder shows the vdW radius an override replaces.
      fireEvent.change(screen.getByLabelText("Element"), { target: { value: "Al" } });
      expect((screen.getByLabelText("Radius") as HTMLInputElement).placeholder).toBe("1.54");
      expect(screen.getByText(/van der Waals radius/)).toBeInTheDocument();
    });

    it("keeps an explicit vdwScale", () => {
      renderSet({ bondRadiusSet: "vdw", vdwScale: 0.8 });
      expect((screen.getByTestId("add-bond-scale") as HTMLInputElement).value).toBe("0.8");
    });
  });

  describe("element radii", () => {
    function renderDistance(params: Partial<AddBondParams> = {}) {
      const updateNodeParams = vi.fn();
      const seeded = seedPipelineStore("add_bond", {
        id: "ab1",
        params: { bondSource: "distance", ...params },
      });
      usePipelineStore.setState({ updateNodeParams });
      render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);
      return updateNodeParams;
    }

    it("adds an override with the element's canonical symbol", () => {
      const updateNodeParams = renderDistance({ bondRadii: { Zn: 1.1 } });
      fireEvent.change(screen.getByLabelText("Element"), { target: { value: "al" } });
      // The placeholder shows the covalent radius the override replaces.
      expect((screen.getByLabelText("Radius") as HTMLInputElement).placeholder).toBe("1.21");
      fireEvent.change(screen.getByLabelText("Radius"), { target: { value: "1.3" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondRadii: { Zn: 1.1, Al: 1.3 } });
      expect((screen.getByLabelText("Element") as HTMLInputElement).value).toBe("");
    });

    it("adds on Enter in the radius field", () => {
      const updateNodeParams = renderDistance();
      expect((screen.getByLabelText("Radius") as HTMLInputElement).placeholder).toBe("r (Å)");
      fireEvent.change(screen.getByLabelText("Element"), { target: { value: "Cu" } });
      fireEvent.change(screen.getByLabelText("Radius"), { target: { value: "1.5" } });
      fireEvent.keyDown(screen.getByLabelText("Radius"), { key: "Enter" });
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondRadii: { Cu: 1.5 } });
    });

    it("rejects an unknown element or a non-positive radius", () => {
      const updateNodeParams = renderDistance();
      fireEvent.change(screen.getByLabelText("Element"), { target: { value: "Qq" } });
      fireEvent.change(screen.getByLabelText("Radius"), { target: { value: "1.2" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(screen.getByText('Unknown element "Qq"')).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText("Element"), { target: { value: "Al" } });
      expect(screen.queryByText('Unknown element "Qq"')).toBeNull();
      fireEvent.change(screen.getByLabelText("Radius"), { target: { value: "0" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(screen.getByText("Radius must be a positive number")).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Radius"), { target: { value: "" } });
      expect(screen.queryByText("Radius must be a positive number")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(updateNodeParams).not.toHaveBeenCalled();
    });

    it("edits an override on blur and restores an invalid entry", () => {
      const updateNodeParams = renderDistance({ bondRadii: { Al: 1.3 } });
      const input = screen.getByLabelText("Al radius") as HTMLInputElement;
      expect(input.value).toBe("1.3");
      fireEvent.change(input, { target: { value: "1.4" } });
      fireEvent.blur(input);
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondRadii: { Al: 1.4 } });

      updateNodeParams.mockClear();
      fireEvent.change(input, { target: { value: "-1" } });
      fireEvent.blur(input);
      expect(updateNodeParams).not.toHaveBeenCalled();
      expect(input.value).toBe("1.3");
    });

    it("removes an override", () => {
      const updateNodeParams = renderDistance({ bondRadii: { Al: 1.3, Zn: 1.1 } });
      expect(screen.getByTestId("add-bond-radius-row-Zn")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Remove Al radius" }));
      expect(updateNodeParams).toHaveBeenCalledWith("ab1", { bondRadii: { Zn: 1.1 } });
    });
  });

  it("uploading a non-.top file does not call the parser or dispatch", async () => {
    const updateNodeParams = vi.fn();
    const seeded = seedPipelineStore("add_bond", {
      id: "ab1",
      params: { bondSource: "file" },
    });
    usePipelineStore.setState({ updateNodeParams });

    render(<AddBondNode {...nodeProps("ab1", seeded.data.params as AddBondParams)} />);

    const file = new File(["junk"], "system.json", { type: "application/json" });
    const input = screen
      .getByText("Load .top / .psf...")
      .parentElement!.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [file],
      writable: false,
      configurable: true,
    });
    fireEvent.change(input);

    // Allow any pending async work to flush.
    await new Promise((r) => setTimeout(r, 0));

    expect(mockedParseTopBonds).not.toHaveBeenCalled();
    expect(updateNodeParams).not.toHaveBeenCalled();
  });
});
