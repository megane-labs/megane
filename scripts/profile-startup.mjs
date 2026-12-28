/**
 * Startup-time and memory profiler for the production webapp build.
 *
 * Serves one or more built app directories (default: the `npm run build:app`
 * output in python/megane/static/app) from a small gzip-capable static server,
 * opens each in a fresh headless Chromium, and records per run:
 *
 *   - visibleMs  : navigation start -> first frame drawn with the startup demo
 *                  structure loaded (`__megane_test_ready.firstFrame`)
 *   - settledMs  : navigation start -> demo trajectory loaded (totalFrames > 1)
 *   - scriptMs   : main-thread script execution time up to `visible`
 *                  (CDP Performance.getMetrics ScriptDuration)
 *   - bytes      : bytes the server sent until settled, split into JS / WASM /
 *                  CSS / other (post-compression when --gzip is on)
 *   - heapMB     : main-isolate JS heap used after a forced GC
 *   - rendererMB / gpuMB / totalMB : proportional set size (PSS) of the page's
 *                  renderer process, the GPU process, and the whole browser
 *                  process tree, read from /proc (Linux only)
 *
 * With `--idle <ms>`, once the memory has been read the page is left untouched
 * for that long and the run also records what the viewer costs while nobody
 * interacts with it: main-thread task time (CDP TaskDuration), the frames the
 * renderer actually drew, and the CPU time of the renderer process, the GPU
 * process and the whole browser tree (/proc, Linux only) as a percentage of
 * one core.
 *
 * With `--traj <path>` (after `--file`), the trajectory is then opened through
 * the Load Trajectory node (trajLoadMs: until its frames can be played), and
 * with `--scrub N` every frame of it is shown once, in order, N times
 * (scrubMs: the time each pass took), so the memory figures include what the
 * frame cache keeps of a trajectory that has been played through.
 *
 * With `--play FPS`, the loaded trajectory is then played at that rate for
 * `--play-ms` and the run records what reached the screen: distinct frames shown
 * per second, the share of the frames the playhead passed that were never shown
 * (their data arrived too late), the longest time the picture stood still, and
 * the main-thread task time each shown frame cost. The peak renderer and
 * whole-tree PSS while playing are reported too.
 *
 * With `--file <path>`, once the startup demo has settled the file is opened
 * through the Load Structure node and the run also records how long it took to
 * show (fileLoadMs), how long the main thread was blocked meanwhile
 * (fileBlockingMs: the long-task time past 50 ms, as in Total Blocking Time)
 * and the longest single main-thread task; the memory figures are then taken
 * with that file loaded.
 *
 * With `--open <path>` in place of `--file`, the file goes to the pipeline
 * store's `openFile`, as one dropped on the page does: a `.megane.json` takes
 * the files its nodes name along, from its own folder, and any structure file
 * can be opened that way too. The run then also records when all of it is in
 * place (fileFramesMs).
 *
 * While a `--file`, `--open` or `--traj` is being opened, the renderer and
 * whole-tree PSS are also sampled every 50 ms (Linux only) and the peaks
 * reported: a parse holds transient copies of the file that are gone by the
 * time the settled memory is read.
 *
 * Runs are interleaved across the labelled builds (A, B, A, B, ...) so drift in
 * the machine's load affects every build equally, and the medians are printed
 * as a Markdown table ready to paste into a PR description.
 *
 * Usage:
 *   node scripts/profile-startup.mjs                         # current build
 *   node scripts/profile-startup.mjs base=/tmp/base head=python/megane/static/app
 *   node scripts/profile-startup.mjs --runs 7 --throttle 4g --cpu 4 ...
 *
 * Options:
 *   --runs N        runs per build (default 5)
 *   --throttle P    network profile: none (default), 4g, 3g
 *   --cpu N         CPU throttling rate (default 1 = none)
 *   --no-gzip       serve uncompressed (default gzips text + wasm, like a CDN)
 *   --path P        page path to open (default "/?test=1")
 *   --file F        after startup, open F via the Load Structure node
 *   --open F        after startup, open F via the store's openFile
 *   --traj F        then open trajectory F via the Load Trajectory node
 *   --scrub N       then show every trajectory frame in order, N passes (with
 *                   --file / --open and no --traj: the frames of that file,
 *                   after timing how long they take to become playable)
 *   --play FPS      then play the trajectory at FPS frames per second
 *   --play-ms MS    how long to play it (default 5000)
 *   --idle MS       after the memory is read, measure idle CPU over MS (default
 *                   0 = skip)
 *   --settle MS     idle time before the memory is read (default 1500); the
 *                   parse worker is released after 10 s idle, so use ~12000 to
 *                   see steady-state memory
 *   --dpr N         device pixel ratio (default 1). Headless Chromium renders
 *                   WebGL in software (SwiftShader), so every frame costs CPU;
 *                   a ratio like 0.25 shrinks the drawing buffer (the layout is
 *                   unchanged) so the render loop cannot dominate load timings
 *   --no-draw       turn the WebGL draw calls into no-ops (buffer and texture
 *                   uploads still happen). Software rendering of a large
 *                   structure otherwise blocks the main thread for time a real
 *                   GPU would take off it, and hides what megane itself costs
 */

