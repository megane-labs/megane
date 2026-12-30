/**
 * Host open-latency profiler: how long a file takes to show, and to become
 * fully scrubbable, in a real JupyterLab DocWidget or VS Code (code-server)
 * custom editor.
 *
 * Per file and run it records
 *   - first : open → first frame drawn with data loaded (`__megane_test_ready`)
 *   - all   : open → `data-total-frames` reaches the file's frame count
 *   - received : file bytes VS Code's extension host posted into the viewer
 *     until then (JupyterLab's viewer downloads its files instead: 0)
 *   - the longest main-thread task since the open, and the memory (PSS, Linux
 *     only) of the renderer and of the whole browser: its peak, and what is
 *     left two seconds later; for VS Code that of the extension host too
 *     (its peak is an RSS)
 * where "open" is the double-click on the file in JupyterLab's file browser or
 * VS Code's explorer, after the host has finished starting — so the figures
 * leave out the host's own start-up and cover only opening the file (reading
 * it, handing it to the viewer, parsing, first render). The first run of each
 * file warms the server and browser caches and is discarded; the table prints
 * medians.
 *
 * With MEGANE_PERF_PLAY_MS it then plays the trajectory for that long at
 * MEGANE_PERF_FPS and reports, as widget-playback.perf.ts does, the frames
 * drawn per second, the longest time the picture did not change and the
 * main-thread time per drawn frame, plus the bytes received and the renderer's
 * peak memory meanwhile. The draw calls are no-ops while it plays, because
 * software WebGL would hide the rest.
 *
 * Fixtures: `python tests/e2e/perf/gen_fixtures.py <dir>` writes a 1002-atom,
 * 900-frame water box as PDB+XTC (with a `.megane.json` naming both), a
 * multi-frame XYZ, a multi-MODEL PDB and an ASE `.traj` (needs MDAnalysis and
 * ASE). A/B two builds by swapping the installed labextension directory (or
 * naming one with JUPYTER_PATH=<dir holding labextensions/>) or the installed
 * VS Code extension's `media/` between runs.
 *
 * Usage (after `npm run build:lab` + the labextension copy, or the code-server
 * setup of the e2e-coverage skill):
 *   MEGANE_PERF_HOST=jupyterlab|vscode MEGANE_PERF_DIR=<dir> \
 *   MEGANE_PERF_FILES=w1002.megane.json,w1002.traj,1crn.pdb@1 \
 *   [MEGANE_PERF_RUNS=3] [MEGANE_PERF_FRAMES=900] [MEGANE_PERF_VERBOSE=1] \
 *   [MEGANE_PERF_PLAY_MS=8000] [MEGANE_PERF_FPS=30] \
 *   npx playwright test -c tests/e2e/perf/playwright.perf.config.ts
 *
 * `name@N` overrides the expected frame count for one file (`@1`: a single
 * frame, so only `first` is measured). MEGANE_PERF_VERBOSE prints the page's
 * `megane:*` perf marks (`src/perf.ts`) for each run.
 */
import { test, type Browser, type CDPSession, type Frame, type Page } from "playwright/test";
import { existsSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join } from "path";
import { startJupyterLab, stopJupyterLab } from "../lib/hosts/jupyterlab";
import { startCodeServer, stopCodeServer, getWebviewFrame } from "../lib/hosts/code-server";
import { pssKb, readProcTree } from "../utils/processMemory.mjs";
import { measurePlay, median, selectFps, stopDrawing } from "./playback";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const HOST = process.env.MEGANE_PERF_HOST ?? "jupyterlab";
const DIR = process.env.MEGANE_PERF_DIR ?? "";
const FILES = (process.env.MEGANE_PERF_FILES ?? "").split(",").filter(Boolean);
const RUNS = Number(process.env.MEGANE_PERF_RUNS ?? 3);
const FRAMES = Number(process.env.MEGANE_PERF_FRAMES ?? 900);
const VERBOSE = !!process.env.MEGANE_PERF_VERBOSE;
const PLAY_MS = Number(process.env.MEGANE_PERF_PLAY_MS ?? 0);
const FPS = Number(process.env.MEGANE_PERF_FPS ?? 30);
const LAB_PORT = 18899;
const LAB_TOKEN = "megane-perf";
const CODE_SERVER_PORT = 18898;
const WAIT_MS = 600_000;
// MEGANE_PERF_VIEWPORT=WxH. Headless Chromium renders WebGL in software, so the
// viewer's render loop costs CPU in proportion to the canvas size.
const [VW, VH] = (process.env.MEGANE_PERF_VIEWPORT ?? "1280x800").split("x").map(Number);
const VIEWPORT = { width: VW, height: VH };

test.describe.configure({ timeout: 3_600_000 });

/** Opens `file` and returns the scope the viewer renders in, plus the open time. */
type Opener = (page: Page, file: string) => Promise<{ scope: Page | Frame; t0: number }>;

