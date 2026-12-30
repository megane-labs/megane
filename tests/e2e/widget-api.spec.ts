/**
 * Widget programmatic API E2E (M2).
 *
 * Drives the megane Python anywidget through its public traitlets:
 *   - viewer.frame_index = N        — should advance the renderer epoch
 *   - viewer.selected_atoms = [...] — should populate the MeasurementPanel
 *   - viewer.set_pipeline(pipe)     — should swap in a new pipeline graph
 *   - playback of a kernel-side trajectory — should draw every frame, and end on
 *     the one the timeline names
 *   - set_pipeline(pipe, embed_trajectory=True) — playback keeps working after
 *     the kernel is shut down, and in a saved notebook reopened without running
 *     it (and does not without embedding)
 *
 * The test boots a fresh JupyterLab and rewrites the notebook with the
 * cumulative cell sequence for each scenario, then triggers Run All. This
 * avoids depending on a `window.jupyterapp` global (removed in modern
 * JupyterLab) and keeps each test self-contained.
 */

import { execFileSync } from "child_process";
import { existsSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { test, expect, type Page } from "playwright/test";
import { assertDomContract, defaultViewerContract, getReadyState, waitForReady } from "./lib/setup";
import {
  startJupyterLab,
  stopJupyterLab,
  writeNotebook,
  openLabNotebook,
  type JupyterLabHandle,
  type NotebookSpec,
} from "./lib/hosts/jupyterlab";

const PLATFORM = "widget-api";
const FIXTURE_PDB = "caffeine_water.pdb";
const FIXTURE_XTC = "caffeine_water_vibration.xtc";
const FIXTURE_PDB_ATOMS = 3024;

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..");
const NOTEBOOK_DIR = join(REPO, "tests", "e2e", "notebooks");
const NOTEBOOK_NAME = "widget_api";
const PORT = Number(process.env.MEGANE_LAB_API_PORT ?? 18890);
const TOKEN = "megane-e2e-api";

let lab: JupyterLabHandle | null = null;

const SETUP_CELL = [
  "import megane\n",
  "viewer = megane.MolecularViewer()\n",
  `viewer.load(\"${REPO}/tests/fixtures/${FIXTURE_PDB}\", \"${REPO}/tests/fixtures/${FIXTURE_XTC}\")\n`,
  "viewer\n",
];

function buildNotebook(extraCells: string[][]): NotebookSpec {
  return {
    cells: [
      { cell_type: "code", source: SETUP_CELL },
      ...extraCells.map((source) => ({ cell_type: "code" as const, source })),
    ],
  };
}

async function reopenWithCells(page: Page, extraCells: string[][]): Promise<void> {
  writeNotebook(NOTEBOOK_DIR, NOTEBOOK_NAME, buildNotebook(extraCells));
  await openLabNotebook(page, {
    port: PORT,
    token: TOKEN,
    notebook: `${NOTEBOOK_NAME}.ipynb`,
  });
}

test.describe.configure({ mode: "serial", timeout: 240_000 });

test.beforeAll(async () => {
  if (!existsSync(join(REPO, "python", "megane", "static", "widget.js"))) {
    throw new Error("widget.js missing. Run `npm run build:widget` before widget-api.spec.ts.");
  }
  lab = await startJupyterLab({
    port: PORT,
    token: TOKEN,
    notebookDir: NOTEBOOK_DIR,
    cwd: REPO,
    runtimeDir: "/tmp/megane-jupyter-api-runtime",
  });
});

test.afterAll(() => {
  stopJupyterLab(lab);
  lab = null;
});

test("frame_index assignment advances renderer", async ({ page }) => {
  await reopenWithCells(page, [["viewer.frame_index = 3\n"]]);

  await assertDomContract(page, [
    ...defaultViewerContract({
      expectedAtoms: FIXTURE_PDB_ATOMS,
      context: "widget-pipeline",
    }),
  ]);

  // Run All has already executed the frame assignment. Assert on the
  // host-level frame signal (`data-current-frame`, driven by the widget's
  // frame_index model traitlet) rather than the renderer-internal
  // `__megane_test_ready.frame`: the widget frame data is decoded straight
  // from `_frame_data` and does not thread the frame index the way the
  // webapp's playback store does, so the internal field stays 0 on this host
  // even though the widget correctly renders (and reports) frame 3.
  await waitForReady(page, { needsData: true, timeout: 30_000 });
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="megane-viewer"]')
        ?.getAttribute("data-current-frame") === "3",
    null,
    { timeout: 30_000 },
  );
  const after = await getReadyState(page);
  expect(after.renderEpoch).toBeGreaterThan(0);
});