import { createServer } from "http";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "fs";
import { basename, dirname, extname, join, normalize, resolve } from "path";
import { gzipSync } from "zlib";
import { REPO_ROOT, getChromium } from "../tests/e2e/utils/playwright.mjs";

// ---- CLI ----

const argv = process.argv.slice(2);
const opts = {
  runs: 5,
  throttle: "none",
  cpu: 1,
  gzip: true,
  path: "/?test=1",
  file: null,
  open: null,
  dpr: 1,
  settle: 1500,
  idle: 0,
  traj: null,
  scrub: 0,
  play: 0,
  playMs: 5000,
  draw: true,
};
const builds = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--runs") opts.runs = Number(argv[++i]);
  else if (a === "--throttle") opts.throttle = argv[++i];
  else if (a === "--cpu") opts.cpu = Number(argv[++i]);
  else if (a === "--no-gzip") opts.gzip = false;
  else if (a === "--path") opts.path = argv[++i];
  else if (a === "--file") opts.file = resolve(argv[++i]);
  else if (a === "--open") opts.open = resolve(argv[++i]);
  else if (a === "--dpr") opts.dpr = Number(argv[++i]);
  else if (a === "--settle") opts.settle = Number(argv[++i]);
  else if (a === "--idle") opts.idle = Number(argv[++i]);
  else if (a === "--traj") opts.traj = resolve(argv[++i]);
  else if (a === "--scrub") opts.scrub = Number(argv[++i]);
  else if (a === "--play") opts.play = Number(argv[++i]);
  else if (a === "--play-ms") opts.playMs = Number(argv[++i]);
  else if (a === "--no-draw") opts.draw = false;
  else if (a.includes("=")) {
    const [label, dir] = a.split("=");
    builds.push({ label, dir: resolve(dir) });
  } else builds.push({ label: a, dir: resolve(a) });
}
if (builds.length === 0) {
  builds.push({ label: "current", dir: join(REPO_ROOT, "python", "megane", "static", "app") });
}
for (const b of builds) {
  if (!existsSync(join(b.dir, "index.html"))) {
    console.error(`No index.html in ${b.dir} (run \`npm run build:app\` first).`);
    process.exit(1);
  }
}

// Chrome DevTools presets (bytes/s and ms).
const NETWORK_PROFILES = {
  none: null,
  "4g": { latency: 20, downloadThroughput: (9 * 1024 * 1024) / 8, uploadThroughput: 1.5e6 / 8 },
  "3g": { latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: 750e3 / 8 },
};
if (!(opts.throttle in NETWORK_PROFILES)) {
  console.error(`Unknown --throttle ${opts.throttle}; use none, 4g or 3g.`);
  process.exit(1);
}

// ---- Static server ----

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".wasm", ".svg"]);

function category(ext) {
  if (ext === ".js" || ext === ".mjs") return "js";
  if (ext === ".wasm") return "wasm";
  if (ext === ".css") return "css";
  return "other";
}

