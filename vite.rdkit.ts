/**
 * Build setting for bundles that ship megane Builder's RDKit worker
 * (`src/builder/library/embed.worker.ts`).
 *
 * rdkit-wasm falls back to `new URL("rdkit-wasm.wasm", import.meta.url)`
 * when it is given no `locateFile`, and Vite turns that into a second copy of
 * the 3.5 MB module inside the worker build (inlined as a data URL in library
 * mode). The Builder always passes `locateFile` (`embed.ts` resolves the URL
 * on the main thread), so the fallback is replaced by the bare file name.
 */
import type { Plugin } from "vite";

export function rdkitNoDefaultWasm(): Plugin {
  return {
    name: "rdkit-wasm-no-default-wasm",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("rdkit-wasm") || !code.includes("rdkit-wasm.wasm")) return null;
      return {
        code: code.replace(
          /new URL\(\s*["']rdkit-wasm\.wasm["']\s*,\s*import\.meta\.url\s*\)/g,
          '"rdkit-wasm.wasm"',
        ),
        map: null,
      };
    },
  };
}
