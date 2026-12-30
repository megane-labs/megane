/**
 * megane Builder's Python tool buttons (webapp host, `/builder.html`).
 *
 * The tool server is faked with `page.route`: every MCP request to its URL is
 * answered with the responses recorded from the reference server
 * (megane-labs/megane-builder-tools, `tests/fixtures/builder-tools/`). The
 * page therefore runs the real MCP SDK, the real form, and the real apply
 * path into the Builder document, without Python in CI. Asserts DOM and store
 * state rather than pixels.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { test, expect, type Page, type Route } from "playwright/test";
import { deleteAtom } from "./lib/builder";

const SERVER = "http://127.0.0.1:18765/mcp";
const TOKEN = "e2e-token";
const FIXTURES = join(process.cwd(), "tests/fixtures/builder-tools");
const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const TOOLS = fixture("tools-list.json").tools;
const CALLS: Record<string, { result: unknown }> = {
  liquid_box: fixture("call-liquid_box.json"),
  polymer_chain: fixture("call-polymer_chain.json"),
  solvate: fixture("call-solvate.json"),
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id",
};

interface RpcMessage {
  id?: number | string;
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
}

/** A minimal Streamable HTTP MCP server replaying the recorded responses. */
async function fakeToolServer(
  page: Page,
  calls: { name: string; args: Record<string, unknown> }[],
) {
  await page.route(SERVER, async (route: Route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    if (request.method() !== "POST") return route.fulfill({ status: 405, headers: CORS });
    if (request.headers()["authorization"] !== `Bearer ${TOKEN}`) {
      return route.fulfill({ status: 401, headers: CORS, body: "missing or invalid bearer token" });
    }
    const message = request.postDataJSON() as RpcMessage;
    if (message.id === undefined) return route.fulfill({ status: 202, headers: CORS });
    let result: unknown;
    switch (message.method) {
      case "initialize":
        result = {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "megane-builder-tools", version: "0.1.0" },
        };
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call": {
        const name = message.params!.name!;
        calls.push({ name, args: message.params!.arguments ?? {} });
        result = CALLS[name].result;
        break;
      }
      default:
        result = {};
    }
    return route.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "application/json", "mcp-session-id": "e2e" },
      body: JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
    });
  });
}

async function builderState(page: Page) {
  return page.evaluate(() => {
    const store = (window as unknown as { __megane_test_builder_store: { getState: () => any } })
      .__megane_test_builder_store;
    const s = store.getState();
    return {
      fileName: s.fileName as string | null,
      nAtoms: (s.result?.snapshot.nAtoms ?? null) as number | null,
      nBonds: (s.result?.snapshot.nBonds ?? null) as number | null,
      edits: (s.edits as { op: string }[]).map((e) => e.op),
      notice: (s.notice?.text ?? null) as string | null,
    };
  });
}

