/**
 * Stand-in for `rdkit-wasm/dist/rdkit-wasm.wasm?url` in bundles that do
 * not carry the RDKit module (the Jupyter widget, which installs a
 * `setRDKitWasmSource` provider that asks the kernel for it instead).
 */
export default "";
