/**
 * Playwright config for the profilers of this folder (`*.perf.ts`: opening
 * files in the hosts, playback in the Jupyter widget and from `megane serve`).
 * Kept apart from playwright.config.ts so that they never run as part of the
 * E2E suite; see each spec's header for usage.
 */
import { defineConfig } from "playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.perf\.ts$/,
  workers: 1,
  reporter: "list",
  use: {
    headless: true,
    launchOptions: { args: ["--disable-dev-shm-usage"] },
  },
});
