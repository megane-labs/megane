/**
 * VSCode custom editor E2E (M3).
 *
 * Opens .pdb directly in the megane custom editor (registered by
 * vscode-megane/src/extension.ts as `megane.structureViewer`) under
 * code-server. The webview's React root mounts MeganeViewer with
 * `data-megane-context="vscode"`.
 *
 * Prereqs (run once per machine):
 *   - `bash scripts/install-code-server.sh`
 *   - `npm --prefix vscode-megane run build && npm --prefix vscode-megane run package`
 *
 * Test-mode injection: MEGANE_E2E_MODE=1 is plumbed through to the
 * extension host via env, which causes the webview HTML preamble to set
 * `window.__MEGANE_TEST__ = true` before the bundle loads.
 */

import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { test, expect, type Frame } from "playwright/test";
import {
  assertDomContract,
  defaultViewerContract,
  expectFullPageMatch,
  expectViewerRegionMatch,
} from "./lib/setup";
import { expectGifFile, openRenderModal, useSmallGifExport } from "./lib/render-modal";
import {
  startCodeServer,
  stopCodeServer,
  openVscodeFile,
  VSCODE_WORKSPACE,
  type CodeServerHandle,
} from "./lib/hosts/code-server";
import { expectTooltipNearCursor } from "./lib/tooltip";

const PLATFORM = "vscode";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..");
const WORKSPACE = VSCODE_WORKSPACE;
const PORT = Number(process.env.MEGANE_VSCODE_PORT ?? 18991);

interface FormatFixture {
  /** Slug used in baseline filenames. */
  id: string;
  /** Filename inside `tests/fixtures/`. */
  file: string;
  /** Atom count exposed via data-atom-count when the parser succeeds. */
  expectedAtoms?: number;
  /** When true, assert that data-total-frames is > 0 (trajectory rendering). */
  expectTrajectory?: boolean;
}

/**
 * Each format the megane custom editor advertises in
 * `vscode-megane/package.json` (`customEditors[].selector`). Atom counts
 * mirror the fixtures used by `format-loading.spec.ts` so a regression
 * in the WASM parser surfaces here too. Trajectory fixtures additionally
 * verify that frames are detected and the playback bar can engage.
 */
const FORMATS: FormatFixture[] = [
  { id: "pdb-1crn", file: "1crn.pdb", expectedAtoms: 327 },
  { id: "gro-water", file: "water.gro" },
  { id: "xyz-perovskite", file: "perovskite_srtio3.xyz" },
  { id: "mol-methane", file: "methane.mol" },
  { id: "sdf-ethanol", file: "ethanol.sdf" },
  { id: "cif-nacl", file: "nacl.cif" },
  // Symmetry-op-carrying CIF: 10-atom asymmetric unit × 4 general positions.
  // The seed pipeline's symmetry node (expand mode) must fill the unit cell
  // automatically when the custom editor opens the file.
  { id: "cif-glycine-csd", file: "glycine_csd.cif", expectedAtoms: 40 },
  { id: "lammps-water", file: "water.lammps" },
  { id: "xyz-water-multiframe", file: "water_multiframe.xyz", expectTrajectory: true },
  { id: "traj-water", file: "water.traj", expectTrajectory: true },
];

/**
 * A `.megane.json` whose Load Structure node names a *binary* structure file
 * (ASE `.traj`). The extension host must send the companion as bytes; it used
 * to decode Load Structure companions as UTF-8 text, which corrupted the file
 * so the pipeline opened with no atoms.
 */
const BINARY_PIPELINE = "water_traj.megane.json";
const BINARY_PIPELINE_JSON = {
  version: 3,
  nodes: [
    {
      id: "load-1",
      type: "load_structure",
      fileName: "water.traj",
      hasTrajectory: true,
      hasCell: false,
      position: { x: 0, y: 0 },
      enabled: true,
    },
    {
      id: "viewport-1",
      type: "viewport",
      perspective: false,
      cellAxesVisible: true,
      pivotMarkerVisible: true,
      position: { x: 400, y: 0 },
      enabled: true,
    },
  ],
  edges: [
    { source: "load-1", sourceHandle: "particle", target: "viewport-1", targetHandle: "particle" },
  ],
};

/**
 * A `.megane.json` with its structure and its trajectory in a file each. The
 * webview gets the structure's bytes and asks for the trajectory's.
 */
