/**
 * JupyterLab DocWidget E2E (M4).
 *
 * Opens a .pdb file directly via the megane DocWidget (the "MeganeReactView"
 * code path, not the anywidget/notebook path). Tests that the same
 * MeganeViewer renders correctly under JupyterLab and that the
 * "data-megane-context" attribute is set to "jupyterlab-doc" — proving the
 * test will catch a regression where the host context is misreported.
 */

import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { test, expect, type Page } from "playwright/test";
import {
  assertDomContract,
  defaultViewerContract,
  expectFullPageMatch,
  expectViewerRegionMatch,
  getReadyState,
} from "./lib/setup";
import {
  startJupyterLab,
  stopJupyterLab,
  openLabFile,
  type JupyterLabHandle,
} from "./lib/hosts/jupyterlab";
import { expectGifFile, openRenderModal, useSmallGifExport } from "./lib/render-modal";
import { expectTooltipNearCursor } from "./lib/tooltip";
import { expectCalloutOnTarget, readCallout, tourStepTo } from "./lib/tour";

const PLATFORM = "jupyterlab-doc";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..");
const NOTEBOOK_DIR = join(REPO, "tests", "e2e", "notebooks");
const PORT = Number(process.env.MEGANE_LAB_DOC_PORT ?? 18889);
const TOKEN = "megane-e2e-doc";

interface DocFormatFixture {
  id: string;
  file: string;
  expectedAtoms?: number;
  /** When true, assert that data-total-frames is > 0 (trajectory rendering). */
  expectTrajectory?: boolean;
}

const FORMATS: DocFormatFixture[] = [
  { id: "pdb-1crn", file: "1crn.pdb", expectedAtoms: 327 },
  { id: "gro-water", file: "water.gro" },
  { id: "xyz-perovskite", file: "perovskite_srtio3.xyz" },
  { id: "mol-methane", file: "methane.mol" },
  { id: "sdf-ethanol", file: "ethanol.sdf" },
  { id: "cif-nacl", file: "nacl.cif" },
  { id: "lammps-water", file: "water.lammps" },
  { id: "xyz-water-multiframe", file: "water_multiframe.xyz", expectTrajectory: true },
  { id: "traj-water", file: "water.traj", expectTrajectory: true },
];

/** A `.megane.json` that opens 1crn.pdb, for the Pipeline Viewer. */
const CRN_PIPELINE = "crn.megane.json";
const CRN_PIPELINE_JSON = {
  version: 3,
  nodes: [
    { id: "load-1", type: "load_structure", fileName: "1crn.pdb", position: { x: 0, y: 0 } },
    { id: "viewport-1", type: "viewport", position: { x: 400, y: 0 } },
  ],
  edges: [
    { source: "load-1", sourceHandle: "particle", target: "viewport-1", targetHandle: "particle" },
  ],
};

/** LAMMPS files named LAMMPS-style (`lammpsPrefixExt`): by a leading keyword, or numbered. */
const LAMMPS_PREFIX_FILES = ["data.water", "dump.water", "water.data.001"];
/** `data.*` / `*.data.<n>` names no JupyterLab file type claims, holding something else. */
const FOREIGN_DATA_FILES = ["data.notes", "results.data.1"];
/** An ASE geometry optimization as BFGS writes it (#960). */
const OPTIMIZATION_TRAJ = "cu_slab_opt.traj";

let lab: JupyterLabHandle | null = null;

test.describe.configure({ timeout: 180_000 });

