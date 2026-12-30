/**
 * `megane serve` playback profiler: how many trajectory frames per second reach
 * the screen when the web app plays a trajectory that stays on the server and
 * sends each frame over its websocket.
 *
 * Per trajectory, added round trip and run it opens a fresh page, presses Play
 * at MEGANE_PERF_FPS for MEGANE_PERF_PLAY_MS and reports
 *   - shown      : frames drawn per second
 *   - still      : the longest time the picture did not change (ms)
 *   - main       : main-thread task time per drawn frame (ms)
 * MEGANE_PERF_LATENCY lists the round trips (ms) to add with a proxy between
 * the browser and the server, as for a server reached through a tunnel. The
 * WebGL draw calls are turned into no-ops (see playback.ts), so the numbers
 * show what megane and the server cost.
 *
 * The web app keeps its data in the browser and does not open the websocket by
 * itself (docs/docs/platform-support.md), so the spec flips the served bundle's
 * data mode to "streaming" once a Streaming -> Viewport pipeline is in place.
 *
 * MEGANE_STATIC_DIR selects the front-end build and PYTHONPATH the Python code,
 * so two versions can be compared.
 *
 * Usage (after `maturin develop --release` and `npm run build:app`):
 *   PATH="$(pwd)/.venv/bin:$PATH" MEGANE_PERF_DIR=<dir with the files> \
 *   MEGANE_PERF_SERVE=w10k.pdb+w10k.xtc,w100k.pdb+w100k.xtc \
 *   [MEGANE_PERF_LATENCY=0,40,150] [MEGANE_PERF_FPS=30] [MEGANE_PERF_PLAY_MS=5000] \
 *   [MEGANE_PERF_RUNS=3] [MEGANE_PERF_PROFILE_DIR=<dir>] \
 *   npx playwright test -c tests/e2e/perf/playwright.perf.config.ts serve-playback
 */
