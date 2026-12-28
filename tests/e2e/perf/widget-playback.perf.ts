/**
 * Jupyter widget playback profiler: how many trajectory frames per second reach
 * the screen when `megane.MolecularViewer` plays in a real JupyterLab, where
 * every frame comes from the Python kernel.
 *
 * Per trajectory and run it presses Play at MEGANE_PERF_FPS for
 * MEGANE_PERF_PLAY_MS and reports
 *   - shown      : frames drawn per second
 *   - still      : the longest time the picture did not change (ms)
 *   - main       : main-thread task time per drawn frame (ms)
 *   - kernel     : messages the page sent to the kernel per drawn frame
 * MEGANE_PERF_LATENCY puts a proxy between the browser and JupyterLab that adds
 * that many ms of round trip, as for a JupyterHub reached over the internet
 * (0 by default: a local server). DevTools' network throttling is no use here:
 * it leaves the kernel's websocket alone.
 *
 * Headless Chromium draws WebGL in software, which a real GPU would take off
 * the CPU, so the draw calls are turned into no-ops (uploads still happen) and
 * the numbers show what megane, Jupyter and the kernel cost.
 *
 * Usage (after `maturin develop --release` and `npm run build:widget`):
 *   PATH="$(pwd)/.venv/bin:$PATH" MEGANE_PERF_DIR=<dir with the files> \
 *   MEGANE_PERF_WIDGET=w10k.pdb+w10k.xtc,w10k.gro+w10k.xtc \
 *   [MEGANE_PERF_FPS=30] [MEGANE_PERF_PLAY_MS=5000] [MEGANE_PERF_RUNS=3] \
 *   [MEGANE_PERF_LATENCY=50] [MEGANE_PERF_SET_PIPELINE_ARGS='embed_trajectory=True'] \
 *   npx playwright test -c tests/e2e/perf/playwright.perf.config.ts widget-playback
 */