test.beforeAll(async () => {
  if (!existsSync(join(REPO, "wheel-share/data/share/jupyter/labextensions/megane-jupyterlab"))) {
    throw new Error("megane labextension not built. Run `npm run build:lab`.");
  }
  mkdirSync(NOTEBOOK_DIR, { recursive: true });
  for (const f of FORMATS) {
    copyFileSync(join(REPO, "tests", "fixtures", f.file), join(NOTEBOOK_DIR, f.file));
  }
  writeFileSync(join(NOTEBOOK_DIR, CRN_PIPELINE), JSON.stringify(CRN_PIPELINE_JSON, null, 2));
  for (const f of LAMMPS_PREFIX_FILES) {
    copyFileSync(join(REPO, "tests", "fixtures", f), join(NOTEBOOK_DIR, f));
  }
  copyFileSync(
    join(REPO, "tests", "fixtures", OPTIMIZATION_TRAJ),
    join(NOTEBOOK_DIR, OPTIMIZATION_TRAJ),
  );
  for (const f of FOREIGN_DATA_FILES) {
    writeFileSync(join(NOTEBOOK_DIR, f), "Run notes, not a LAMMPS data file.\n");
  }
  writeFileSync(join(NOTEBOOK_DIR, "data.json"), '{"atoms": 3}\n');
  lab = await startJupyterLab({
    port: PORT,
    token: TOKEN,
    notebookDir: NOTEBOOK_DIR,
    cwd: REPO,
    runtimeDir: "/tmp/megane-jupyter-doc-runtime",
  });
});

test.afterAll(() => {
  stopJupyterLab(lab);
  lab = null;
});

for (const f of FORMATS) {
  test(`DocWidget renders ${f.id} with jupyterlab-doc context`, async ({ page }) => {
    await openLabFile(page, { port: PORT, token: TOKEN, file: f.file });

    await assertDomContract(page, [
      ...defaultViewerContract({
        expectedAtoms: f.expectedAtoms,
        context: "jupyterlab-doc",
      }),
    ]);

    await expectFullPageMatch(page, PLATFORM, `${f.id}-doc`);
    await expectViewerRegionMatch(page, PLATFORM, `${f.id}-doc-viewer`);

    const viewer = page.locator('[data-testid="megane-viewer"]');
    const ctx = await viewer.getAttribute("data-megane-context");
    expect(ctx).toBe("jupyterlab-doc");

    if (f.expectTrajectory) {
      const totalFrames = Number(await viewer.getAttribute("data-total-frames"));
      expect(totalFrames, `${f.id}: expected trajectory frames`).toBeGreaterThan(0);
    }

    // The pipeline editor's LoadStructure node must reflect the file the
    // user actually opened, not the seed graph's literal default — guards
    // the bug PR-A2 fixed (clicking bond_change.traj while the pipeline
    // still showed caffeine_water.pdb).
    await expect(
      page.locator('[data-testid="load-structure-filename"]').first(),
      `${f.id}: load_structure node should display the opened file`,
    ).toHaveText(f.file);
  });
}

for (const file of LAMMPS_PREFIX_FILES) {
  test(`DocWidget opens LAMMPS's ${file} by its LAMMPS-style name`, async ({ page }) => {
    await openLabFile(page, { port: PORT, token: TOKEN, file });
    await assertDomContract(page, [
      ...defaultViewerContract({ expectedAtoms: 3, context: "jupyterlab-doc" }),
    ]);
    await expect(page.locator('[data-testid="load-structure-filename"]').first()).toHaveText(file);
  });
}

/**
 * The LAMMPS `data.*` pattern leaves a name another file type claims to that
 * file type, and the DocWidget hands a `data.*` that is not LAMMPS back to
 * the editor JupyterLab would otherwise use (`jupyterlab-megane/src/handOff.ts`).
 */