import { test, type Browser, type Page } from "playwright/test";
import { spawn, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { join } from "path";
import {
  measurePlay,
  measureWithoutDrawing,
  median,
  selectFps,
  startDelayProxy,
  type PlaybackSample,
} from "./playback";

const REPO = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const DIR = process.env.MEGANE_PERF_DIR ?? "";
const CASES = (process.env.MEGANE_PERF_SERVE ?? "").split(",").filter(Boolean);
const LATENCIES = (process.env.MEGANE_PERF_LATENCY ?? "0,40,150").split(",").map(Number);
const FPS = Number(process.env.MEGANE_PERF_FPS ?? 30);
const PLAY_MS = Number(process.env.MEGANE_PERF_PLAY_MS ?? 5000);
const RUNS = Number(process.env.MEGANE_PERF_RUNS ?? 3);
/** Write a `.cpuprofile` of the first play of each case to this folder. */
const PROFILE_DIR = process.env.MEGANE_PERF_PROFILE_DIR ?? "";
const PORT = 18895;
const PROXY_PORT = 18894;

/** The template of the same name: Streaming -> Viewport. */
const STREAMING_PIPELINE = {
  version: 3,
  nodes: [
    { id: "streaming-1", type: "streaming", position: { x: 0, y: 0 } },
    { id: "viewport-1", type: "viewport", position: { x: 0, y: 300 } },
  ],
  edges: ["particle", "bond", "trajectory", "cell"].map((port) => ({
    source: "streaming-1",
    target: "viewport-1",
    sourceHandle: port,
    targetHandle: port,
  })),
};

/** The parts of the page's test hooks used here. */
interface TestWindow {
  __meganeDataMode?: [string, (mode: string) => void];
  __megane_test_pipeline_store: { getState(): { deserialize(json: unknown): void } };
  __megane_test_playback_store: {
    getState(): { totalFrames: number; currentFrameData: unknown };
  };
}

test.describe.configure({ timeout: 3_600_000 });

async function startServer(structure: string, trajectory: string): Promise<ChildProcess> {
  const kind = trajectory.split(".").pop() === "traj" ? "--traj" : "--xtc";
  const proc = spawn(
    "python",
    [
      ...["-m", "megane.cli", "serve", join(DIR, structure), kind, join(DIR, trajectory)],
      ...["--no-browser", "--port", String(PORT)],
    ],
    { cwd: REPO, stdio: "ignore" },
  );
  for (let waited = 0; waited < 60_000; waited += 200) {
    if (proc.exitCode !== null) throw new Error(`megane serve exited with ${proc.exitCode}`);
    const up = await fetch(`http://127.0.0.1:${PORT}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return proc;
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error("megane serve did not start");
}

async function stopServer(proc: ChildProcess): Promise<void> {
  const gone = new Promise((resolve) => proc.once("exit", resolve));
  proc.kill();
  await gone;
}

/** Hand the page the setter of the app's data mode, which nothing in its UI changes. */
async function exposeDataMode(page: Page): Promise<void> {
  await page.route("**/assets/main-*.js", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const states = source.match(/\w+\.useState\("local"\)/g) ?? [];
    if (states.length !== 1) {
      throw new Error(`expected one data mode state, found ${states.length}`);
    }
    await route.fulfill({
      response,
      body: source.replace(states[0], `(window.__meganeDataMode=${states[0]})`),
    });
  });
}

/** Open the web app on `port` with its Streaming node fed by the server. */
async function openStreamingPage(browser: Browser, port: number): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await measureWithoutDrawing(context);
  const page = await context.newPage();
  await exposeDataMode(page);
  await page.goto(`http://127.0.0.1:${port}/?test=1`);
  // The bundled demo loads first; its trajectory would replace the streamed one.
  const playable = () => {
    const { totalFrames, currentFrameData } = (
      window as unknown as TestWindow
    ).__megane_test_playback_store.getState();
    return totalFrames > 1 && currentFrameData !== null;
  };
  await page.waitForFunction(playable, null, { timeout: 60_000 });
  await page.evaluate((pipeline) => {
    (window as unknown as TestWindow).__megane_test_pipeline_store.getState().deserialize(pipeline);
  }, STREAMING_PIPELINE);
  await page.getByTestId("playback-toggle").waitFor({ state: "detached" });
  await page.evaluate(() => (window as unknown as TestWindow).__meganeDataMode![1]("streaming"));
  await page.waitForFunction(playable, null, { timeout: 120_000 });
  return page;
}

test("megane serve playback", async ({ browser }) => {
  const rows: string[] = [];
  for (const spec of CASES) {
    const [structure, trajectory] = spec.split("+");
    const server = await startServer(structure, trajectory);
    try {
      for (const latency of LATENCIES) {
        const port = latency > 0 ? PROXY_PORT : PORT;
        const proxy = latency > 0 ? await startDelayProxy(PROXY_PORT, PORT, latency / 2) : null;
        const samples: PlaybackSample[] = [];
        for (let run = 0; run < RUNS; run++) {
          const page = await openStreamingPage(browser, port);
          await selectFps(page, FPS);
          const name = `serve_${spec.replace(/\W+/g, "_")}_${latency}ms.cpuprofile`;
          const profile = PROFILE_DIR && run === 0 ? join(PROFILE_DIR, name) : "";
          const s = await measurePlay(page, PLAY_MS, profile);
          console.log(
            `[serve] ${spec} +${latency}ms run ${run + 1}: shown=${s.shown.toFixed(1)}/s ` +
              `still=${s.still.toFixed(0)}ms main=${s.main.toFixed(1)}ms/frame`,
          );
          samples.push(s);
          await page.context().close();
        }
        proxy?.close();
        const m = (k: keyof PlaybackSample, d: number) =>
          median(samples.map((s) => s[k])).toFixed(d);
        rows.push(
          `| ${spec} | ${latency} | ${m("shown", 1)} | ${m("still", 0)} | ${m("main", 1)} |`,
        );
      }
    } finally {
      await stopServer(server);
    }
  }
  console.log(
    [
      `[serve] ${FPS} fps`,
      "| structure+trajectory | added round trip (ms) | frames shown (/s) | longest standstill (ms) | main thread (ms/frame) |",
      "|---|---:|---:|---:|---:|",
      ...rows,
    ].join("\n"),
  );
});