async function openInJupyterLab(page: Page, file: string) {
  // Start JupyterLab with no document open, then open the file from the file
  // browser, so the figure covers opening the file and not JupyterLab's boot.
  await page.goto(`http://127.0.0.1:${LAB_PORT}/lab?token=${LAB_TOKEN}&test=1&reset`, {
    waitUntil: "domcontentloaded",
  });
  const item = page
    .locator(".jp-DirListing-item")
    .filter({ has: page.getByText(file, { exact: true }) })
    .first();
  await item.waitFor({ state: "visible", timeout: 60_000 });
  // Let the extensions finish activating before opening (as for VS Code).
  await page.waitForTimeout(3_000);
  await item.click();
  const t0 = Date.now();
  await item.dblclick();
  return { scope: page, t0 };
}

async function openInVscode(page: Page, file: string) {
  await page.goto(`http://127.0.0.1:${CODE_SERVER_PORT}/?folder=${encodeURIComponent(DIR)}`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector(".monaco-workbench", { timeout: 60_000 });
  // Let the explorer and extensions settle before opening (see openVscodeFile).
  await page.waitForTimeout(3_000);
  const tree = page.getByRole("treeitem", { name: file, exact: true });
  await tree.waitFor({ state: "visible", timeout: 30_000 });
  await tree.click({ force: true });
  const t0 = Date.now();
  await tree.dblclick({ force: true });
  return { scope: await getWebviewFrame(page, { timeoutMs: WAIT_MS }), t0 };
}

/** What a run measured, in the order of the table's columns. */
const COLUMNS = {
  first: "first frame (ms)",
  all: "all frames (ms)",
  task: "longest task (ms)",
  received: "received (MB)",
  rendererPeak: "peak renderer (MB)",
  renderer: "settled renderer (MB)",
  browserPeak: "peak browser (MB)",
  browser: "settled browser (MB)",
  ...(HOST === "vscode" && {
    extHostPeak: "peak ext. host (MB)",
    extHost: "settled ext. host (MB)",
  }),
  ...(PLAY_MS > 0 && {
    shown: "frames shown (/s)",
    still: "longest standstill (ms)",
    main: "main thread (ms/frame)",
    playReceived: "received while playing (MB)",
    playPeak: "peak renderer while playing (MB)",
  }),
};
type Sample = Partial<Record<keyof typeof COLUMNS, number>>;

/** PSS in MB of the renderer processes, and of all the browser's (NaN off Linux). */
async function browserMemory(
  browserCdp: CDPSession,
): Promise<{ renderer: number; browser: number }> {
  if (!existsSync("/proc/self/smaps_rollup")) return { renderer: NaN, browser: NaN };
  const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
  const memory = { renderer: 0, browser: 0 };
  for (const { id, type } of processInfo) {
    const mb = pssKb(id) / 1024;
    memory.browser += mb;
    if (type === "renderer") memory.renderer += mb;
  }
  return memory;
}

/** Samples that memory every `everyMs` until the returned function is called, which gives the peaks. */
function watchMemory(browserCdp: CDPSession, everyMs: number) {
  const peak = { renderer: 0, browser: 0 };
  const timer = setInterval(() => {
    browserMemory(browserCdp).then(
      ({ renderer, browser }) => {
        peak.renderer = Math.max(peak.renderer, renderer);
        peak.browser = Math.max(peak.browser, browser);
      },
      () => {}, // a process that has just ended
    );
  }, everyMs);
  return () => {
    clearInterval(timer);
    return peak;
  };
}

/** Memory in MB of VS Code's extension host: now (PSS) and at its peak so far (RSS). */
function extensionHostMemory(): Sample {
  for (const pid of readProcTree(process.pid)) {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--type=extensionHost")) continue;
      const peakKb = /VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      return { extHost: pssKb(pid) / 1024, extHostPeak: Number(peakKb) / 1024 };
    } catch {
      // the process has exited
    }
  }
  return {};
}

/** MB of file bytes the host has posted into the viewer's window so far. */
const receivedMB = (scope: Page | Frame) =>
  scope.evaluate(
    () => ((window as { __perfReceived?: number }).__perfReceived ?? 0) / (1024 * 1024),
  );

async function play(browserCdp: CDPSession, page: Page, scope: Page | Frame): Promise<Sample> {
  await scope.evaluate(stopDrawing);
  await selectFps(page, FPS, scope);
  const received = await receivedMB(scope);
  const memoryPeak = watchMemory(browserCdp, 250);
  const { shown, still, main } = await measurePlay(page, PLAY_MS, "", scope);
  const playPeak = memoryPeak().renderer;
  return { shown, still, main, playReceived: (await receivedMB(scope)) - received, playPeak };
}

