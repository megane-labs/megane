/**
 * What the playback profilers (`widget-playback.perf.ts`,
 * `serve-playback.perf.ts`) share: a proxy that adds network latency, a page
 * whose draw calls cost nothing, and the measurement of one play.
 */
import type { BrowserContext, Frame, Page } from "playwright/test";
import { writeFileSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";

/**
 * Forward `port` to `target`, delivering every chunk `delayMs` late, in order.
 * It stands in for a slow network because DevTools' throttling leaves
 * websockets alone.
 */
export function startDelayProxy(port: number, target: number, delayMs: number): Promise<Server> {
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

/**
 * Turn the draw calls of a page into no-ops (uploads still happen): headless
 * Chromium draws WebGL in software, which a real GPU would take off the CPU, so
 * the numbers show what megane and its host cost. Runs in the page.
 */
export function stopDrawing(): void {
  const gl = WebGL2RenderingContext.prototype as unknown as Record<string, () => void>;
  for (const call of [
    "drawArrays",
    "drawElements",
    "drawArraysInstanced",
    "drawElementsInstanced",
  ]) {
    gl[call] = () => {};
  }
}

/** Record when each frame is drawn, without drawing them (see `stopDrawing`). */
export async function measureWithoutDrawing(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    (globalThis as { __MEGANE_PERF__?: boolean }).__MEGANE_PERF__ = true;
  });
  await context.addInitScript(stopDrawing);
}

/**
 * Choose the playback rate, and let the page settle before it is measured.
 * `scope` is the frame the viewer is in, if it is not the page itself.
 */
export async function selectFps(
  page: Page,
  fps: number,
  scope: Page | Frame = page,
): Promise<void> {
  await scope.getByTestId("playback-fps").first().selectOption(String(fps));
  await page.waitForTimeout(1000);
}

export interface PlaybackSample {
  /** Frames drawn. */
  frames: number;
  /** Frames drawn per second. */
  shown: number;
  /** The longest time the picture did not change (ms). */
  still: number;
  /** Main-thread task time per drawn frame (ms). */
  main: number;
}

/** Press Play for `playMs`; `profile` names a `.cpuprofile` to write of it. */
export async function measurePlay(
  page: Page,
  playMs: number,
  profile = "",
  scope: Page | Frame = page,
): Promise<PlaybackSample> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const taskSeconds = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration")
      ?.value ?? 0;
  const toggle = scope.getByTestId("playback-toggle").first();
  const t0 = await scope.evaluate(() => performance.now());
  const task0 = await taskSeconds();
  if (profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.start");
  }
  await toggle.click();
  await page.waitForTimeout(playMs);
  if (profile) {
    writeFileSync(profile, JSON.stringify((await cdp.send("Profiler.stop")).profile));
  }
  await toggle.click();
  const t1 = await scope.evaluate(() => performance.now());
  const task1 = await taskSeconds();
  const drawn = await scope.evaluate(
    () => (window as { __meganeFrameTimes?: number[] }).__meganeFrameTimes ?? [],
  );
  await cdp.detach();
  const times = drawn.filter((t) => t >= t0 && t <= t1);
  const stamps = [t0, ...times, t1];
  return {
    frames: times.length,
    shown: times.length / ((t1 - t0) / 1000),
    still: Math.max(...stamps.slice(1).map((t, i) => t - stamps[i])),
    main: (1000 * (task1 - task0)) / Math.max(1, times.length),
  };
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