test("data.* files that are not LAMMPS open in JupyterLab's own editors", async ({ page }) => {
  await page.addInitScript(() => {
    (globalThis as { __MEGANE_TEST__?: boolean }).__MEGANE_TEST__ = true;
  });
  for (const file of FOREIGN_DATA_FILES) {
    await page.goto(`http://127.0.0.1:${PORT}/lab/tree/${file}?token=${TOKEN}&test=1&reset`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector("#jp-main-dock-panel", { timeout: 30_000 });

    // Megane claims the name, finds it is not LAMMPS and steps aside.
    const editor = page.locator(".jp-FileEditor");
    await expect(editor, file).toBeVisible({ timeout: 60_000 });
    await expect(editor, file).toContainText("Run notes, not a LAMMPS data file.");
    await expect(page.locator('[data-testid="megane-doc-root"]'), file).toHaveCount(0);
  }

  const firstFileTypes = await page.evaluate(() => {
    const app = (
      window as unknown as {
        jupyterapp: { docRegistry: { getFileTypesForPath(p: string): Array<{ name: string }> } };
      }
    ).jupyterapp;
    return [
      "data.water",
      "dump.water",
      "data.json",
      "data.notes",
      "water.data.001",
      "sample.data.json",
      "sample.data.1.json",
      "sample.data.xyz",
    ].map((p) => app.docRegistry.getFileTypesForPath(p)[0]?.name);
  });
  expect(firstFileTypes).toEqual([
    "megane-lammps-data",
    "megane-lammps-dump",
    // JupyterLab's own `.json` file type keeps `data.json`.
    "json",
    "megane-lammps-data",
    // Numbered data files (#957); a name's own extension still wins.
    "megane-lammps-data",
    "json",
    "json",
    "megane-xyz",
  ]);
});

/**
 * #960: opening an ASE optimization trajectory made the viewer unresponsive.
 * Its frames carry a FixAtoms constraint, tags and the calculator's results
 * besides the positions; every frame must load and stay reachable.
 */
test("DocWidget opens an ASE optimization .traj and steps through it", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: OPTIMIZATION_TRAJ });
  await assertDomContract(page, [
    ...defaultViewerContract({ expectedAtoms: 38, context: "jupyterlab-doc" }),
  ]);
  const viewer = page.locator('[data-testid="megane-viewer"]');
  await expect(viewer).toHaveAttribute("data-total-frames", "9");
  const seek = page.locator('[data-testid="playback-seekbar"]');
  await seek.focus();
  await page.keyboard.press("End");
  await expect(viewer).toHaveAttribute("data-current-frame", "8");
  await page.keyboard.press("Home");
  await expect(viewer).toHaveAttribute("data-current-frame", "0");
});

/**
 * The guided tour auto-starts in JupyterLab, where the viewer's panel moves
 * whenever a sidebar opens or a splitter is dragged: the window keeps its
 * size, so driver.js never re-placed the callout (#964).
 */
test("the guided tour's callout follows its control when a sidebar opens", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  // The pipeline panel hangs on the right edge of the main area, so the
  // right sidebar is the one that moves its rail.
  const toggleRightArea = () =>
    page.evaluate(() =>
      (
        window as unknown as { jupyterapp: { commands: { execute(id: string): Promise<unknown> } } }
      ).jupyterapp.commands.execute("application:toggle-right-area"),
    );
  // Start with the right sidebar closed, then open it mid-tour.
  if (await page.locator("#jp-right-stack").isVisible()) await toggleRightArea();
  await page.locator('[data-testid="pipeline-editor-guide"]').click();
  await tourStepTo(page, "Templates");
  const before = await readCallout(page);
  expectCalloutOnTarget(before);

  await toggleRightArea();
  await expect(page.locator("#jp-right-stack")).toBeVisible();
  await expect
    .poll(async () => (await readCallout(page)).target!.left)
    .toBeLessThan(before.target!.left - 100);
  await page.waitForTimeout(400);
  expectCalloutOnTarget(await readCallout(page));
});

/** Open the Templates menu and apply the template with this id. */
async function applyTemplate(page: Page, templateId: string): Promise<void> {
  await page.locator('[data-testid="pipeline-editor-tab-editor"]').click();
  await page.locator('[data-testid="pipeline-editor-templates"]').click();
  await page.locator(`[data-testid="pipeline-template-${templateId}"]`).click();
}

/**
 * A template swaps the graph *and* loads its own demo files, as in the webapp.
 * The DocWidget used to do only the first half: the graph named the
 * template's fixture while the file the user had opened stayed on screen.
 * Solid then Molecule: a plain structure, then one with a trajectory (the
 * XTC is a binary asset the labextension bundle has to emit and fetch).
 */