async function measure(browser: Browser, open: Opener): Promise<string> {
  const browserCdp = await browser.newBrowserCDPSession();
  const columns = Object.keys(COLUMNS) as (keyof typeof COLUMNS)[];
  const rows: string[] = [];
  for (const spec of FILES) {
    const [file, nStr] = spec.split("@");
    const nFrames = nStr ? Number(nStr) : FRAMES;
    const samples: Sample[] = [];
    for (let run = 0; run <= RUNS; run++) {
      const ctx = await browser.newContext({ viewport: VIEWPORT });
      // Every frame, so the VS Code webview gets the flags too.
      await ctx.addInitScript(() => {
        (globalThis as { __MEGANE_TEST__?: boolean }).__MEGANE_TEST__ = true;
        (globalThis as { __MEGANE_PERF__?: boolean }).__MEGANE_PERF__ = true;
        const tasks: { start: number; ms: number }[] = [];
        (globalThis as { __longTasks?: typeof tasks }).__longTasks = tasks;
        new PerformanceObserver((list) => {
          for (const { startTime, duration } of list.getEntries()) {
            tasks.push({ start: performance.timeOrigin + startTime, ms: duration });
          }
        }).observe({ type: "longtask" });
        const sizeOf = (value: unknown): number => {
          if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
          if (value === null || typeof value !== "object") return 0;
          return Object.values(value).reduce((sum: number, v) => sum + sizeOf(v), 0);
        };
        // Counted from the page's own first "message" listener on: VS Code writes
        // the page into its frame, which drops any listener added before.
        const w = window as { __perfReceived?: number };
        const addEventListener = window.addEventListener.bind(window);
        window.addEventListener = ((...args: Parameters<typeof addEventListener>) => {
          if (args[0] === "message" && w.__perfReceived === undefined) {
            w.__perfReceived = 0;
            addEventListener("message", (event) => {
              w.__perfReceived! += sizeOf(event.data);
            });
          }
          addEventListener(...args);
        }) as typeof addEventListener;
      });
      const page = await ctx.newPage();
      const { scope, t0 } = await open(page, file);
      const memoryPeak = watchMemory(browserCdp, 50);
      await scope.waitForFunction(
        () => {
          const r = (
            window as { __megane_test_ready?: { firstFrame: boolean; dataLoaded: boolean } }
          ).__megane_test_ready;
          return !!r && r.firstFrame && r.dataLoaded;
        },
        undefined,
        { timeout: WAIT_MS, polling: 20 },
      );
      const t1 = Date.now();
      if (nFrames > 1) {
        await scope.waitForFunction(
          (n) =>
            Number(
              document.querySelector("[data-total-frames]")?.getAttribute("data-total-frames"),
            ) >= n,
          nFrames,
          { timeout: WAIT_MS, polling: 20 },
        );
      }
      const t2 = Date.now();
      const received = await receivedMB(scope);
      if (VERBOSE) {
        const marks = await scope.evaluate(() =>
          [...performance.getEntriesByType("mark"), ...performance.getEntriesByType("measure")]
            .filter((e) => e.name.startsWith("megane:"))
            .map(
              (e) =>
                `  ${e.entryType} ${e.name} at=${e.startTime.toFixed(0)} dur=${e.duration.toFixed(0)}`,
            )
            .join("\n"),
        );
        console.log(marks);
      }
      await page.waitForTimeout(2_000);
      const peak = memoryPeak();
      const task = await scope.evaluate(
        (from) =>
          (globalThis as { __longTasks?: { start: number; ms: number }[] })
            .__longTasks!.filter((t) => t.start >= from)
            .reduce((max, t) => Math.max(max, t.ms), 0),
        t0,
      );
      await (await ctx.newCDPSession(page)).send("HeapProfiler.collectGarbage");
      await page.waitForTimeout(250);
      const sample: Sample = {
        first: t1 - t0,
        all: t2 - t0,
        task,
        received,
        rendererPeak: peak.renderer,
        browserPeak: peak.browser,
        ...(await browserMemory(browserCdp)),
        ...(HOST === "vscode" && extensionHostMemory()),
        ...(PLAY_MS > 0 && nFrames > 1 && (await play(browserCdp, page, scope))),
      };
      const values = columns.map((c) => `${c}=${sample[c]?.toFixed(1) ?? "-"}`);
      console.log(`[${HOST}] ${file} run ${run}: ${values.join(" ")}`);
      if (run > 0) samples.push(sample);
      await ctx.close();
    }
    const cells = columns.map((c) => {
      const values = samples.flatMap((s) => s[c] ?? []);
      return values.length > 0 ? median(values).toFixed(c === "main" ? 1 : 0) : "-";
    });
    rows.push(`| ${file} | ${cells.join(" | ")} |`);
  }
  return [
    `[${HOST}]`,
    `| file | ${columns.map((c) => COLUMNS[c]).join(" | ")} |`,
    `|---|${columns.map(() => "---:|").join("")}`,
    ...rows,
  ].join("\n");
}

test("open latency", async ({ browser }) => {
  if (HOST === "vscode") {
    const cs = await startCodeServer({ port: CODE_SERVER_PORT, workspace: DIR });
    try {
      console.log(await measure(browser, openInVscode));
    } finally {
      stopCodeServer(cs);
    }
    return;
  }
  const lab = await startJupyterLab({
    port: LAB_PORT,
    token: LAB_TOKEN,
    notebookDir: DIR,
    cwd: REPO,
    runtimeDir: "/tmp/megane-jupyter-perf-runtime",
  });
  try {
    console.log(await measure(browser, openInJupyterLab));
  } finally {
    stopJupyterLab(lab);
  }
});