/** Serve `dir`; `counter` accumulates the bytes actually written per category. */
function startStaticServer(dir, counter) {
  const gzCache = new Map();
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const ext = extname(file);
    const headers = { "Content-Type": MIME[ext] ?? "application/octet-stream" };
    headers["Cache-Control"] = "no-store";
    const cat = category(ext);
    const acceptsGzip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    if (opts.gzip && acceptsGzip && COMPRESSIBLE.has(ext)) {
      let body = gzCache.get(file);
      if (!body) {
        body = gzipSync(readFileSync(file), { level: 6 });
        gzCache.set(file, body);
      }
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = body.length;
      res.writeHead(200, headers).end(body);
      counter[cat] += body.length;
      return;
    }
    const size = statSync(file).size;
    headers["Content-Length"] = size;
    res.writeHead(200, headers);
    createReadStream(file).pipe(res);
    counter[cat] += size;
  });
  return new Promise((ok) => {
    server.listen(0, "127.0.0.1", () => ok(server));
  });
}

// ---- /proc process-tree memory (Linux) ----

function readProcTree(rootPid) {
  const parent = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // Field 4 (ppid) follows the parenthesised command name, which may hold spaces.
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      parent.set(Number(name), Number(after[1]));
    } catch {
      /* process exited */
    }
  }
  const tree = [rootPid];
  for (let i = 0; i < tree.length; i++) {
    for (const [pid, ppid] of parent) if (ppid === tree[i]) tree.push(pid);
  }
  return tree;
}

function pssKb(pid) {
  try {
    const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function processType(pid) {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const m = /--type=([a-z-]+)/.exec(cmd);
    if (!m) return "browser";
    if (m[1] === "renderer" && cmd.includes("--extension-process")) return "extension";
    return m[1];
  } catch {
    return "gone";
  }
}

/**
 * PSS in MB of the renderer, the GPU process and the whole browser tree.
 * Playwright spawns Chromium as a child of this Node process (and this script
 * starts no other children), so every descendant is part of the browser.
 */
function processMemory() {
  const out = { rendererMB: 0, gpuMB: 0, totalMB: 0 };
  if (!existsSync("/proc/self/smaps_rollup")) return null;
  for (const pid of readProcTree(process.pid)) {
    if (pid === process.pid) continue;
    const kb = pssKb(pid);
    const type = processType(pid);
    out.totalMB += kb / 1024;
    // With one page open there is exactly one renderer.
    if (type === "renderer") out.rendererMB += kb / 1024;
    else if (type === "gpu-process") out.gpuMB += kb / 1024;
  }
  return out;
}

/**
 * Sample `processMemory()` every `intervalMs` until the returned function is
 * called; it returns the peak renderer and whole-tree PSS seen (null off Linux).
 */
function startPeakSampler(intervalMs = 50) {
  const peak = { rendererMB: 0, totalMB: 0 };
  let seen = false;
  const sample = () => {
    const m = processMemory();
    if (!m) return;
    seen = true;
    peak.rendererMB = Math.max(peak.rendererMB, m.rendererMB);
    peak.totalMB = Math.max(peak.totalMB, m.totalMB);
  };
  sample();
  const timer = setInterval(sample, intervalMs);
  return () => {
    clearInterval(timer);
    sample();
    return seen ? peak : null;
  };
}

/** Linux USER_HZ: /proc reports CPU time in these ticks (100 on every mainstream kernel). */
const CLOCK_TICKS_PER_SECOND = 100;

/** User + system CPU seconds a process has used (/proc/<pid>/stat utime + stime). */
function cpuSeconds(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields 14 and 15 (utime, stime), counted after the parenthesised name.
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(after[11]) + Number(after[12])) / CLOCK_TICKS_PER_SECOND;
  } catch {
    return 0;
  }
}

/** CPU seconds of the renderer, the GPU process and the whole browser tree. */
function processCpu() {
  const out = { renderer: 0, gpu: 0, total: 0 };
  if (!existsSync("/proc/self/stat")) return null;
  for (const pid of readProcTree(process.pid)) {
    if (pid === process.pid) continue;
    const s = cpuSeconds(pid);
    const type = processType(pid);
    out.total += s;
    if (type === "renderer") out.renderer += s;
    else if (type === "gpu-process") out.gpu += s;
  }
  return out;
}

/**
 * Leave the page alone for `opts.idle` ms and report what it costs meanwhile:
 * main-thread task time, frames drawn, and per-process CPU as % of one core.
 */