test("applying a template replaces the opened file with the template's scene", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  await assertDomContract(page, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "jupyterlab-doc" }),
  ]);
  const atomCount = async () => (await getReadyState(page)).atomCount;
  const loaderFileName = page.locator('[data-testid="load-structure-filename"]').first();
  const viewer = page.locator('[data-testid="megane-viewer"]');

  await applyTemplate(page, "solid");
  await expect.poll(atomCount, { timeout: 30_000 }).toBe(135);
  await expect(loaderFileName).toHaveText("perovskite_srtio3_3x3x3.xyz");

  await applyTemplate(page, "molecule");
  await expect.poll(atomCount, { timeout: 30_000 }).toBe(3024);
  await expect(loaderFileName).toHaveText("caffeine_water.pdb");
  await expect
    .poll(async () => Number(await viewer.getAttribute("data-total-frames")), { timeout: 30_000 })
    .toBeGreaterThan(1);
});

/** The `.megane.json` Pipeline Viewer mounts the same template loading. */
test("applying a template in the Pipeline Viewer loads the template's scene", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: CRN_PIPELINE });
  await expect
    .poll(async () => (await getReadyState(page)).atomCount, { timeout: 30_000 })
    .toBe(327);

  await applyTemplate(page, "solid");
  await expect
    .poll(async () => (await getReadyState(page)).atomCount, { timeout: 30_000 })
    .toBe(135);
  await expect(page.locator('[data-testid="load-structure-filename"]').first()).toHaveText(
    "perovskite_srtio3_3x3x3.xyz",
  );
});

/**
 * The structure viewer opens its file with a content-less document model
 * (jupyterlab-megane/src/rawModel.ts) and reads the bytes itself. Saving that
 * model would write an empty file, so it refuses to serialize: Ctrl+S on the
 * viewer tab must leave the file on disk byte-for-byte unchanged.
 */
test("saving the viewer tab never overwrites the file", async ({ page }) => {
  const onDisk = join(NOTEBOOK_DIR, "1crn.pdb");
  const before = readFileSync(onDisk);
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  await assertDomContract(page, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "jupyterlab-doc" }),
  ]);
  await page.locator('[data-testid="megane-viewer"]').click();
  await page.keyboard.press("Control+s");
  // Also through the command, which bypasses any focus handling.
  await page.evaluate(async () => {
    const app = (window as { jupyterapp?: { commands: { execute(id: string): Promise<unknown> } } })
      .jupyterapp;
    await app?.commands.execute("docmanager:save").catch(() => {});
  });
  await page.waitForTimeout(1_500);
  expect(readFileSync(onDisk).equals(before)).toBe(true);
});

/**
 * Regression: Lumino gives every dock panel `contain: strict`, which makes the
 * panel (not the viewport) the containing block of the `position: fixed`
 * hover tooltip, so it used to render a sidebar-and-menubar's distance away
 * from the cursor.
 */
test("hover tooltip renders beside the cursor", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  await assertDomContract(page, [
    ...defaultViewerContract({ expectedAtoms: 327, context: "jupyterlab-doc" }),
  ]);
  await expectTooltipNearCursor(page);
});

/** Open `file` in a tab of its own, or bring the tab it is open in to the front. */
async function showLabTab(page: Page, file: string) {
  // JupyterLab does not expose its app instance globally; the megane
  // labextension publishes it on `window.jupyterapp` only when the page
  // sets `__MEGANE_TEST__=true` (set by `openLabFile`).
  const opened = await page.evaluate(async (fileName) => {
    const w = window as unknown as {
      jupyterapp?: { commands: { execute: (id: string, args?: unknown) => Promise<unknown> } };
    };
    if (!w.jupyterapp) return false;
    await w.jupyterapp.commands.execute("docmanager:open", {
      path: fileName,
      factory: "Megane Molecular Viewer",
    });
    return true;
  }, file);
  expect(opened, "labextension must expose window.jupyterapp under __MEGANE_TEST__").toBe(true);
}