import { test, type Page } from "playwright/test";
import { writeFileSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";
import { fileURLToPath } from "url";
import { join } from "path";
import {
  openLabNotebook,
  startJupyterLab,
  stopJupyterLab,
  writeNotebook,
} from "../lib/hosts/jupyterlab";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = process.env.MEGANE_PERF_DIR ?? "";
const CASES = (process.env.MEGANE_PERF_WIDGET ?? "").split(",").filter(Boolean);
const FPS = Number(process.env.MEGANE_PERF_FPS ?? 30);
const PLAY_MS = Number(process.env.MEGANE_PERF_PLAY_MS ?? 5000);
const RUNS = Number(process.env.MEGANE_PERF_RUNS ?? 3);
const LATENCY = Number(process.env.MEGANE_PERF_LATENCY ?? 0);
const SET_PIPELINE_ARGS = process.env.MEGANE_PERF_SET_PIPELINE_ARGS ?? "";
/** Write a `.cpuprofile` of the first play of each case to this folder. */
const PROFILE_DIR = process.env.MEGANE_PERF_PROFILE_DIR ?? "";
const PORT = 18897;
const PROXY_PORT = 18896;
const TOKEN = "megane-perf";

test.describe.configure({ timeout: 3_600_000 });

interface PlaybackSample {
  shown: number;
  still: number;
  main: number;
  kernel: number;
}

function notebook(structure: string, trajectory: string): string[] {
  const kind = trajectory.split(".").pop();
  const args = SET_PIPELINE_ARGS ? `, ${SET_PIPELINE_ARGS}` : "";
  return [
    "import megane\n",
    "from megane.pipeline import AddBonds, LoadStructure, LoadTrajectory, Pipeline, Viewport\n",
    "p = Pipeline()\n",
    `s = p.add_node(LoadStructure("${join(DIR, structure)}"))\n`,
    `t = p.add_node(LoadTrajectory(${kind}="${join(DIR, trajectory)}"))\n`,
    "b = p.add_node(AddBonds())\n",
    "v = p.add_node(Viewport())\n",
    "p.add_edge(s.out.particle, t.inp.particle)\n",
    "p.add_edge(s.out.particle, b.inp.particle)\n",
    "p.add_edge(s.out.particle, v.inp.particle)\n",
    "p.add_edge(s.out.cell, v.inp.cell)\n",
    "p.add_edge(t.out.traj, v.inp.traj)\n",
    "p.add_edge(b.out.bond, v.inp.bond)\n",
    "viewer = megane.MolecularViewer()\n",
    `viewer.set_pipeline(p${args})\n`,
    "viewer\n",
  ];
}

/** Forward `port` to JupyterLab, delivering every chunk `delayMs` late, in order. */
function startDelayProxy(port: number, target: number, delayMs: number): Promise<Server> {
  const delayed = (from: Socket, to: Socket) => {
    from.on("data", (chunk) => setTimeout(() => to.writable && to.write(chunk), delayMs));
    from.on("close", () => setTimeout(() => to.destroy(), delayMs));
    from.on("error", () => to.destroy());
  };
  const server = createServer((client) => {
    const upstream = connect(target, "127.0.0.1");
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    delayed(client, upstream);
    delayed(upstream, client);
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

async function play(page: Page, sent: { count: number }, profile = ""): Promise<PlaybackSample> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const taskSeconds = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration")
      ?.value ?? 0;
  await page.getByTestId("playback-fps").first().selectOption(String(FPS));
  const drawn = () =>
    page.evaluate(() => (window as { __meganeFrameTimes?: number[] }).__meganeFrameTimes ?? []);
  await page.waitForTimeout(1000);
  const t0 = await page.evaluate(() => performance.now());
  const task0 = await taskSeconds();
  const sent0 = sent.count;
  if (profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.start");
  }
  await page.getByTestId("playback-toggle").first().click();
  await page.waitForTimeout(PLAY_MS);
  if (profile) {
    writeFileSync(profile, JSON.stringify((await cdp.send("Profiler.stop")).profile));
  }
  await page.getByTestId("playback-toggle").first().click();
  const t1 = await page.evaluate(() => performance.now());
  const task1 = await taskSeconds();
  const sent1 = sent.count;
  const times = (await drawn()).filter((t) => t >= t0 && t <= t1);
  await cdp.detach();
  const stamps = [t0, ...times, t1];
  const n = Math.max(1, times.length);
  return {
    shown: times.length / ((t1 - t0) / 1000),
    still: Math.max(...stamps.slice(1).map((t, i) => t - stamps[i])),
    main: (1000 * (task1 - task0)) / n,
    kernel: (sent1 - sent0) / n,
  };
}

test("widget playback", async ({ browser }) => {
  const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const lab = await startJupyterLab({
    port: PORT,
    token: TOKEN,
    notebookDir: DIR,
    cwd: REPO,
    runtimeDir: "/tmp/megane-jupyter-perf-runtime",
  });
  const port = LATENCY > 0 ? PROXY_PORT : PORT;
  const proxy = LATENCY > 0 ? await startDelayProxy(PROXY_PORT, PORT, LATENCY / 2) : null;
  const rows: string[] = [];
  try {
    for (const spec of CASES) {
      const [structure, trajectory] = spec.split("+");
      const name = `perf_${spec.replace(/\W+/g, "_")}`;
      writeNotebook(DIR, name, {
        cells: [{ cell_type: "code", source: notebook(structure, trajectory) }],
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await context.addInitScript(() => {
        (globalThis as { __MEGANE_PERF__?: boolean }).__MEGANE_PERF__ = true;
        const gl = WebGL2RenderingContext.prototype as unknown as Record<string, () => void>;
        for (const call of [
          "drawArrays",
          "drawElements",
          "drawArraysInstanced",
          "drawElementsInstanced",
        ]) {
          gl[call] = () => {};
        }
      });
      const page = await context.newPage();
      const sent = { count: 0 };
      page.on("websocket", (ws) => {
        if (/\/api\/kernels\//.test(ws.url())) ws.on("framesent", () => sent.count++);
      });
      await openLabNotebook(page, { port, token: TOKEN, notebook: `${name}.ipynb` });
      await page.getByTestId("playback-toggle").first().waitFor({ timeout: 120_000 });
      const samples: PlaybackSample[] = [];
      for (let run = 0; run < RUNS; run++) {
        const profile =
          PROFILE_DIR && run === 0 ? join(PROFILE_DIR, `${name}.cpuprofile`) : "";
        const s = await play(page, sent, profile);
        console.log(
          `[widget] ${spec} run ${run + 1}: shown=${s.shown.toFixed(1)}/s still=${s.still.toFixed(0)}ms ` +
            `main=${s.main.toFixed(1)}ms/frame kernel=${s.kernel.toFixed(2)}msg/frame`,
        );
        samples.push(s);
      }
      const m = (k: keyof PlaybackSample, d: number) => median(samples.map((s) => s[k])).toFixed(d);
      rows.push(`| ${spec} | ${m("shown", 1)} | ${m("still", 0)} | ${m("main", 1)} | ${m("kernel", 2)} |`);
      await context.close();
    }
  } finally {
    proxy?.close();
    stopJupyterLab(lab);
  }
  console.log(
    [
      `[widget] ${FPS} fps, ${LATENCY} ms latency`,
      "| structure+trajectory | frames shown (/s) | longest standstill (ms) | main thread (ms/frame) | kernel messages per frame |",
      "|---|---:|---:|---:|---:|",
      ...rows,
    ].join("\n"),
  );
});