async function measureIdle(page, cdp) {
  const taskSeconds = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration")
      ?.value ?? 0;
  const drawnFrames = () => page.evaluate(() => (window.__meganeFrameTimes ?? []).slice());
  const framesBefore = await drawnFrames();
  const lastBefore = framesBefore.length ? framesBefore[framesBefore.length - 1] : -Infinity;
  const task0 = await taskSeconds();
  const cpu0 = processCpu();
  const t0 = Date.now();
  await page.waitForTimeout(opts.idle);
  const seconds = (Date.now() - t0) / 1000;
  const cpu1 = processCpu();
  const task1 = await taskSeconds();
  const framesAfter = await drawnFrames();
  const pct = (key) => (cpu0 && cpu1 ? (100 * (cpu1[key] - cpu0[key])) / seconds : null);
  return {
    idleTaskMsPerSec: (1000 * (task1 - task0)) / seconds,
    idleFramesPerSec: framesAfter.filter((t) => t > lastBefore).length / seconds,
    idleRendererCpuPct: pct("renderer"),
    idleGpuCpuPct: pct("gpu"),
    idleTotalCpuPct: pct("total"),
  };
}

// ---- One measured page load ----

async function measureOnce(build) {
  const counter = { js: 0, wasm: 0, css: 0, other: 0 };
  const server = await startStaticServer(build.dir, counter);
  const port = server.address().port;
  const chromium = getChromium();
  const browser = await chromium.launch({
    headless: true,
    // Newer Chromium builds refuse `--use-gl=swiftshader` (no WebGL at all)
    // unless software WebGL is opted into explicitly; older ones ignore the flag.
    args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--enable-precise-memory-info"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: opts.dpr,
    });
    // Turn on the `megane:*` perf marks (src/perf.ts) for the per-phase table,
    // and record main-thread long tasks for the --file scenario.
    await context.addInitScript(() => {
      window.__MEGANE_PERF__ = true;
      window.__longTasks = [];
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            window.__longTasks.push({ start: e.startTime, duration: e.duration });
          }
        }).observe({ type: "longtask", buffered: true });
      } catch {
        /* longtask timing unsupported */
      }
    });
    if (!opts.draw) {
      await context.addInitScript(() => {
        const calls = ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"];
        for (const call of calls) WebGL2RenderingContext.prototype[call] = () => {};
      });
    }
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const net = NETWORK_PROFILES[opts.throttle];
    if (net) {
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", { offline: false, ...net });
    }
    if (opts.cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: opts.cpu });

    await page.goto(`http://127.0.0.1:${port}${opts.path}`, { waitUntil: "commit" });
    const visibleMs = await page
      .waitForFunction(
        () =>
          window.__megane_test_ready && window.__megane_test_ready.firstFrame
            ? performance.now()
            : false,
        null,
        { polling: "raf", timeout: 120000 },
      )
      .then((h) => h.jsonValue());
    const metricsAtVisible = await cdp.send("Performance.getMetrics");
    const scriptMs =
      1000 * (metricsAtVisible.metrics.find((m) => m.name === "ScriptDuration")?.value ?? 0);

    const settledMs = await page
      .waitForFunction(
        () => {
          const s = window.__megane_test_playback_store;
          return s && s.getState().totalFrames > 1 ? performance.now() : false;
        },
        null,
        { polling: 50, timeout: 120000 },
      )
      .then((h) => h.jsonValue())
      .catch(() => null);

    const file = opts.file || opts.open ? await openFile(page) : null;
    const traj = opts.traj ? await openTrajectory(page) : null;
    const play = opts.play > 0 ? await measurePlayback(page, cdp) : null;

    // Let deferred work (idle callbacks, worker warm-up) finish, then GC so the
    // heap figure is live data rather than garbage awaiting collection.
    await page.waitForTimeout(opts.settle);
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    await page.waitForTimeout(250);
    const metrics = await cdp.send("Performance.getMetrics");
    const heapUsed = metrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
    const perf = await page.evaluate(() =>
      performance
        .getEntriesByType("measure")
        .filter((m) => m.name.startsWith("megane:"))
        // Per-file parse measures carry a Date.now() suffix; drop it so runs line up.
        .map((m) => ({ name: m.name.replace(/-\d{10,}$/, ""), duration: m.duration })),
    );
    const mem = processMemory();
    const idle = opts.idle > 0 ? await measureIdle(page, cdp) : null;
    const bytes = { ...counter, total: counter.js + counter.wasm + counter.css + counter.other };
    return {
      visibleMs,
      settledMs,
      scriptMs,
      ...file,
      ...traj,
      ...play,
      ...idle,
      heapMB: heapUsed / 1024 / 1024,
      ...mem,
      bytes,
      perf,
      errors,
    };
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