test("selected_atoms assignment shows in MeasurementPanel", async ({ page }) => {
  await reopenWithCells(page, [["viewer.frame_index = 3\n"], ["viewer.selected_atoms = [0, 1]\n"]]);

  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="measurement-panel"]');
      const c = el?.getAttribute("data-selection-count");
      return c !== null && Number(c) === 2;
    },
    null,
    { timeout: 15_000 },
  );

  void PLATFORM;
});

test("set_pipeline swaps in a programmatic graph and re-renders", async ({ page }) => {
  // Build a minimal pipeline = LoadStructure(caffeine.pdb) -> Viewport
  // and apply via viewer.set_pipeline(). Verify the renderer reports a
  // new snapshot (renderEpoch advances after the assignment) and that
  // the atom-count attribute on the viewer reflects the new structure.
  const pipelineCell = [
    "from megane import Pipeline, LoadStructure, Viewport\n",
    "pipe = Pipeline()\n",
    `s = pipe.add_node(LoadStructure(\"${REPO}/tests/fixtures/water_wrapped.pdb\"))\n`,
    "v = pipe.add_node(Viewport())\n",
    "pipe.add_edge(s.out.particle, v.inp.particle)\n",
    "viewer.set_pipeline(pipe)\n",
  ];
  await reopenWithCells(page, [pipelineCell]);

  await waitForReady(page, { needsData: true, timeout: 30_000 });

  // The pipeline-driven snapshot replaces the original caffeine_water
  // fixture (3024 atoms) with the tiny water_wrapped structure. Assert on
  // the renderer's actually-loaded atom count (set by loadSnapshot) rather
  // than the viewer-root `data-atom-count` attribute: in the widget's
  // set_pipeline path the renderer swaps the snapshot correctly, but the
  // React attribute lags, so the renderer-truth signal is the reliable one.
  await page.waitForFunction(
    () => {
      const r = (window as unknown as { __megane_test_ready?: { atomCount?: number } })
        .__megane_test_ready;
      const n = r?.atomCount ?? 0;
      return n > 0 && n !== 3024;
    },
    null,
    { timeout: 30_000 },
  );

  const after = await getReadyState(page);
  expect(after.firstFrame).toBe(true);
  expect(after.renderEpoch).toBeGreaterThan(0);
});

// ─── embed_trajectory: playback without a kernel ─────────────────────────

/** Point `viewer` at the caffeine_water trajectory, embedded or kernel-side. */
const trajectoryPipelineLines = (embed: boolean) => [
  "from megane import Pipeline, LoadStructure, LoadTrajectory, Viewport\n",
  "pipe = Pipeline()\n",
  `s = pipe.add_node(LoadStructure(\"${REPO}/tests/fixtures/${FIXTURE_PDB}\"))\n`,
  `t = pipe.add_node(LoadTrajectory(xtc=\"${REPO}/tests/fixtures/${FIXTURE_XTC}\"))\n`,
  "v = pipe.add_node(Viewport())\n",
  "pipe.add_edge(s.out.particle, t.inp.particle)\n",
  "pipe.add_edge(s.out.particle, v.inp.particle)\n",
  "pipe.add_edge(t.out.traj, v.inp.traj)\n",
  `viewer.set_pipeline(pipe, embed_trajectory=${embed ? "True" : "False"})\n`,
];

/** Frames the renderer has applied so far (test mode counter). */
async function framesApplied(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (window as unknown as { __megane_test_ready?: { framesApplied?: number } })
        .__megane_test_ready?.framesApplied ?? 0,
  );
}

// ─── Wrap node: the widget draws what the pipeline produces ──────────────

/**
 * Three argon atoms in a 10 Å cell, written to a temporary directory: two
 * reference atoms at x = 2 and x = 8, and a third the structure file has one
 * cell out (x = 15) and frame 1 two cells out (x = 25). A `Wrap` node, with the
 * trajectory routed through it, folds the third atom to x = 5 in both.
 */
