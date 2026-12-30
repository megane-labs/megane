import { defineConfig } from "vite";
import path from "path";
import {
  forbidWorkerFiles,
  minifyWhitespace,
  noGraphEditorAlias,
  noWasmAlias,
  prodDefine,
  srcAlias,
  syncParseAlias,
} from "./vite.shared";

export default defineConfig({
  plugins: [forbidWorkerFiles(), minifyWhitespace()],
  resolve: {
    alias: [
      // The widget draws what Python has read, and has no graph editor.
      syncParseAlias(),
      noWasmAlias(),
      noGraphEditorAlias(),
      srcAlias(),
    ],
  },
  define: prodDefine,
  build: {
    outDir: "python/megane/static",
    emptyOutDir: false,
    lib: {
      entry: path.resolve(__dirname, "src/widget.ts"),
      formats: ["es"],
      fileName: () => "widget.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
    minify: true,
    sourcemap: false,
  },
});