/** The files beside a `.megane.json` that its nodes name. */
function companionPaths(path) {
  if (!path.endsWith(".megane.json")) return [];
  const params = JSON.parse(readFileSync(path, "utf8")).nodes.flatMap((n) => Object.values(n));
  const names = new Set(params.filter((v) => typeof v === "string" && v).map((v) => basename(v)));
  return [...names].map((name) => join(dirname(path), name)).filter((file) => existsSync(file));
}

/** A file input whose files go to the pipeline store's `openFile`. */
async function addOpenInput(page) {
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.id = "profile-open-input";
    input.addEventListener("change", () => {
      const [file, ...companions] = input.files;
      const { openFile } = window.__megane_test_pipeline_store.getState();
      window.__opened = openFile(file, { companions }).then(() => performance.now());
    });
    document.body.append(input);
  });
  return page.locator("#profile-open-input");
}

/**
 * Open `opts.file` through the Load Structure node, or `opts.open` through the
 * store, and time it: until the first loader has the file's structure (it is on
 * screen), plus the main-thread long tasks from the upload until two seconds
 * after it is shown (`--open`: after all of it is in place).
 */
async function openFile(page) {
  await page.waitForTimeout(1000);
  const ready = await page.evaluate(() => {
    const store = window.__megane_test_pipeline_store;
    window.__firstSnapshot = () => {
      const { nodes, nodeSnapshots } = store.getState();
      return nodeSnapshots[nodes.find((n) => n.type === "load_structure")?.id]?.snapshot ?? null;
    };
    window.__baseSnap = store ? window.__firstSnapshot() : null;
    return !!store;
  });
  if (!ready) throw new Error("no test store on the page");
  const input = opts.open
    ? await addOpenInput(page)
    : page.locator('[data-testid="load-structure-input"]').first();
  const t0 = await page.evaluate(() => performance.now());
  const stopPeak = startPeakSampler();
  await input.setInputFiles(opts.open ? [opts.open, ...companionPaths(opts.open)] : opts.file);
  const shownAt = await page
    .waitForFunction(
      () => {
        const snap = window.__firstSnapshot();
        return snap && snap !== window.__baseSnap ? performance.now() : false;
      },
      null,
      { polling: 20, timeout: 300000 },
    )
    .then((h) => h.jsonValue());
  // A multi-frame file streams its other frames in after frame 0 is shown.
  let fileFramesMs = null;
  if (opts.open) {
    fileFramesMs = (await page.evaluate(() => window.__opened)) - t0;
  } else if (opts.scrub > 0 && !opts.traj) {
    fileFramesMs =
      (await page
        .waitForFunction(
          () =>
            window.__megane_test_playback_store.getState().totalFrames > 1
              ? performance.now()
              : false,
          null,
          { polling: 50, timeout: 300000 },
        )
        .then((h) => h.jsonValue())) - t0;
  }
  await page.waitForTimeout(2000);
  const peak = stopPeak();
  const tasks = await page.evaluate(
    (from) => window.__longTasks.filter((t) => t.start >= from),
    t0,
  );
  const fileScrubMs = opts.traj ? [] : await scrubPasses(page);
  return {
    fileFramesMs,
    fileScrubMs,
    filePeakRendererMB: peak?.rendererMB ?? null,
    filePeakTotalMB: peak?.totalMB ?? null,
    fileLoadMs: shownAt - t0,
    fileBlockingMs: tasks.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0),
    fileLongestTaskMs: tasks.reduce((max, t) => Math.max(max, t.duration), 0),
  };
}

/** Show every frame once, in order, `opts.scrub` times; the time of each pass. */
async function scrubPasses(page) {
  const passes = [];
  for (let pass = 0; pass < opts.scrub; pass++) {
    passes.push(
      await page.evaluate(async () => {
        const playback = window.__megane_test_playback_store;
        const total = playback.getState().totalFrames;
        const start = performance.now();
        for (let i = 0; i < total; i++) {
          playback.getState().seekFrame(i);
          while (playback.getState().currentFrameData?.frameId !== i) {
            await new Promise((r) => setTimeout(r, 1));
          }
        }
        return performance.now() - start;
      }),
    );
  }
  return passes;
}