/**
 * Regression: opening a second structure file after a first one used to
 * leave the pipeline store both tabs shared in an inconsistent state. Each tab
 * has stores of its own (`jupyterlab-megane/src/tabStores.ts`).
 */
test("DocWidget recovers when switching between two open files", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  await showLabTab(page, "water.gro");

  // Wait for a second viewer instance to mount and report a non-zero atom count.
  await page.waitForFunction(
    () => {
      const viewers = document.querySelectorAll('[data-testid="megane-viewer"]');
      if (viewers.length < 2) return false;
      const last = viewers[viewers.length - 1];
      const atoms = Number(last?.getAttribute("data-atom-count") ?? "0");
      return atoms > 0;
    },
    null,
    { timeout: 30_000 },
  );

  // The currently-visible tab's atom count must reflect water.gro, not 1crn.
  // We can't directly identify visibility, but Jupyter sets the active tab
  // as the last-rendered widget — assert any visible viewer reports the
  // small water.gro atom count instead of 1crn's 327.
  const visibleAtoms = await page.evaluate(() => {
    const viewers = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="megane-viewer"]'),
    );
    const visible = viewers.find((v) => v.offsetParent !== null);
    return Number(visible?.getAttribute("data-atom-count") ?? "0");
  });
  expect(visibleAtoms, "second-opened file should drive the visible viewer").toBeGreaterThan(0);
  expect(visibleAtoms).not.toBe(327);
});

/**
 * A large file's frames are read from the file while they play. Another tab
 * opened over it must not end that.
 */
test("a streamed trajectory still plays after another tab was in front", async ({ page }) => {
  await page.addInitScript(() => {
    // Stream this 3-frame file, which is far below the size it takes.
    (globalThis as { __MEGANE_LAZY_XTC__?: boolean }).__MEGANE_LAZY_XTC__ = true;
  });
  await openLabFile(page, { port: PORT, token: TOKEN, file: "water_multiframe.xyz" });
  const viewer = page.locator('[data-testid="megane-viewer"]:visible');
  await expect(viewer).toHaveAttribute("data-total-frames", "3");

  await showLabTab(page, "water.gro");
  await expect(viewer).toHaveAttribute("data-total-frames", "0");
  await showLabTab(page, "water_multiframe.xyz");
  await expect(viewer).toHaveAttribute("data-total-frames", "3");

  await page.locator('[data-testid="playback-seekbar"]:visible').focus();
  await page.keyboard.press("End");
  await expect(viewer).toHaveAttribute("data-current-frame", "2");
  // The decoded frame, not only the timeline's position: the first tab's
  // stores are the ones the test hook points at.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { __megane_test_playback_store: playback } = window as unknown as {
          __megane_test_playback_store: {
            getState(): { currentFrameData: { frameId: number; positions: Float32Array } | null };
          };
        };
        const frame = playback.getState().currentFrameData;
        return frame && [frame.frameId, Math.round(frame.positions[0] * 100)];
      }),
    )
    .toEqual([2, 2]);
});

/**
 * The tabs behind the one in front stay on the page, and so do their key
 * handlers. React Flow, for one, takes the delete keys of the whole page.
 */