const TRAJECTORY_PIPELINE = "ar4.megane.json";
const TRAJECTORY_FRAMES = 40;
const TRAJECTORY_PIPELINE_FILES: Record<string, string> = {
  [TRAJECTORY_PIPELINE]: JSON.stringify({
    version: 3,
    nodes: [
      { id: "s", type: "load_structure", fileName: "ar4.xyz", position: { x: 0, y: 0 } },
      { id: "t", type: "load_trajectory", fileName: "ar4.lammpstrj", position: { x: 0, y: 200 } },
      { id: "v", type: "viewport", position: { x: 400, y: 0 } },
    ],
    edges: [
      { source: "s", sourceHandle: "particle", target: "t", targetHandle: "particle" },
      { source: "s", sourceHandle: "particle", target: "v", targetHandle: "particle" },
      { source: "t", sourceHandle: "trajectory", target: "v", targetHandle: "trajectory" },
    ],
  }),
  "ar4.xyz": "4\n\n" + [0, 4, 8, 12].map((x) => `Ar ${x} 1 1\n`).join(""),
  "ar4.lammpstrj": Array.from(
    { length: TRAJECTORY_FRAMES },
    (_, f) =>
      `ITEM: TIMESTEP\n${f}\nITEM: NUMBER OF ATOMS\n4\n` +
      "ITEM: BOX BOUNDS pp pp pp\n0 20\n0 20\n0 20\nITEM: ATOMS id type x y z\n" +
      [0, 4, 8, 12].map((x, i) => `${i + 1} 1 ${x + f / 8} 1 1\n`).join(""),
  ).join(""),
};

/**
 * A multi-frame XYZ of more than 8 MiB, which the extension host only
 * announces (`INLINE_BYTES` in vscode-megane/src/hostFiles.ts): the webview
 * draws frame 0 from the first MiB and asks for the other frames as it shows
 * them.
 */
const LARGE_XYZ = "large_1000x420.xyz";
const LARGE_ATOMS = 1000;
const LARGE_FRAMES = 420;

function largeXyz(): string {
  const parts: string[] = [];
  for (let f = 0; f < LARGE_FRAMES; f++) {
    parts.push(`${LARGE_ATOMS}\nframe ${f}\n`);
    for (let i = 0; i < LARGE_ATOMS; i++) {
      const x = (i % 10) * 3 + 0.1 * Math.sin(f + i);
      const y = (Math.floor(i / 10) % 10) * 3;
      const z = Math.floor(i / 100) * 3;
      parts.push(`Ar ${x.toFixed(6)} ${y.toFixed(6)} ${z.toFixed(6)}\n`);
    }
  }
  return parts.join("");
}

/** LAMMPS files named LAMMPS-style (the `data.*` / `dump.*` / `?*.data.[0-9]*` selectors). */
const LAMMPS_PREFIX_FILES = ["data.water", "dump.water", "water.data.001"];
/**
 * Not LAMMPS. The first two are caught by the `data.*` / `?*.data.[0-9]*`
 * selectors and handed back to the text editor; `seed.data.ts` is caught by
 * neither (only a digit after `.data.` is LAMMPS) and never reaches megane.
 */
const FOREIGN_DATA_FILES = ["data.json", "results.data.1", "seed.data.ts"];

let cs: CodeServerHandle | null = null;

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async () => {
  mkdirSync(WORKSPACE, { recursive: true });
  for (const f of FORMATS) {
    copyFileSync(join(REPO, "tests", "fixtures", f.file), join(WORKSPACE, f.file));
  }
  writeFileSync(join(WORKSPACE, BINARY_PIPELINE), JSON.stringify(BINARY_PIPELINE_JSON, null, 2));
  for (const [name, content] of Object.entries(TRAJECTORY_PIPELINE_FILES)) {
    writeFileSync(join(WORKSPACE, name), content);
  }
  writeFileSync(join(WORKSPACE, LARGE_XYZ), largeXyz());
  for (const f of LAMMPS_PREFIX_FILES) {
    copyFileSync(join(REPO, "tests", "fixtures", f), join(WORKSPACE, f));
  }
  for (const f of FOREIGN_DATA_FILES) writeFileSync(join(WORKSPACE, f), '{"atoms": 3}\n');
  cs = await startCodeServer({ port: PORT, workspace: WORKSPACE, e2eMode: true });
});