/**
 * Open `opts.traj` through the Load Trajectory node and time it until the
 * pipeline's file-trajectory channel goes live; then, for `opts.scrub` passes,
 * show every frame in order, each only once the playback store holds it.
 */
async function openTrajectory(page) {
  await page.evaluate(() => {
    const s = window.__megane_test_pipeline_store.getState();
    window.__baseFp = s.fileProvider;
    window.__baseFf = s.fileFrames;
  });
  const input = page.locator('[data-testid="load-trajectory-input"]').first();
  const t0 = Date.now();
  const stopPeak = startPeakSampler();
  await input.setInputFiles(opts.traj);
  await page.waitForFunction(
    () => {
      const s = window.__megane_test_pipeline_store.getState();
      const live = s.fileProvider !== window.__baseFp || s.fileFrames !== window.__baseFf;
      return live && window.__megane_test_playback_store.getState().totalFrames > 1;
    },
    null,
    { polling: 50, timeout: 300000 },
  );
  const trajLoadMs = Date.now() - t0;
  const loadPeak = stopPeak();
  const scrubMs = await scrubPasses(page);
  return {
    trajLoadMs,
    scrubMs,
    trajPeakRendererMB: loadPeak?.rendererMB ?? null,
    trajPeakTotalMB: loadPeak?.totalMB ?? null,
  };
}

/**
 * Play the loaded trajectory at `opts.play` fps for `opts.playMs` and report
 * what was shown. A frame counts as shown once the playback store holds its
 * data for the frame the playhead is on: that is what the viewer draws.
 */
async function measurePlayback(page, cdp) {
  const taskSeconds = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration")
      ?.value ?? 0;
  // A multi-frame file streams its other frames in after frame 0 is shown.
  await page.waitForFunction(
    () => window.__megane_test_playback_store.getState().totalFrames > 1,
    null,
    { polling: 50, timeout: 300000 },
  );
  await page.waitForTimeout(500);
  const stopPeak = startPeakSampler();
  const cpu0 = processCpu();
  const task0 = await taskSeconds();
  const shown = await page.evaluate(
    async ({ fps, ms }) => {
      const playback = window.__megane_test_playback_store;
      const visited = [];
      const shownAt = [];
      let lastVisited = -1;
      let lastShown = -1;
      const stop = playback.subscribe((s) => {
        if (s.currentFrame !== lastVisited) {
          lastVisited = s.currentFrame;
          visited.push(s.currentFrame);
        }
        const id = s.currentFrameData?.frameId;
        if (id === s.currentFrame && id !== lastShown) {
          lastShown = id;
          shownAt.push(performance.now());
        }
      });
      playback.getState().pause();
      playback.getState().seekFrame(0);
      playback.getState().setFps(fps);
      const start = performance.now();
      const drawnBefore = (window.__meganeFrameTimes ?? []).length;
      playback.getState().play();
      await new Promise((r) => setTimeout(r, ms));
      playback.getState().pause();
      const end = performance.now();
      stop();
      const stamps = [start, ...shownAt, end];
      let longestStill = 0;
      for (let i = 1; i < stamps.length; i++) {
        longestStill = Math.max(longestStill, stamps[i] - stamps[i - 1]);
      }
      return {
        seconds: (end - start) / 1000,
        visited: visited.length,
        shown: shownAt.length,
        drawn: (window.__meganeFrameTimes ?? []).length - drawnBefore,
        longestStill,
      };
    },
    { fps: opts.play, ms: opts.playMs },
  );
  const task1 = await taskSeconds();
  const cpu1 = processCpu();
  const peak = stopPeak();
  return {
    playShownFps: shown.shown / shown.seconds,
    playSkippedPct: 100 * Math.max(0, 1 - shown.shown / Math.max(1, shown.visited)),
    playLongestStillMs: shown.longestStill,
    playTaskMsPerFrame: (1000 * (task1 - task0)) / Math.max(1, shown.shown),
    playRendererCpuPct:
      cpu0 && cpu1 ? (100 * (cpu1.renderer - cpu0.renderer)) / shown.seconds : null,
    playPeakRendererMB: peak?.rendererMB ?? null,
    playPeakTotalMB: peak?.totalMB ?? null,
  };
}

