// Run the wasm32 kernels on systems from a JSON file and print the results.
//   node tests/wasm/run.mjs path/to/mace_wasm.wasm input.json > output.json
// input: {"cases": [{"model": name, "positions": [...3n], "numbers": [...],
//                    "cell": [...9], "pbc": [b,b,b], "f32": bool}]}
import { readFileSync } from "node:fs";

const [wasmPath, inputPath] = process.argv.slice(2);
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const m = instance.exports;
const dec = new TextDecoder();
const names = [];
for (let i = 0; i < m.mace_n_models(); i++) {
  const buf = m.mace_alloc(256);
  const len = m.mace_model_name(i, buf, 256);
  names.push(dec.decode(new Uint8Array(m.memory.buffer, buf, len)));
  m.mace_free(buf, 256);
}
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const results = [];
for (const c of input.cases) {
  const model = names.indexOf(c.model);
  if (model < 0) { results.push({ error: `model ${c.model} not in ${names}` }); continue; }
  const n = c.numbers.length;
  const pos = m.mace_alloc(24 * n), nums = m.mace_alloc(4 * n), cell = m.mace_alloc(72);
  const en = m.mace_alloc(8), fo = m.mace_alloc(24 * n);
  new Float64Array(m.memory.buffer, pos, 3 * n).set(c.positions);
  new Uint32Array(m.memory.buffer, nums, n).set(c.numbers);
  new Float64Array(m.memory.buffer, cell, 9).set(c.cell);
  const pbc = (c.pbc[0] ? 1 : 0) | (c.pbc[1] ? 2 : 0) | (c.pbc[2] ? 4 : 0);
  const t0 = performance.now();
  const rc = m.mace_compute(model, n, pos, nums, cell, pbc, c.f32 ? 1 : 0, en, fo);
  const ms = performance.now() - t0;
  results.push({
    rc,
    ms,
    energy: new Float64Array(m.memory.buffer, en, 1)[0],
    forces: Array.from(new Float64Array(m.memory.buffer, fo, 3 * n)),
  });
  for (const [p, b] of [[pos, 24 * n], [nums, 4 * n], [cell, 72], [en, 8], [fo, 24 * n]]) m.mace_free(p, b);
}
console.log(JSON.stringify({ simd128: m.mace_simd128() === 1, models: names, results }));
