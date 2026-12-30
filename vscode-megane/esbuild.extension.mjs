// Bundle the extension host into out/.
//
// The extension ships without node_modules (.vscodeignore), so everything it
// needs at runtime is bundled here; `vscode` is provided by the editor. The
// MCP SDK behind the Builder's tool servers is a second bundle,
// out/sdkClient.js, which extension.js loads on the first tool-server
// connection (the `./sdkClient` import stays a runtime `require`), so
// activating the extension does not parse it. The target is the Node.js of
// the oldest VS Code in `engines` (1.90 ships Node.js 20, the MCP SDK's
// minimum).
import { build, context } from "esbuild";

const shared = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode", "./sdkClient"],
  // `import("./sdkClient")` becomes `require("./sdkClient")`, resolved beside
  // extension.js; a native import() from CommonJS would need the extension.
  supported: { "dynamic-import": false },
  // The WASM glue's default location for its .wasm; hostFiles.ts passes the bytes.
  logOverride: { "empty-import-meta": "silent" },
  sourcemap: true,
  logLevel: "info",
};
const bundles = [
  { ...shared, entryPoints: ["src/extension.ts"], outfile: "out/extension.js" },
  { ...shared, entryPoints: ["src/sdkClient.ts"], outfile: "out/sdkClient.js" },
];

if (process.argv.includes("--watch")) {
  for (const options of bundles) await (await context(options)).watch();
} else {
  await Promise.all(bundles.map((options) => build(options)));
}