test.afterAll(() => {
  stopCodeServer(cs);
  cs = null;
  // The widget specs click their notebooks in the file list of this folder, and
  // the list only has the rows that fit on the screen.
  for (const f of [...Object.keys(TRAJECTORY_PIPELINE_FILES), LARGE_XYZ]) {
    rmSync(join(WORKSPACE, f), { force: true });
  }
});

/** Go to a frame of the timeline and expect its first atom at `x`. */
async function expectFirstAtomAt(wv: Frame, frame: number, x: number): Promise<void> {
  const firstX = () =>
    wv.evaluate((target) => {
      const store = (
        window as unknown as {
          __megane_test_playback_store: {
            getState: () => {
              currentFrame: number;
              currentFrameData: { positions: Float32Array } | null;
              seekFrame: (frame: number) => void;
            };
          };
        }
      ).__megane_test_playback_store.getState();
      if (store.currentFrame === target) return store.currentFrameData?.positions[0];
      store.seekFrame(target);
      return undefined;
    }, frame);
  await expect.poll(firstX, { message: `x of frame ${frame}` }).toBeCloseTo(x, 4);
}

test("a large file is read in parts, each frame from its own bytes", async ({ page }) => {
  expect(statSync(join(WORKSPACE, LARGE_XYZ)).size).toBeGreaterThan(8 * 1024 * 1024);
  const wv = await openVscodeFile(page, { port: PORT, file: LARGE_XYZ, waitTimeoutMs: 120_000 });
  const viewer = wv.locator('[data-testid="megane-viewer"]');
  await expect(viewer).toHaveAttribute("data-atom-count", String(LARGE_ATOMS));
  await expect(viewer).toHaveAttribute("data-total-frames", String(LARGE_FRAMES), {
    timeout: 120_000,
  });
  for (const f of [LARGE_FRAMES - 1, 200, 7]) await expectFirstAtomAt(wv, f, 0.1 * Math.sin(f));
});

test("pipeline editor plays a .megane.json's separate trajectory file", async ({ page }) => {
  const wv = await openVscodeFile(page, { port: PORT, file: TRAJECTORY_PIPELINE });
  await assertDomContract(wv, [...defaultViewerContract({ expectedAtoms: 4, context: "vscode" })]);
  const viewer = wv.locator('[data-testid="megane-viewer"]');
  await expect(viewer).toHaveAttribute("data-total-frames", String(TRAJECTORY_FRAMES));
  for (const f of [TRAJECTORY_FRAMES - 1, 9]) await expectFirstAtomAt(wv, f, f / 8);
});

for (const f of FORMATS) {
  test(`vscode custom editor opens ${f.id} with vscode context`, async ({ page }) => {
    const wv = await openVscodeFile(page, { port: PORT, file: f.file });

    await assertDomContract(wv, [
      ...defaultViewerContract({
        expectedAtoms: f.expectedAtoms,
        context: "vscode",
      }),
    ]);

    await expectFullPageMatch(page, PLATFORM, `${f.id}-vscode`);
    await expectViewerRegionMatch(wv, PLATFORM, `${f.id}-vscode-viewer`);

    const viewer = wv.locator('[data-testid="megane-viewer"]');
    const ctx = await viewer.getAttribute("data-megane-context");
    expect(ctx).toBe("vscode");

    if (f.expectTrajectory) {
      const totalFrames = Number(await viewer.getAttribute("data-total-frames"));
      expect(totalFrames, `${f.id}: expected trajectory frames`).toBeGreaterThan(0);
    }
  });
}

for (const file of LAMMPS_PREFIX_FILES) {
  test(`vscode custom editor opens LAMMPS's ${file} by its LAMMPS-style name`, async ({ page }) => {
    const wv = await openVscodeFile(page, { port: PORT, file });
    await assertDomContract(wv, [
      ...defaultViewerContract({ expectedAtoms: 3, context: "vscode" }),
    ]);
  });
}

/**
 * The `data.*` selector also catches files such as `data.json`, and
 * `?*.data.[0-9]*` another program's `results.data.1`; the extension host
 * checks the head of the file and reopens anything that is not LAMMPS in the
 * default text editor (`handOffForeignPrefixFile`), closing the viewer tab.
 * `seed.data.ts` matches no selector and opens in the text editor directly.
 */