// ---- Driver ----

function median(values) {
  const a = values.filter((v) => typeof v === "number" && !Number.isNaN(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

const results = new Map(builds.map((b) => [b.label, []]));
console.log(
  `profile-startup: ${opts.runs} run(s) x ${builds.length} build(s), throttle=${opts.throttle}, ` +
    `cpu=${opts.cpu}x, gzip=${opts.gzip}, path=${opts.path}, ` +
    `dpr=${opts.dpr}, draw=${opts.draw}, settle=${opts.settle}ms, idle=${opts.idle}ms`,
);
for (let run = 0; run < opts.runs; run++) {
  for (const b of builds) {
    const r = await measureOnce(b);
    results.get(b.label).push(r);
    console.log(
      `  [${b.label}] run ${run + 1}: visible=${r.visibleMs?.toFixed(0)}ms ` +
        `settled=${r.settledMs?.toFixed(0)}ms script=${r.scriptMs.toFixed(0)}ms ` +
        `bytes=${(r.bytes.total / 1024).toFixed(0)}KB heap=${r.heapMB.toFixed(1)}MB ` +
        `renderer=${r.rendererMB?.toFixed(1)}MB gpu=${r.gpuMB?.toFixed(1)}MB ` +
        `total=${r.totalMB?.toFixed(1)}MB` +
        (opts.file || opts.open
          ? ` file=${r.fileLoadMs?.toFixed(0)}ms blocking=${r.fileBlockingMs?.toFixed(0)}ms ` +
            `longest=${r.fileLongestTaskMs?.toFixed(0)}ms peak=${r.filePeakRendererMB?.toFixed(1)}MB` +
            (r.fileFramesMs != null
              ? ` frames=${r.fileFramesMs.toFixed(0)}ms ` +
                `scrub=${r.fileScrubMs.map((t) => t.toFixed(0)).join("/")}ms`
              : "")
          : "") +
        (opts.traj
          ? ` traj=${r.trajLoadMs}ms scrub=${r.scrubMs.map((t) => t.toFixed(0)).join("/")}ms`
          : "") +
        (opts.play > 0
          ? ` play: shown=${r.playShownFps?.toFixed(1)}fps skipped=${r.playSkippedPct?.toFixed(0)}% ` +
            `still=${r.playLongestStillMs?.toFixed(0)}ms task=${r.playTaskMsPerFrame?.toFixed(1)}ms/frame ` +
            `peak=${r.playPeakRendererMB?.toFixed(1)}MB`
          : "") +
        (opts.idle > 0
          ? ` idle: task=${r.idleTaskMsPerSec?.toFixed(1)}ms/s frames=${r.idleFramesPerSec?.toFixed(1)}/s ` +
            `cpu renderer=${r.idleRendererCpuPct?.toFixed(1)}% gpu=${r.idleGpuCpuPct?.toFixed(1)}% ` +
            `total=${r.idleTotalCpuPct?.toFixed(1)}%`
          : "") +
        (r.errors.length ? ` errors=${JSON.stringify(r.errors)}` : ""),
    );
  }
}

const rows = [
  ["Time to structure visible (ms)", (r) => r.visibleMs, 0],
  ["Time to trajectory loaded (ms)", (r) => r.settledMs, 0],
  ...(opts.file || opts.open
    ? [
        ["File: time until shown (ms)", (r) => r.fileLoadMs, 0],
        ...(opts.open || (opts.scrub > 0 && !opts.traj)
          ? [["File: time until its frames play (ms)", (r) => r.fileFramesMs, 0]]
          : []),
        ["File: main-thread blocking (ms)", (r) => r.fileBlockingMs, 0],
        ["File: longest main-thread task (ms)", (r) => r.fileLongestTaskMs, 0],
        ...Array.from({ length: opts.traj ? 0 : opts.scrub }, (_, pass) => [
          `File: show every frame, pass ${pass + 1} (ms)`,
          (r) => r.fileScrubMs[pass],
          0,
        ]),
        ["File: peak renderer PSS while opening (MB)", (r) => r.filePeakRendererMB, 1],
        ["File: peak browser tree PSS while opening (MB)", (r) => r.filePeakTotalMB, 1],
      ]
    : []),
  ...(opts.traj
    ? [
        ["Trajectory: time until playable (ms)", (r) => r.trajLoadMs, 0],
        ["Trajectory: peak renderer PSS while opening (MB)", (r) => r.trajPeakRendererMB, 1],
        ["Trajectory: peak browser tree PSS while opening (MB)", (r) => r.trajPeakTotalMB, 1],
      ]
    : []),
  ...Array.from({ length: opts.traj ? opts.scrub : 0 }, (_, pass) => [
    `Trajectory: show every frame, pass ${pass + 1} (ms)`,
    (r) => r.scrubMs[pass],
    0,
  ]),
  ...(opts.play > 0
    ? [
        [`Play at ${opts.play} fps: frames shown (/s)`, (r) => r.playShownFps, 1],
        [`Play at ${opts.play} fps: frames never shown (%)`, (r) => r.playSkippedPct, 1],
        [`Play at ${opts.play} fps: longest standstill (ms)`, (r) => r.playLongestStillMs, 0],
        [
          `Play at ${opts.play} fps: main-thread time per shown frame (ms)`,
          (r) => r.playTaskMsPerFrame,
          1,
        ],
        [
          `Play at ${opts.play} fps: renderer process CPU (% of a core)`,
          (r) => r.playRendererCpuPct,
          0,
        ],
        [`Play at ${opts.play} fps: peak renderer PSS (MB)`, (r) => r.playPeakRendererMB, 1],
        [`Play at ${opts.play} fps: peak browser tree PSS (MB)`, (r) => r.playPeakTotalMB, 1],
      ]
    : []),
  ["Main-thread script until visible (ms)", (r) => r.scriptMs, 0],
  ["Transferred: JS (KB)", (r) => r.bytes.js / 1024, 0],
  ["Transferred: WASM (KB)", (r) => r.bytes.wasm / 1024, 0],
  ["Transferred: CSS (KB)", (r) => r.bytes.css / 1024, 0],
  ["Transferred: other (KB)", (r) => r.bytes.other / 1024, 0],
  ["Transferred: total (KB)", (r) => r.bytes.total / 1024, 0],
  ["JS heap used after GC (MB)", (r) => r.heapMB, 1],
  ["Renderer process PSS (MB)", (r) => r.rendererMB, 1],
  ["GPU process PSS (MB)", (r) => r.gpuMB, 1],
  ["Browser tree PSS (MB)", (r) => r.totalMB, 1],
  ...(opts.idle > 0
    ? [
        ["Idle: main-thread task time (ms/s)", (r) => r.idleTaskMsPerSec, 1],
        ["Idle: frames drawn (/s)", (r) => r.idleFramesPerSec, 1],
        ["Idle: renderer process CPU (% of a core)", (r) => r.idleRendererCpuPct, 1],
        ["Idle: GPU process CPU (% of a core)", (r) => r.idleGpuCpuPct, 1],
        ["Idle: browser tree CPU (% of a core)", (r) => r.idleTotalCpuPct, 1],
      ]
    : []),
];
const labels = builds.map((b) => b.label);
const lines = [];
lines.push(`| Metric (median of ${opts.runs}) | ${labels.join(" | ")} |`);
lines.push(`|---|${labels.map(() => "---:").join("|")}|`);
for (const [name, pick, digits] of rows) {
  const cells = labels.map((l) => {
    const m = median(results.get(l).map(pick));
    return m === null ? "n/a" : m.toFixed(digits);
  });
  lines.push(`| ${name} | ${cells.join(" | ")} |`);
}
console.log(`\n${lines.join("\n")}\n`);

const perfNames = new Set();
for (const l of labels)
  for (const r of results.get(l)) for (const p of r.perf) perfNames.add(p.name);
if (perfNames.size) {
  console.log(`| megane:* measure (median ms) | ${labels.join(" | ")} |`);
  console.log(`|---|${labels.map(() => "---:").join("|")}|`);
  for (const name of [...perfNames].sort()) {
    const cells = labels.map((l) => {
      const m = median(
        results
          .get(l)
          .map((r) => r.perf.filter((p) => p.name === name).reduce((s, p) => s + p.duration, 0)),
      );
      return m === null ? "n/a" : m.toFixed(1);
    });
    console.log(`| ${name} | ${cells.join(" | ")} |`);
  }
}
console.log(`\nJSON: ${JSON.stringify(Object.fromEntries(results))}`);