test.describe("builder-tools: webapp", () => {
  test("connects from the launch link, builds with every tool, and inserts as one undo step", async ({
    page,
  }) => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    await fakeToolServer(page, calls);
    await page.addInitScript(() => {
      (globalThis as { __MEGANE_TEST__?: boolean }).__MEGANE_TEST__ = true;
    });
    await page.goto(`/builder.html?test=1#tools=${encodeURIComponent(SERVER)}&token=${TOKEN}`);
    // The launch link connects on load; the tools are in the Tools menu.
    await page.getByTestId("builder-tools").click();
    await expect(page.getByTestId("builder-tools-server-name")).toHaveText("megane-builder-tools");
    expect(await page.evaluate(() => location.hash)).toBe("");
    await expect(page.locator('[data-testid^="builder-tools-button-"]')).toHaveText([
      "Liquid box…",
      "Polymer chain…",
      "Solvate…",
    ]);
    await page.getByTestId("builder-tools").click();

    // Liquid box → a new document.
    await page.getByTestId("builder-tools").click();
    await page.getByTestId("builder-tools-button-liquid_box").click();
    await page.getByTestId("builder-tool-field-components-0-molecule").selectOption("preset:water");
    await page.getByTestId("builder-tool-field-seed").fill("42");
    await page.getByTestId("builder-tool-run").click();
    await expect(page.getByTestId("builder-tool-dialog")).toHaveCount(0);
    expect(calls[0].name).toBe("liquid_box");
    expect(calls[0].args).toMatchObject({ seed: 42, density: 1, shape: "cubic" });
    const component = (
      calls[0].args.components as { molecule: { name: string; molblock: string } }[]
    )[0];
    expect(component.molecule.name).toBe("Water");
    expect(component.molecule.molblock.split("\n")[1].slice(20, 22)).toBe("3D");
    expect(await builderState(page)).toMatchObject({
      fileName: "water",
      nAtoms: 300,
      nBonds: 200,
      edits: [],
    });
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-atom-count", "300");

    // Polymer chain: the atom pickers list the chosen monomer's atoms.
    await page.getByTestId("builder-tools").click();
    await page.getByTestId("builder-tools-button-polymer_chain").click();
    await page.getByTestId("builder-tool-field-monomer").selectOption("preset:ethanol");
    await expect(page.getByTestId("builder-tool-field-head").locator("option")).toHaveCount(9);
    await page.getByTestId("builder-tool-field-tail").selectOption("1");
    await expect(page.getByTestId("builder-tool-replaces")).toHaveCount(0);
    await page.getByTestId("builder-tool-run").click();
    await expect(page.getByTestId("builder-tool-dialog")).toHaveCount(0);
    expect(calls[1].args).toMatchObject({ head: 0, tail: 1, length: 10 });
    expect((await builderState(page)).fileName).toBe("poly-ethylene");

    // Solvate → one add_fragment into the open document; Undo removes it whole.
    await page.evaluate(() => {
      const s = (
        window as unknown as { __megane_test_builder_store: { getState: () => any } }
      ).__megane_test_builder_store.getState();
      s.newCell(20);
    });
    await page.getByTestId("builder-tools").click();
    await page.getByTestId("builder-tools-button-solvate").click();
    await expect(page.getByTestId("builder-tool-field-document")).toContainText("0 atoms");
    await page.getByTestId("builder-tool-run").click();
    await expect(page.getByTestId("builder-tool-dialog")).toHaveCount(0);
    expect(calls[2].args.document).toMatchObject({
      elements: [],
      cell: [20, 0, 0, 0, 20, 0, 0, 0, 20],
    });
    const solvated = await builderState(page);
    expect(solvated.edits).toEqual(["add_fragment"]);
    expect(solvated.nAtoms).toBeGreaterThan(0);
    expect(solvated.notice).toContain("Solvate: added");
    await page.getByTestId("builder-topbar-undo").click();
    expect((await builderState(page)).nAtoms).toBe(0);
  });

  test("Flow mode wires a SMILES molecule into a liquid box, runs it, and opens the result in Manual", async ({
    page,
  }) => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    await fakeToolServer(page, calls);
    await page.addInitScript(() => {
      (globalThis as { __MEGANE_TEST__?: boolean }).__MEGANE_TEST__ = true;
    });
    await page.goto(`/builder.html?test=1#tools=${encodeURIComponent(SERVER)}&token=${TOKEN}`);
    await page.getByTestId("builder-tools").click();
    await expect(page.getByTestId("builder-tools-server-name")).toHaveText("megane-builder-tools");
    await page.getByTestId("builder-tools").click();

    // The mode switch swaps the left rails and the right panels.
    await page.getByTestId("builder-mode-flow").click();
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-mode", "flow");
    await expect(page.getByTestId("builder-flow-rail")).toBeVisible();
    await expect(page.getByTestId("builder-tool-rail")).toHaveCount(0);
    await expect(page.getByTestId("builder-flow-panel")).toBeVisible();

    // A molecule from SMILES, and a liquid box from the tool server.
    await page.getByTestId("builder-flow-add").click();
    await page.getByTestId("builder-flow-add-smiles").click();
    await page.getByTestId("builder-flow-molecule-smiles").fill("O");
    await page.getByTestId("builder-flow-molecule-name").fill("water");
    await page.getByTestId("builder-flow-add").click();
    await page.getByTestId("builder-tools-button-liquid_box").click();

    // Wire the molecule's output to the box's Components input by dragging.
    const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    const out = node("n1").locator('.react-flow__handle[data-handleid="out"]');
    const input = node("n2").locator('.react-flow__handle[data-handleid="components"]');
    const from = (await out.boundingBox())!;
    const to = (await input.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(page.locator(".react-flow__edge")).toHaveCount(1);

    // One row per wire; the count is set on the box.
    await node("n2").click();
    await page.getByTestId("builder-flow-row-field-n1-count").fill("50");
    await page.getByTestId("builder-flow-field-seed").fill("42");

    // Run: RDKit embeds the SMILES in the page, the server packs the box.
    await page.getByTestId("builder-flow-run").click();
    await expect(node("n2").getByTestId("builder-flow-node-tool")).toHaveAttribute(
      "data-status",
      "done",
      { timeout: 60_000 },
    );
    await expect(node("n1").getByTestId("builder-flow-node-molecule")).toHaveAttribute(
      "data-status",
      "done",
    );
    expect(calls.map((c) => c.name)).toEqual(["liquid_box"]);
    const args = calls[0].args as {
      seed: number;
      components: { count: number; molecule: { name: string; molblock: string } }[];
    };
    expect(args.seed).toBe(42);
    expect(args.components).toHaveLength(1);
    expect(args.components[0].count).toBe(50);
    expect(args.components[0].molecule.name).toBe("water");
    // RDKit added the two hydrogens of water: three atoms in the mol block's counts line.
    expect(args.components[0].molecule.molblock.split("\n")[3].slice(0, 3).trim()).toBe("3");
    await expect(page.getByTestId("builder-status-flow")).toContainText("showing water");
    // The Run made the box the structure Manual mode edits: both modes share it.
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-atom-count", "300");
    expect(await builderState(page)).toMatchObject({ fileName: "water", nAtoms: 300 });

    // A second Run reuses every cached result: no new call.
    await page.getByTestId("builder-flow-run").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __megane_test_builder_flow_store: { getState: () => { running: unknown } };
              }
            ).__megane_test_builder_flow_store.getState().running,
        ),
      )
      .toBeNull();
    await expect(page.getByTestId("builder-flow-run")).toBeVisible();
    expect(calls).toHaveLength(1);

    // Manual mode edits that box; back in Flow, the view and an unchanged Run keep the edit.
    await page.getByTestId("builder-mode-manual").click();
    await expect(page.getByTestId("builder-tool-rail")).toBeVisible();
    // The box has explicit hydrogens, so the water's O goes with its two H.
    await deleteAtom(page, 0);
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-atom-count", "297");
    await page.getByTestId("builder-mode-flow").click();
    await expect(page.getByTestId("builder-flow-panel")).toBeVisible();
    await page.getByTestId("builder-flow-run").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __megane_test_builder_flow_store: { getState: () => { running: unknown } };
              }
            ).__megane_test_builder_flow_store.getState().running,
        ),
      )
      .toBeNull();
    expect(await builderState(page)).toMatchObject({ nAtoms: 297, edits: ["delete_atoms"] });
    expect(calls).toHaveLength(1);

    // Open the box in Manual mode as the document, which replaces the
    // edited one after asking.
    await page.getByTestId("builder-flow-open-manual").click();
    await page.getByTestId("builder-confirm-ok").click();
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-mode", "manual");
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-atom-count", "300");
    await expect(page.getByTestId("builder-tool-rail")).toBeVisible();
    expect((await builderState(page)).fileName).toBe("water");
  });

  test("Flow template: molecules on a slab builds in the browser, without a tool server", async ({
    page,
  }) => {
    await page.goto("/builder.html?test=1");
    await page.getByTestId("builder-mode-flow").click();
    await page.getByTestId("builder-flow-templates").click();
    await page.getByTestId("builder-flow-template-slab-adsorbates").click();
    const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    await expect(page.locator(".react-flow__node")).toHaveCount(4);
    await expect(page.locator(".react-flow__edge")).toHaveCount(3);
    await expect(node("n2").getByTestId("builder-flow-node-slab")).toContainText("(1 1 1)");

    await page.getByTestId("builder-flow-run").click();
    await expect(node("n4").getByTestId("builder-flow-node-adsorb")).toHaveAttribute(
      "data-status",
      "done",
      { timeout: 30_000 },
    );
    // Pt(111): 4 layers of a 2 × 2 surface cell (4 atoms each), then 3 × 3 waters.
    await expect(node("n2").getByTestId("builder-flow-node-summary")).toContainText("64 atoms");
    await expect(node("n4").getByTestId("builder-flow-node-summary")).toContainText("91 atoms");

    // A setting changed on the slab re-runs only the slab and what follows it.
    await node("n2").click();
    await page.getByTestId("builder-flow-slab-layers").fill("2");
    await expect(node("n4").getByTestId("builder-flow-node-adsorb")).toHaveAttribute(
      "data-status",
      "stale",
    );
    await page.getByTestId("builder-flow-run").click();
    await expect(node("n4").getByTestId("builder-flow-node-summary")).toContainText("59 atoms");

    await node("n4").click();
    await page.getByTestId("builder-flow-open-manual").click();
    await expect(page.getByTestId("megane-builder")).toHaveAttribute("data-atom-count", "59");
  });

  test("Flow template: polymer chains in a box embeds the chain with RDKit and packs it on the server", async ({
    page,
  }) => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    await fakeToolServer(page, calls);
    await page.goto(`/builder.html?test=1#tools=${encodeURIComponent(SERVER)}&token=${TOKEN}`);
    await page.getByTestId("builder-tools").click();
    await expect(page.getByTestId("builder-tools-server-name")).toHaveText("megane-builder-tools");
    await page.getByTestId("builder-tools").click();

    await page.getByTestId("builder-mode-flow").click();
    await page.getByTestId("builder-flow-templates").click();
    await page.getByTestId("builder-flow-template-polymer-melt").click();
    const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    await expect(node("n1").getByTestId("builder-flow-node-polymer")).toContainText("PE × 10");

    // The template's box keeps its own density and seed and takes the tool's other defaults.
    await node("n2").click();
    await expect(page.getByTestId("builder-flow-row-field-n1-count")).toHaveValue("10");
    await expect(page.getByTestId("builder-flow-field-seed")).toHaveValue("2026");

    await page.getByTestId("builder-flow-run").click();
    await expect(node("n2").getByTestId("builder-flow-node-tool")).toHaveAttribute(
      "data-status",
      "done",
      { timeout: 120_000 },
    );
    expect(calls.map((c) => c.name)).toEqual(["liquid_box"]);
    const args = calls[0].args as {
      seed: number;
      density: number;
      components: { count: number; molecule: { name: string; molblock: string } }[];
    };
    expect(args.seed).toBe(2026);
    expect(args.density).toBe(0.1);
    expect(args.components[0].count).toBe(10);
    expect(args.components[0].molecule.name).toBe("PE");
    // C20H42: 20 carbons and 42 hydrogens in the mol block's counts line.
    expect(args.components[0].molecule.molblock.split("\n")[3].slice(0, 3).trim()).toBe("62");
    await expect(node("n1").getByTestId("builder-flow-node-summary")).toContainText("62 atoms");
  });

  test("the Flow assistant builds a flow from a request, edits it, keeps results, and can undo", async ({
    page,
  }) => {
    // Stand in for the Anthropic API: the first request builds rocksalt NaCl
    // repeated 3 × 3 × 3; the follow-up reads the flow the assistant was sent
    // and makes the supercell 2 × 2 × 2, as a model would.
    const requests: { system: string; message: string }[] = [];
    await page.route("https://api.anthropic.com/v1/messages", async (route) => {
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "POST, OPTIONS",
      };
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: cors });
        return;
      }
      const body = route.request().postDataJSON() as {
        system: string;
        messages: { content: unknown }[];
      };
      const message = String(body.messages[body.messages.length - 1].content);
      requests.push({ system: body.system, message });
      const current = /## Current flow[\s\S]*?```json\n([\s\S]*?)\n```/.exec(message);
      let flow: { nodes: { params: Record<string, unknown> }[] };
      let sentence: string;
      if (current) {
        flow = JSON.parse(current[1]);
        for (const n of flow.nodes) if (n.params.type === "supercell") n.params.repeat = [2, 2, 2];
        sentence = "Makes the supercell 2 × 2 × 2.";
      } else {
        flow = {
          version: 1,
          nodes: [
            {
              id: "n1",
              position: { x: 40, y: 40 },
              params: {
                type: "crystal",
                structure: "rocksalt",
                elements: ["Na", "Cl", ""],
                a: 5.64,
              },
            },
            {
              id: "n2",
              position: { x: 40, y: 190 },
              params: { type: "supercell", repeat: [3, 3, 3] },
            },
          ],
          edges: [{ source: "n1", target: "n2", targetHandle: "structure" }],
        } as never;
        sentence = "Builds rocksalt NaCl repeated 3 × 3 × 3.";
      }
      const reply = "```json\n" + JSON.stringify(flow) + "\n```\n" + sentence;
      const sse =
        "event: content_block_delta\n" +
        `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: reply } })}\n\n` +
        "event: message_delta\n" +
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`;
      await route.fulfill({
        status: 200,
        headers: { ...cors, "content-type": "text/event-stream" },
        body: sse,
      });
    });
    await fakeToolServer(page, []);
    await page.goto(`/builder.html?test=1#tools=${encodeURIComponent(SERVER)}&token=${TOKEN}`);
    await page.getByTestId("builder-tools").click();
    await expect(page.getByTestId("builder-tools-server-name")).toHaveText("megane-builder-tools");
    await page.getByTestId("builder-tools").click();
    await page.getByTestId("builder-mode-flow").click();

    // The prompt bar sits between the graph and the selected block's pane.
    const input = page.getByTestId("builder-flow-chat-input");
    const graphBox = await page.getByTestId("builder-flow-graph").boundingBox();
    const inputBox = await input.boundingBox();
    const splitBox = await page.getByRole("separator").boundingBox();
    expect(graphBox!.y + graphBox!.height).toBeLessThanOrEqual(inputBox!.y + 1);
    expect(inputBox!.y + inputBox!.height).toBeLessThanOrEqual(splitBox!.y + 1);

    // This build has no free-demo proxy, so enter a key in the settings.
    await page.getByTestId("builder-flow-chat").locator('button[title="Select AI model"]').click();
    await page
      .locator('[data-testid="builder-flow-chat-settings"] input[type="password"]')
      .fill("sk-ant-test");

    await input.fill("a 3x3x3 supercell of rocksalt NaCl");
    await input.press("Enter");
    await expect(page.getByText("Builds rocksalt NaCl repeated 3 × 3 × 3.")).toBeVisible();
    const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    await expect(page.locator(".react-flow__node")).toHaveCount(2);
    await expect(page.locator(".react-flow__edge")).toHaveCount(1);
    await expect(node("n2").getByTestId("builder-flow-node-supercell")).toContainText("3 × 3 × 3");
    // The system prompt carried the connected server's tools; one request, no repair.
    expect(requests).toHaveLength(1);
    expect(requests[0].system).toContain('#### "liquid_box"');
    expect(requests[0].message).toBe("a 3x3x3 supercell of rocksalt NaCl");

    // The user runs what the assistant built: 8 atoms per cubic cell × 27.
    await page.getByTestId("builder-flow-run").click();
    await expect(node("n2").getByTestId("builder-flow-node-summary")).toContainText("216 atoms", {
      timeout: 30_000,
    });

    // A follow-up about the selected block edits the flow in place. The
    // conversation opens over the bottom of the graph; hide it to pick a block.
    await page.getByTestId("builder-flow-chat-toggle").click();
    await expect(page.getByTestId("builder-flow-chat-history")).toHaveCount(0);
    await node("n2").click();
    await expect(input).toHaveAttribute("placeholder", "Ask AI to change Supercell (n2)…");
    await input.fill("make this 2 along each axis");
    await input.press("Enter");
    await expect(page.getByText("Makes the supercell 2 × 2 × 2.")).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[1].message).toContain("## Current flow");
    expect(requests[1].message).toContain("Selected in the graph: `n2` (supercell).");
    await expect(node("n2").getByTestId("builder-flow-node-supercell")).toContainText("2 × 2 × 2");
    // The crystal it kept keeps its result; the changed supercell goes stale.
    await expect(node("n1").getByTestId("builder-flow-node-crystal")).toHaveAttribute(
      "data-status",
      "done",
    );
    await expect(node("n2").getByTestId("builder-flow-node-supercell")).toHaveAttribute(
      "data-status",
      "stale",
    );

    // Undo puts the 3 × 3 × 3 flow back; Run takes its result from the cache.
    await page.getByTestId("builder-flow-chat-undo").click();
    await expect(page.getByText("(undone)")).toBeVisible();
    await expect(node("n2").getByTestId("builder-flow-node-supercell")).toContainText("3 × 3 × 3");
    await page.getByTestId("builder-flow-run").click();
    await expect(node("n2").getByTestId("builder-flow-node-summary")).toContainText("216 atoms");
  });

  test("a wrong token is reported and nothing connects", async ({ page }) => {
    await fakeToolServer(page, []);
    await page.goto("/builder.html?test=1");
    await page.getByTestId("builder-tools").click();
    await page.getByTestId("builder-tools-server").click();
    await page.getByTestId("builder-tools-url").fill(SERVER);
    await page.getByTestId("builder-tools-token").fill("wrong");
    await page.getByTestId("builder-tools-connect").click();
    await expect(page.getByTestId("builder-tools-error")).toContainText("Could not connect");
    await expect(page.getByTestId("builder-tools-connected")).toHaveCount(0);
  });
});