for (const file of FOREIGN_DATA_FILES) {
  test(`${file}, not LAMMPS, ends up in the text editor`, async ({ page }) => {
    await page.goto(`http://127.0.0.1:${PORT}/?folder=${encodeURIComponent(WORKSPACE)}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector(".monaco-workbench", { timeout: 30_000 });
    await page.waitForTimeout(3_000);
    const tree = page.getByRole("treeitem", { name: file, exact: true });
    await tree.waitFor({ state: "visible", timeout: 30_000 });
    await tree.click({ force: true });
    await tree.dblclick({ force: true });

    await expect(page.locator(".editor-group-container .monaco-editor .view-lines")).toContainText(
      '"atoms"',
      { timeout: 60_000 },
    );
    // One tab for the file: the text editor, the viewer's tab closed.
    await expect(page.locator(".tabs-container .tab", { hasText: file })).toHaveCount(1);
    // …and no megane page was ever loaded (the hand-off runs before its HTML is set).
    const meganeFrames = async () => {
      let n = 0;
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const isMegane = await frame
          .evaluate(() => Boolean((window as { __MEGANE_CONTEXT__?: unknown }).__MEGANE_CONTEXT__))
          .catch(() => false);
        if (isMegane) n++;
      }
      return n;
    };
    await expect.poll(meganeFrames).toBe(0);
  });
}

test("pipeline editor opens a .megane.json whose structure companion is binary (.traj)", async ({
  page,
}) => {
  const wv = await openVscodeFile(page, { port: PORT, file: BINARY_PIPELINE });
  await assertDomContract(wv, [...defaultViewerContract({ context: "vscode" })]);
  const viewer = wv.locator('[data-testid="megane-viewer"]');
  const atoms = Number(await viewer.getAttribute("data-atom-count"));
  expect(atoms, "binary .traj companion parsed into atoms").toBeGreaterThan(0);
  const totalFrames = Number(await viewer.getAttribute("data-total-frames"));
  expect(totalFrames, "the .traj frames reached the timeline").toBeGreaterThan(0);
});

test("hover tooltip renders beside the cursor", async ({ page }) => {
  const wv = await openVscodeFile(page, { port: PORT, file: "1crn.pdb" });
  await assertDomContract(wv, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "vscode" }),
  ]);
  await expectTooltipNearCursor(page, wv);
});

/**
 * In a browser-hosted workbench (code-server) the webview's own file input
 * opens the dialog of the computer running the browser, not the workspace's
 * machine. The Load Structure node then also offers "Open from remote...",
 * which the extension host answers with VS Code's open dialog (the quick-input
 * "simple file dialog" here) and posts the chosen file's bytes back.
 */
test("Load Structure opens a workspace file through VS Code's open dialog", async ({ page }) => {
  const wv = await openVscodeFile(page, { port: PORT, file: "1crn.pdb" });
  await assertDomContract(wv, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "vscode" }),
  ]);

  // The pipeline panel starts collapsed in a narrow editor pane.
  const panel = wv.locator('[data-testid="panel-pipeline"]').first();
  if ((await panel.getAttribute("data-collapsed")) === "true") {
    await wv.locator('[data-testid="panel-pipeline-toggle"]').first().click();
  }
  await wv.locator('[data-testid="pipeline-editor-tab-editor"]').first().click();
  await wv.locator('[data-testid="pipeline-node-load_structure"]').first().click();
  const button = wv.locator('[data-testid="load-structure-remote"]').first();
  await expect(button).toHaveText("Open from remote...");
  await button.click();

  const input = page.locator(".quick-input-widget input").first();
  await expect(input).toBeVisible({ timeout: 30_000 });
  // The simple file dialog writes its starting folder into the input after
  // it opens; a path filled in before that is overwritten with the workspace
  // folder. Wait for that exact folder, not just a trailing "/": with a
  // nested workspace an earlier value also ends in "/", and a fill made then
  // is overwritten.
  await expect(input).toHaveValue(`${WORKSPACE}/`, { timeout: 30_000 });
  await input.fill(join(WORKSPACE, "water.gro"));
  await expect(input).toHaveValue(join(WORKSPACE, "water.gro"));
  await input.press("Enter");

  await expect(wv.locator('[data-testid="load-structure-filename"]').first()).toHaveText(
    "water.gro",
    { timeout: 30_000 },
  );
  await expect
    .poll(async () =>
      Number(await wv.locator('[data-testid="megane-viewer"]').getAttribute("data-atom-count")),
    )
    .not.toBe(327);
});

/**
 * A template swaps the graph *and* loads its own demo files, as in the webapp.
 * The webview used to do only the first half, leaving the opened file on
 * screen. Solid then Molecule: the fixtures are assets of webview.js, fetched
 * from the extension's resource origin, and Molecule's XTC is binary.
 */
test("applying a template replaces the opened file with the template's scene", async ({ page }) => {
  const wv = await openVscodeFile(page, { port: PORT, file: "1crn.pdb" });
  await assertDomContract(wv, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "vscode" }),
  ]);
  const panel = wv.locator('[data-testid="panel-pipeline"]').first();
  if ((await panel.getAttribute("data-collapsed")) === "true") {
    await wv.locator('[data-testid="panel-pipeline-toggle"]').first().click();
  }
  const applyTemplate = async (templateId: string) => {
    await wv.locator('[data-testid="pipeline-editor-tab-editor"]').first().click();
    await wv.locator('[data-testid="pipeline-editor-templates"]').first().click();
    await wv.locator(`[data-testid="pipeline-template-${templateId}"]`).first().click();
  };
  const viewer = wv.locator('[data-testid="megane-viewer"]');
  const atomCount = async () => Number(await viewer.getAttribute("data-atom-count"));
  const loaderFileName = wv.locator('[data-testid="load-structure-filename"]').first();

  await applyTemplate("solid");
  await expect.poll(atomCount, { timeout: 30_000 }).toBe(135);
  await expect(loaderFileName).toHaveText("perovskite_srtio3_3x3x3.xyz");

  await applyTemplate("molecule");
  await expect.poll(atomCount, { timeout: 30_000 }).toBe(3024);
  await expect(loaderFileName).toHaveText("caffeine_water.pdb");
  await expect
    .poll(async () => Number(await viewer.getAttribute("data-total-frames")), { timeout: 30_000 })
    .toBeGreaterThan(1);
});

test("render export is saved through the extension-host saveFile bridge", async ({ page }) => {
  // In MEGANE_E2E_MODE the extension host skips the native save dialog and
  // writes next to the open document, so the export lands in the workspace.
  const exported = join(WORKSPACE, "megane-render.png");
  rmSync(exported, { force: true });

  const wv = await openVscodeFile(page, { port: PORT, file: "1crn.pdb" });
  await assertDomContract(wv, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "vscode" }),
  ]);

  await openRenderModal(wv);
  await wv.locator('[data-testid="render-modal-export"]').click();

  await expect
    .poll(() => existsSync(exported), {
      message: "expected the extension host to write megane-render.png into the workspace",
      timeout: 60_000,
    })
    .toBe(true);
});

/**
 * Regression test for issue #599: "Cannot find rendered GIF file".
 *
 * PNG/MP4 export worked in the VSCode webview while GIF silently hung at 80%,
 * because GIF is the only export that spawns a Web Worker: gif.js loaded its
 * worker from a URL the webview could not serve, and it never listens for the
 * worker's onerror, so no Blob was produced and the saveFile bridge (and with
 * it the save dialog) was never reached.
 *
 * This asserts the file actually lands on disk. It only holds inside a real
 * webview — the host CSP, the `vscode-webview` origin, and the built bundle's
 * asset URLs are all part of the bug — so it cannot be moved to a unit test or
 * to the webapp project, which serves from the origin root and never failed.
 */
test("GIF export reaches the saveFile bridge (issue #599)", async ({ page }) => {
  const exported = join(WORKSPACE, "megane-render.gif");
  rmSync(exported, { force: true });

  // A trajectory is required — the Animation tab is disabled for single-frame
  // structures.
  const wv = await openVscodeFile(page, { port: PORT, file: "water_multiframe.xyz" });
  await assertDomContract(wv, [...defaultViewerContract({ context: "vscode" })]);

  const viewer = wv.locator('[data-testid="megane-viewer"]');
  expect(Number(await viewer.getAttribute("data-total-frames"))).toBeGreaterThan(1);

  await openRenderModal(wv);
  await useSmallGifExport(wv);

  await wv.locator('[data-testid="render-modal-export"]').click();

  await expect
    .poll(() => (existsSync(exported) ? statSync(exported).size : 0), {
      message:
        "expected the extension host to write megane-render.gif into the workspace — " +
        "an empty poll means gif.js never finished encoding (the #599 hang)",
      timeout: 180_000,
    })
    .toBeGreaterThan(100);

  expectGifFile(exported);
});