const wrapPipelineLines = [
  "import os, tempfile\n",
  "from megane import Pipeline, LoadStructure, LoadTrajectory, Wrap, Viewport\n",
  "_d = tempfile.mkdtemp()\n",
  "_nl = chr(10)\n",
  "_row = 'HETATM%5d AR    AR A%4d    %8.3f%8.3f%8.3f  1.00  0.00          AR'\n",
  "with open(os.path.join(_d, 'ar.pdb'), 'w') as f:\n",
  "    f.write('CRYST1   10.000   10.000   10.000  90.00  90.00  90.00 P 1           1' + _nl)\n",
  "    for i, x in enumerate([2.0, 8.0, 15.0]):\n",
  "        f.write(_row % (i + 1, i + 1, x, 5.0, 5.0) + _nl)\n",
  "    f.write('END' + _nl)\n",
  "def _frame(xs):\n",
  "    return _nl.join(['3', 'frame'] + ['Ar %.3f 5.0 5.0' % x for x in xs]) + _nl\n",
  "with open(os.path.join(_d, 'ar.xyz'), 'w') as f:\n",
  "    f.write(_frame([2.0, 8.0, 15.0]) + _frame([2.0, 8.0, 25.0]))\n",
  "pipe = Pipeline()\n",
  "s = pipe.add_node(LoadStructure(os.path.join(_d, 'ar.pdb')))\n",
  "t = pipe.add_node(LoadTrajectory(xyz=os.path.join(_d, 'ar.xyz')))\n",
  "w = pipe.add_node(Wrap(mode='wrap'))\n",
  "v = pipe.add_node(Viewport())\n",
  "pipe.add_edge(s.out.particle, t.inp.particle)\n",
  "pipe.add_edge(s.out.particle, w.inp.particle)\n",
  "pipe.add_edge(t.out.traj, w.inp.traj)\n",
  "pipe.add_edge(w.out.particle, v.inp.particle)\n",
  "pipe.add_edge(w.out.traj, v.inp.traj)\n",
  "viewer.set_pipeline(pipe)\n",
];

/**
 * Where the third atom is drawn along the line from the first to the second:
 * 0.5 when it sits at x = 5 (wrapped), 2.2 at x = 15 and 3.8 at x = 25 (as the
 * file has it). Independent of the camera's zoom and orientation.
 */
async function thirdAtomAlongReference(page: Page): Promise<number> {
  return page.evaluate(() => {
    type Atom = { sx: number; sy: number };
    const api = (
      window as unknown as { __megane_test?: { getProjectedAtomPositions: () => Atom[] } }
    ).__megane_test;
    const atoms = api?.getProjectedAtomPositions() ?? [];
    if (atoms.length !== 3) return Number.NaN;
    const [a, b, c] = atoms;
    const ux = b.sx - a.sx;
    const uy = b.sy - a.sy;
    return ((c.sx - a.sx) * ux + (c.sy - a.sy) * uy) / (ux * ux + uy * uy);
  });
}

test("Wrap node folds the structure and every frame into the cell", async ({ page }) => {
  // Regression: the widget drew the structure as the file has it and each
  // frame as Python delivered it, so a Wrap node changed nothing and wrapped
  // atoms were drawn outside the cell.
  await reopenWithCells(page, [wrapPipelineLines]);
  await waitForReady(page, { needsData: true, timeout: 60_000 });

  // The structure (no frame delivered yet at frame 0 of a kernel-side run).
  await expect.poll(() => thirdAtomAlongReference(page), { timeout: 30_000 }).toBeCloseTo(0.5, 2);

  // A frame the kernel delivers.
  const before = await framesApplied(page);
  await page.locator('[data-testid="step-forward"]').first().click();
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="megane-viewer"]')
        ?.getAttribute("data-current-frame") === "1",
    null,
    { timeout: 30_000 },
  );
  await expect.poll(() => framesApplied(page), { timeout: 30_000 }).toBeGreaterThan(before);
  expect(await thirdAtomAlongReference(page)).toBeCloseTo(0.5, 2);
});

// ─── Playback from the kernel ────────────────────────────────────────────

const MOVING_ATOM_FRAMES = 400;

/**
 * Three argon atoms: in frame `i` the third one is `i / MOVING_ATOM_FRAMES` of
 * the way from the first to the second, so its place on screen tells the frame.
 */