test("keys act on the tab in front, not on those behind it", async ({ page }) => {
  const viewer = page.locator('[data-testid="megane-viewer"]:visible');
  const bonds = viewer.locator('[data-testid="pipeline-node-add_bond"]');
  /** Select the Add Bonds node of the tab in front, once its trajectory is there. */
  const selectBonds = async (frames: string) => {
    await expect(viewer).toHaveAttribute("data-total-frames", frames);
    if ((await viewer.getByTestId("panel-pipeline").getAttribute("data-collapsed")) === "true") {
      await viewer.getByTestId("panel-pipeline-toggle").click();
    }
    await viewer.getByTestId("pipeline-editor-tab-editor").click();
    await bonds.click();
    await expect(viewer.locator(".react-flow__node.selected")).toHaveCount(1);
  };
  await openLabFile(page, { port: PORT, token: TOKEN, file: "water_multiframe.xyz" });
  await selectBonds("3");
  await showLabTab(page, "water.traj");
  await selectBonds("5");

  await page.keyboard.press("Delete");
  await expect(bonds).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowRight");
  await expect(viewer).toHaveAttribute("data-current-frame", "1");

  await showLabTab(page, "water_multiframe.xyz");
  await expect(bonds).toHaveCount(1);
  await expect(viewer).toHaveAttribute("data-current-frame", "0");
});

/**
 * The Load Structure node's "Open from server..." browses the Jupyter server's
 * files (the Contents API) — the files the browser's own dialog can't reach
 * when JupyterLab runs on another machine — and loads the chosen one.
 */
test("Load Structure opens a file from the Jupyter server", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: "1crn.pdb" });
  const viewer = page.locator('[data-testid="megane-viewer"]');
  await expect(viewer).toHaveAttribute("data-atom-count", "327");

  // The pipeline panel starts collapsed in a narrow editor pane.
  const panel = page.locator('[data-testid="panel-pipeline"]').first();
  if ((await panel.getAttribute("data-collapsed")) === "true") {
    await page.locator('[data-testid="panel-pipeline-toggle"]').first().click();
  }
  await page.locator('[data-testid="pipeline-editor-tab-editor"]').first().click();
  await page.locator('[data-testid="pipeline-node-load_structure"]').first().click();
  const button = page.locator('[data-testid="load-structure-remote"]').first();
  await expect(button).toHaveText("Open from server...");
  await button.click();

  const dialog = page.locator('[data-testid="remote-file-dialog"]');
  await expect(dialog).toBeVisible();
  const water = dialog.locator('[data-testid="remote-file-dialog-entry"][data-name="water.gro"]');
  await expect(water).toBeEnabled();
  await water.dblclick();
  await expect(dialog).toHaveCount(0);

  await expect(page.locator('[data-testid="load-structure-filename"]').first()).toHaveText(
    "water.gro",
  );
  await expect.poll(async () => Number(await viewer.getAttribute("data-atom-count"))).not.toBe(327);
});

/**
 * Regression test for issue #497 — the JupyterLab half of the GIF-export bug
 * whose VSCode twin is #599 (see tests/e2e/vscode.spec.ts).
 *
 * gif.js encodes in a Web Worker, and the labextension serves its assets from
 * a different base path than the document, so resolving that worker as a URL
 * used to 404 and feed gif.js an HTML error page. gif.js never listens for its
 * worker's onerror, so the encode froze at 80% and produced no download at all.
 * The unit tests pin the worker-source contract; only a real browser proves the
 * bundled labextension can actually finish an encode.
 */
test("GIF export completes in the DocWidget (issue #497)", async ({ page }) => {
  await openLabFile(page, { port: PORT, token: TOKEN, file: "water_multiframe.xyz" });

  const viewer = page.locator('[data-testid="megane-viewer"]').last();
  await expect(viewer).toHaveAttribute("data-megane-context", "jupyterlab-doc");
  expect(Number(await viewer.getAttribute("data-total-frames"))).toBeGreaterThan(1);

  // Export failures surface as an alert(); report its text rather than waiting
  // out the download timeout.
  let exportError: string | null = null;
  page.on("dialog", (dialog) => {
    exportError = dialog.message();
    void dialog.dismiss();
  });

  await openRenderModal(page);
  await useSmallGifExport(page);

  const download = page.waitForEvent("download", { timeout: 120_000 });
  await page.locator('[data-testid="render-modal-export"]').click();

  const file = await download;
  expect(exportError, `export alert: ${exportError}`).toBeNull();
  expect(file.suggestedFilename()).toBe("megane-render.gif");
  expectGifFile(await file.path());
});
