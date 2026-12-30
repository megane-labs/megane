/**
 * Jupyter widget opening profiler: what it takes to show a
 * `megane.MolecularViewer` in a real JupyterLab.
 *
 * Every viewer brings the widget's code along (`widget.js` is part of its
 * state), so this measures the bundle as much as the drawing. Per build and
 * run it displays MEGANE_PERF_VIEWERS viewers of one structure from a fresh
 * notebook and reports
 *   - shown    : from creating the first viewer to the first picture in the last (ms)
 *   - received : what the kernel sent to the page for them (MB)
 *   - task     : the longest main-thread task (ms)
 *   - memory   : what they add to the memory of the page's process (MB, Linux only)
 *
 * Usage (after `maturin develop --release` and `npm run build:widget`):
 *   PATH="$(pwd)/.venv/bin:$PATH" MEGANE_PERF_STRUCTURE=<file> \
 *   [MEGANE_PERF_BUILDS=base=<widget.js>,head=<widget.js>] \
 *   [MEGANE_PERF_VIEWERS=1] [MEGANE_PERF_RUNS=3] \
 *   npx playwright test -c tests/e2e/perf/playwright.perf.config.ts widget-open
 */
import { test, type Browser } from "playwright/test";
import { mkdtempSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import { tmpdir } from "os";
import { join } from "path";
import {
  openLabNotebook,
  startJupyterLab,
  stopJupyterLab,
  writeNotebook,
} from "../lib/hosts/jupyterlab";
import { median } from "./playback";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const STRUCTURE = process.env.MEGANE_PERF_STRUCTURE ?? join(REPO, "tests/fixtures/1crn.pdb");
const BUILDS = (process.env.MEGANE_PERF_BUILDS ?? "installed=")
  .split(",")
  .map((build) => build.split("="));
const VIEWERS = Number(process.env.MEGANE_PERF_VIEWERS ?? 1);
const RUNS = Number(process.env.MEGANE_PERF_RUNS ?? 3);
const PORT = 18893;
const TOKEN = "megane-perf";

test.describe.configure({ timeout: 3_600_000 });

/** PSS in MB of the page's process (NaN off Linux). */
async function rendererMB(browser: Browser): Promise<number> {
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  await cdp.detach();
  const sizes = processInfo
    .filter(({ type }) => type === "renderer")
    .map(({ id }) => {
      try {
        const smaps = readFileSync(`/proc/${id}/smaps_rollup`, "utf8");
        return Number(/^Pss:\s+(\d+) kB/m.exec(smaps)?.[1]) / 1024;
      } catch {
        return NaN;
      }
    });
  return Math.max(...sizes);
}

function notebook(widget: string): string[][] {
  return [
    [
      "import pathlib, time, megane\n",
      "from IPython.display import display\n",
      "from megane.pipeline import AddBonds, LoadStructure, Pipeline, Viewport\n",
      "class Viewer(megane.MolecularViewer):\n",
      widget ? `    _esm = pathlib.Path("${widget}")\n` : "    pass\n",
      "p = Pipeline()\n",
      `s = p.add_node(LoadStructure("${STRUCTURE}"))\n`,
      "b = p.add_node(AddBonds())\n",
      "v = p.add_node(Viewport())\n",
      "p.add_edge(s.out.particle, b.inp.particle)\n",
      "p.add_edge(s.out.particle, v.inp.particle)\n",
      "p.add_edge(b.out.bond, v.inp.bond)\n",
      "Viewer().close()\n",
    ],
    [
      "time.sleep(3)\n",
      "print(f'started at {time.time() * 1000:.0f};')\n",
      `for _ in range(${VIEWERS}):\n`,
      "    viewer = Viewer()\n",
      "    viewer.set_pipeline(p)\n",
      "    display(viewer)\n",
    ],
  ];
}

test("widget opening", async ({ browser }) => {
  const dir = mkdtempSync(join(tmpdir(), "megane-perf-"));
  const lab = await startJupyterLab({
    port: PORT,
    token: TOKEN,
    notebookDir: dir,
    cwd: REPO,
    runtimeDir: "/tmp/megane-jupyter-perf-runtime",
  });
  const samples = new Map<string, number[][]>(BUILDS.map(([label]) => [label, []]));
  try {
    // The first run of each build warms the caches and is left out.
    for (let run = 0; run <= RUNS; run++) {
      for (const [label, widget] of BUILDS) {
        const name = `open_${label}_${run}`;
        writeNotebook(dir, name, {
          cells: notebook(widget).map((source) => ({ cell_type: "code", source })),
        });
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await context.addInitScript(() => {
          (globalThis as { __MEGANE_PERF__?: boolean }).__MEGANE_PERF__ = true;
          new PerformanceObserver((list) => {
            const w = globalThis as { __longTasks?: { end: number; ms: number }[] };
            for (const { startTime, duration: ms } of list.getEntries()) {
              (w.__longTasks ??= []).push({ end: performance.timeOrigin + startTime + ms, ms });
            }
          }).observe({ type: "longtask" });
        });
        const page = await context.newPage();
        const received: { at: number; bytes: number }[] = [];
        page.on("websocket", (ws) => {
          ws.on("framereceived", ({ payload }) => {
            received.push({ at: Date.now(), bytes: payload.length });
          });
        });
        let before = NaN;
        const opening = openLabNotebook(page, {
          port: PORT,
          token: TOKEN,
          notebook: `${name}.ipynb`,
        });
        // Taken while the second cell sleeps.
        const started = page.getByText("started at").first();
        const poll = setInterval(async () => {
          if (!(await started.isVisible())) before = await rendererMB(browser);
        }, 500);
        await started.waitFor({ timeout: 120_000 });
        clearInterval(poll);
        await opening;
        const { t0, shown, task } = await page
          .waitForFunction(
            (viewers) => {
              const drawn = performance.getEntriesByName("megane:mount:firstFrame");
              if (drawn.length < viewers) return null;
              const text = [...document.querySelectorAll("pre")].map((e) => e.textContent).join();
              const t0 = Number(/started at (\d+);/.exec(text)?.[1]);
              const last = Math.max(...drawn.map((mark) => mark.startTime));
              const tasks = (globalThis as { __longTasks?: { end: number; ms: number }[] })
                .__longTasks;
              const task = Math.max(
                0,
                ...(tasks ?? []).filter((t) => t.end >= t0).map((t) => t.ms),
              );
              return { t0, shown: performance.timeOrigin + last - t0, task };
            },
            VIEWERS,
            { timeout: 120_000 },
          )
          .then(
            (handle) => handle.jsonValue() as Promise<{ t0: number; shown: number; task: number }>,
          );
        await page.waitForTimeout(2_000);
        await (await context.newCDPSession(page)).send("HeapProfiler.collectGarbage");
        await page.waitForTimeout(500);
        const mb = received.reduce((sum, r) => sum + (r.at >= t0 ? r.bytes : 0), 0) / 1e6;
        const sample = [shown, mb, task, (await rendererMB(browser)) - before];
        console.log(
          `[widget-open] ${label} run ${run}: shown=${shown.toFixed(0)}ms received=${mb.toFixed(1)}MB ` +
            `task=${task.toFixed(0)}ms memory=+${sample[3].toFixed(0)}MB`,
        );
        if (run > 0) samples.get(label)!.push(sample);
        await context.close();
      }
    }
  } finally {
    stopJupyterLab(lab);
  }
  console.log(
    [
      `[widget-open] ${VIEWERS} viewer(s)`,
      "| build | shown (ms) | received (MB) | longest task (ms) | memory added (MB) |",
      "|---|---:|---:|---:|---:|",
      ...[...samples].map(([label, runs]) => {
        const column = (i: number, digits: number) => median(runs.map((s) => s[i])).toFixed(digits);
        return `| ${label} | ${column(0, 0)} | ${column(1, 1)} | ${column(2, 0)} | ${column(3, 0)} |`;
      }),
    ].join("\n"),
  );
});