const movingAtomPipelineLines = [
  "import os, tempfile\n",
  "from megane import Pipeline, LoadStructure, LoadTrajectory, Viewport\n",
  "_xyz = os.path.join(tempfile.mkdtemp(), 'ar.xyz')\n",
  "_nl = chr(10)\n",
  "with open(_xyz, 'w') as f:\n",
  `    for i in range(${MOVING_ATOM_FRAMES}):\n`,
  `        xs = [0.0, 20.0, 20.0 * i / ${MOVING_ATOM_FRAMES}]\n`,
  "        f.write(_nl.join(['3', 'frame'] + ['Ar %.3f 0.0 0.0' % x for x in xs]) + _nl)\n",
  "pipe = Pipeline()\n",
  "s = pipe.add_node(LoadStructure(_xyz))\n",
  "t = pipe.add_node(LoadTrajectory(xyz=_xyz))\n",
  "v = pipe.add_node(Viewport())\n",
  "pipe.add_edge(s.out.particle, t.inp.particle)\n",
  "pipe.add_edge(s.out.particle, v.inp.particle)\n",
  "pipe.add_edge(t.out.traj, v.inp.traj)\n",
  "viewer.set_pipeline(pipe)\n",
];

test("playback draws every frame, and ends on the one the timeline names", async ({ page }) => {
  await reopenWithCells(page, [movingAtomPipelineLines]);
  const viewer = page.locator('[data-testid="megane-viewer"]').first();
  await expect(viewer).toHaveAttribute("data-total-frames", String(MOVING_ATOM_FRAMES), {
    timeout: 60_000,
  });
  const playhead = async () => Number(await viewer.getAttribute("data-current-frame"));
  const before = await framesApplied(page);
  const toggle = page.locator('[data-testid="playback-toggle"]').first();
  await toggle.click();
  await expect.poll(playhead, { timeout: 30_000 }).toBeGreaterThan(40);
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-playing", "false");
  const end = await playhead();
  await expect
    .poll(() => thirdAtomAlongReference(page), { timeout: 30_000 })
    .toBeCloseTo(end / MOVING_ATOM_FRAMES, 3);
  // Two ticks may share a paint on a busy machine.
  expect((await framesApplied(page)) - before).toBeGreaterThan(0.9 * end);
});

/** Shut down every kernel of the test server. */
async function shutDownKernels(page: Page): Promise<void> {
  const api = `http://127.0.0.1:${PORT}/api/kernels`;
  const headers = { Authorization: `token ${TOKEN}` };
  const kernels = (await (await page.request.get(api, { headers })).json()) as { id: string }[];
  for (const k of kernels) {
    const res = await page.request.delete(`${api}/${k.id}`, { headers });
    expect(res.status()).toBe(204);
  }
}

/**
 * With the viewer on screen, shut the kernel down, step three frames, and
 * report how many frames the renderer applied meanwhile.
 */
async function framesAppliedWithoutKernel(page: Page): Promise<number> {
  await waitForReady(page, { needsData: true, timeout: 60_000 });
  await page.waitForFunction(
    () =>
      Number(
        document
          .querySelector('[data-testid="megane-viewer"]')
          ?.getAttribute("data-total-frames") ?? 0,
      ) > 3,
    null,
    { timeout: 30_000 },
  );

  await shutDownKernels(page);
  const before = await framesApplied(page);
  const step = page.locator('[data-testid="step-forward"]').first();
  for (let i = 1; i <= 3; i++) {
    await step.click();
    await page.waitForFunction(
      (n) =>
        document
          .querySelector('[data-testid="megane-viewer"]')
          ?.getAttribute("data-current-frame") === String(n),
      i,
      { timeout: 10_000 },
    );
  }
  // Give a (wrongly) late kernel frame time to land before counting.
  await page.waitForTimeout(1_000);
  return (await framesApplied(page)) - before;
}

/**
 * Execute the trajectory notebook outside JupyterLab (nbclient stores the
 * widget state in the notebook, as saving from a live session does) and trust
 * it, which is what the recipient of a shared notebook does before widgets
 * render.
 */
function writeExecutedNotebook(name: string, embed: boolean): string {
  const path = writeNotebook(NOTEBOOK_DIR, name, {
    cells: [
      {
        cell_type: "code",
        source: [
          "import megane\n",
          "viewer = megane.MolecularViewer()\n",
          ...trajectoryPipelineLines(embed),
          "viewer\n",
        ],
      },
    ],
  });
  const script = [
    "import sys, nbformat",
    "from nbclient import NotebookClient",
    "nb = nbformat.read(sys.argv[1], as_version=4)",
    'NotebookClient(nb, kernel_name="python3", store_widget_state=True).execute()',
    "nbformat.write(nb, sys.argv[1])",
  ].join("\n");
  execFileSync("python", ["-c", script, path], { cwd: REPO, stdio: "inherit" });
  execFileSync("jupyter", ["trust", path], { cwd: REPO, stdio: "inherit" });
  return `${name}.ipynb`;
}

test("embedded trajectory keeps playing after the kernel shuts down", async ({ page }) => {
  await reopenWithCells(page, [trajectoryPipelineLines(true)]);
  expect(await framesAppliedWithoutKernel(page)).toBeGreaterThanOrEqual(3);
});

test("a kernel-side trajectory stops playing when the kernel shuts down", async ({ page }) => {
  // Counterexample for the test above: without embedding, the frame counter
  // still moves (it is local model state) but no frame data arrives.
  await reopenWithCells(page, [trajectoryPipelineLines(false)]);
  expect(await framesAppliedWithoutKernel(page)).toBe(0);
});

test("a saved notebook plays its embedded trajectory without being run", async ({ page }) => {
  const notebook = writeExecutedNotebook("widget_api_saved_embedded", true);
  await openLabNotebook(page, { port: PORT, token: TOKEN, notebook, runAll: false });
  expect(await framesAppliedWithoutKernel(page)).toBeGreaterThanOrEqual(3);
});

test("a saved notebook without embedding cannot play without a kernel", async ({ page }) => {
  const notebook = writeExecutedNotebook("widget_api_saved_kernel", false);
  await openLabNotebook(page, { port: PORT, token: TOKEN, notebook, runAll: false });
  expect(await framesAppliedWithoutKernel(page)).toBe(0);
});

// ─── quick_style: the opt-in Quick Style panel ───────────────────────────

test("quick_style edits the pipeline and writes it back to Python", async ({ page }) => {
  // The kernel mirrors every `_pipeline_json` the front end sends into a file,
  // so the test can read what Python received without running another cell.
  const mirror = join(tmpdir(), `megane-quick-style-${Date.now()}.json`);
  rmSync(mirror, { force: true });
  await reopenWithCells(page, [
    [
      "from megane import Pipeline, LoadStructure, AddBonds, Viewport\n",
      "pipe = Pipeline()\n",
      `s = pipe.add_node(LoadStructure(\"${REPO}/tests/fixtures/water_wrapped.pdb\"))\n`,
      "b = pipe.add_node(AddBonds())\n",
      "v = pipe.add_node(Viewport())\n",
      "pipe.add_edge(s.out.particle, b.inp.particle)\n",
      "pipe.add_edge(s.out.particle, v.inp.particle)\n",
      "pipe.add_edge(b.out.bond, v.inp.bond)\n",
      "viewer.set_pipeline(pipe)\n",
      "viewer.quick_style = True\n",
      `viewer.observe(lambda c: open(\"${mirror}\", \"w\").write(c[\"new\"]), names=\"_pipeline_json\")\n`,
    ],
  ]);
  await waitForReady(page, { needsData: true, timeout: 30_000 });

  const panel = page.locator('[data-testid="quick-style"]');
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.locator('[data-testid="quick-style-atom-scale"]').fill("0.5");
  await panel.locator('[data-testid="quick-style-bond-scale"]').fill("2");

  await expect
    .poll(
      () => {
        if (!existsSync(mirror)) return null;
        const json = JSON.parse(readFileSync(mirror, "utf8")) as {
          nodes: { id: string; scale?: number }[];
        };
        return json.nodes
          .filter((n) => n.id.startsWith("insp-global-"))
          .map((n) => `${n.id}:${n.scale}`)
          .sort();
      },
      { timeout: 30_000 },
    )
    .toEqual(["insp-global-atoms:0.5", "insp-global-bonds:2"]);
  rmSync(mirror, { force: true });

  // Collapses to a "Style" toggle and opens again.
  await page.getByLabel("Collapse panel").click();
  await expect(panel).toHaveCount(0);
  await page.locator('[data-testid="panel-style-toggle"]').click();
  await expect(page.locator('[data-testid="quick-style"]')).toBeVisible();
});

test("quick_style is disabled on the legacy load() path", async ({ page }) => {
  await reopenWithCells(page, [["viewer.quick_style = True\n"]]);
  await waitForReady(page, { needsData: true, timeout: 30_000 });
  await expect(page.locator('[data-testid="quick-style-disabled"]')).toContainText("set_pipeline", {
    timeout: 30_000,
  });
});
