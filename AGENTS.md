# Megane - Agent Instructions (Claude Code, Codex CLI)

## CRITICAL RULES

1. **Commit messages MUST be in English.** Never use Japanese or any other language in commit messages.
2. **NEVER use Puppeteer.** The repo uses **Playwright**:
   - The current `*.spec.ts` E2E suite uses `@playwright/test` via the local `playwright` 1.56 devDependency (installed by `npm ci`).
   - Legacy `*.mjs` scripts (`scripts/dev-preview.mjs`, `scripts/capture-screenshots.mjs`, `tests/e2e/test_vscode_render.mjs`, `tests/e2e/vscode_full_screen.test.mjs`, etc.) resolve Playwright through the shared helper `tests/e2e/utils/playwright.mjs` (`getChromium()`: project `node_modules` first, then the global install at `/opt/node22/lib/node_modules/`) — reuse it instead of adding a `createRequire` block.
   - `puppeteer` is **not** a dependency. Do not add it.
3. **Always build WASM before running the dev server or full build.** The WASM pkg directory (`crates/megane-wasm/pkg/`) does not exist until `npm run build:wasm` is run. In sandboxes the `wasm-opt` download is blocked, but `npm run build:wasm` now self-heals via `scripts/build-wasm.mjs` (auto-retries `wasm-pack --no-opt` so `pkg/package.json` is always written) — do **not** hand-edit `Cargo.toml` to toggle `wasm-opt` anymore. Force the fast path with `MEGANE_WASM_NO_OPT=1`. See the `build` skill.
4. **Always create a PR after pushing changes.** Use `gh pr create` to open a pull request. PR titles and descriptions must be in English. See the `github-cli` skill for remote URL workaround. Before reporting completion, verify CI passes with `gh run list`.
5. **In plan mode, strictly follow the approved plan.** Do not skip steps, reorder them, or add unplanned work. If the plan needs changes, explain the reason and get approval before deviating.
6. **All file formats should behave consistently across hosts.** When you add a parser or feature to one platform (standalone webapp, Jupyter widget, JupyterLab labextension, VSCode extension), register it on every host unless there is a host-specific reason not to. The single source of truth is `docs/docs/platform-support.md`; update its tables in the same PR. Host registration points: `crates/megane-core/src/formats.rs` (format registry; the WASM and PyO3 `parse_*` bindings are generated from it), `src/parsers/fileNames.ts` (`STRUCTURE_EXTS` / `TRAJECTORY_EXTS`, the standalone accept lists used by `LoadStructureNode.tsx` / `LoadTrajectoryNode.tsx`), `jupyterlab-megane/src/filetypes.ts`, `vscode-megane/package.json` `customEditors`. Walk the full checklist in the `add-format` skill — drift between hosts is the #1 source of "format X works in the webapp but not in VSCode/JupyterLab" bugs.
7. **The Jupyter widget (anywidget `MolecularViewer`) does not mount the visual pipeline editor.** Pipeline data still flows in via `MolecularViewer.set_pipeline()` (`_pipeline_json` + `_node_snapshots_data`), but the in-cell `PipelineEditor` UI is intentionally not rendered — the host cell chrome cannot reliably lay it out. Do not re-introduce a `pipeline=True` opt-in or a `_pipeline_enabled` traitlet. Visual editing lives in the standalone webapp, JupyterLab labextension, and VSCode extension only. The one allowed exception is the opt-in Quick Style panel (`MolecularViewer(quick_style=True)`, `src/components/QuickStylePanel.tsx`): it only edits node parameters through `src/pipeline/quickStyle.ts` (no graph UI) and writes the result back to `_pipeline_json`. Keep it that narrow — anything that needs the node graph belongs in the editor hosts.
8. **Codecov is a hard merge gate — write tests for every new line you add.** The `test-rust`, `test-ts`, and `test-python` jobs in `.github/workflows/ci.yml` upload coverage to Codecov via `.github/actions/codecov-upload` (`fail_ci_if_error: true` — note the input is `fail_ci_if_error`, not `fail_ci_on_error`; codecov-action silently ignores unknown inputs and the gate becomes a no-op), and `codecov.yml` requires **patch coverage ≥ 70 %** on every PR (project coverage is off, only the diff is gated). New parsers, pipeline nodes, React components, Python API, and Rust modules MUST ship with unit tests in the same PR — relying on E2E does not count because E2E coverage is unmeasured by Codecov. Reproduce the gate locally before pushing: `npm test -- --coverage` (TS → `coverage/ts/lcov.info`), `cargo llvm-cov --package megane-core --lcov --output-path lcov.info` (Rust), `python -m pytest --cov-report=xml:coverage.xml` (Python). The `make coverage-all` target (or `make coverage-ts` / `coverage` / `coverage-rust`) runs the same suites with local HTML reports (`coverage/{python,ts,rust}/`; Rust via `cargo tarpaulin`), not the exact CI upload files. If you genuinely cannot cover a line (e.g. unreachable defensive branch) document why in the PR description rather than disabling the check. See the `testing` skill for details.
9. **UI-affecting changes require E2E verification before PR creation.** Any edit under `src/`, `vscode-megane/src/`, `vscode-megane/media/`, `jupyterlab-megane/src/`, `crates/megane-wasm/src/`, the Vite configs (`vite.config.ts`, `vite.widget.config.ts`, `vite.lib.config.ts`, `vscode-megane/vite.webview.config.ts`), or `crates/megane-core/src/` paths whose output the renderer consumes counts as UI-affecting. Before opening the PR you MUST: (a) run every Playwright host project that exercises the changed host(s) (`webapp`, `widget-jupyterlab`, `widget-vscode`, `jupyterlab-doc`, `vscode`) plus the per-feature projects in the neighborhood (`format-loading`, `playback`, `sidebar`, `pipeline-editor`, `pipeline-file`, `render-modal`, `widget-api`, `camera`, `measurement`, `subsystems`, `trajectory-bonds`, `modify-node`, `phase2`); the `e2e-coverage` skill has the full table. (b) Confirm the **intended** UI change is reflected — extend specs or re-baseline only when the diff is genuinely intended, and visually inspect any new baseline PNG before committing it. (c) Sweep the rest of the matrix for **side effects** and treat unexpected pixel diffs, timeouts, or runtime errors as regressions to fix at the root, not baselines to update. (d) Commit any intentional baseline updates under `tests/e2e/baselines/<project>/` in the same PR, and if the intended change shifts pixels on a webapp or JupyterLab host, add the `update-e2e-baselines` label to the PR (or dispatch the "E2E update baselines" workflow on the branch) so `tests/e2e/baselines-ci/` is re-recorded (the E2E CI check fails on stale or missing CI baselines). (e) Note in the PR description which Playwright projects you ran and which baselines moved. Codecov (rule #8) covers unit coverage only; the E2E CI workflow covers webapp/JupyterLab pixel regressions, but the VSCode hosts and the local baseline set are still verified only by your local runs. See the `e2e-coverage`, `testing`, and `commit` skills. **This remote/sandbox environment CAN run E2E — do not skip rule #9 on the assumption that it can't; follow the `e2e-coverage` skill.** The webapp-hosted projects (`webapp`, `contract`, `format-loading`, `playback`, `sidebar`, `pipeline-editor`, `pipeline-file`, `render-modal`, and each feature matrix's `:webapp` variant) run here directly: `npm run build:wasm && npm run build:app`, then `PATH="$(pwd)/.venv/bin:$PATH" npx playwright test --project=<name>` (run `npx playwright install chromium` first: the Chromium preinstalled at `/opt/pw-browsers` is not the build the pinned `playwright` looks for, and every test then fails at launch with "Executable doesn't exist"; the config launches it headless with `--use-gl=swiftshader`). The JupyterLab hosts (`jupyterlab-doc`, `widget-jupyterlab`, `widget-api`) additionally need `uv sync --extra dev` + `npm run build:lab` and the labextension copy; the VSCode hosts (`vscode`, `widget-vscode`) need the npm-built code-server (`MEGANE_CODE_SERVER_USE_NPM=1 bash scripts/install-code-server.sh`, `libkrb5-dev`, `rg` on PATH) plus `MEGANE_E2E_MODE=1`. All setup, per-host quirks, and the sandbox pixel-drift notes are in the `e2e-coverage` skill. **Releases go further than a normal PR: a version bump MUST verify the viewer renders on ALL 5 host platforms by running the _full_ Playwright matrix (every host project + every feature project + the Phase-2 5×5 cross-host matrix), not just the `make test-all` subset — because the bump changes the shipped artifacts on every host and CI's E2E workflow covers only the webapp/JupyterLab hosts. See the `pre-release` skill Phase 3 and the `e2e-coverage` skill.**
10. **Every performance optimization MUST be measured before/after, and kept only if the numbers prove it helps.** A change justified as "faster" is not done until you have run an A/B measurement and shown the win in real numbers — never ship a perf change on reasoning alone. Reuse the perf harness: `scripts/profile-startup.mjs` (production-build startup time, bytes, JS heap and per-process memory, interleaved A/B across builds), `scripts/profile-streaming.mjs` (eager-vs-lazy structure loading, flips `window.__MEGANE_LAZY_XTC__`), `scripts/profile-loading.mjs`, `tests/e2e/utils/playwright.mjs` (`setupPerfHooks`/`collectPerf`), and the `megane:*` perf marks under the `window.__MEGANE_PERF__` gate (`src/perf.ts`). If the measurement shows no improvement — or a regression — do NOT merge the change: revert it or redesign until the numbers are favorable, and report the before/after table. (A real example: the first multi-frame XYZ/PDB streaming implementation measured 1.3–1.5× _slower_ than eager because it read the file twice; it had to be reworked before it was worth keeping.) When the local WASM is unoptimized (`wasm-opt = false` in sandboxes), note that absolute numbers are inflated but the relative A/B on the same `.wasm` is still valid. See the `testing` skill.
11. **Parsers read files as-is — anything that changes what the user sees is a pipeline node's job.** A parser (`crates/megane-core/src/`, the TS-side parsers in `src/parsers/` and `src/pipeline/executors/parse*.ts`, `python/megane/parsers/`) must return exactly what the file asserts: nothing added, dropped, reordered, shifted, or restyled. Symmetry expansion, molecule (un)wrapping, coordinate shifts, atom/bond filtering, supercell replication, PBC ghost atoms, bond-order rewrites, secondary-structure invention, coloring, and representation choices are node work (`add_bond`, `modify`, `filter`, `replicate`, `color`, `representation`, …) so the user can see, edit, and disable them in the pipeline editor. The **only** transformations allowed inside a parser are lossless canonicalizations: (a) unit / coordinate-system conversion to the canonical Å–Cartesian representation, but only when the source unit is read from the file (`magres`, `molden`, `gamess` style) or fixed by the format spec (GRO/XTC nm) — and it must be applied uniformly to *every* length-valued channel, velocities and cells included; (b) element resolution from the most authoritative field the file carries, in precedence order explicit atomic number > mass > type symbol > atom-name guess (`amber.rs` is the model; a bare type-id-as-Z proxy like LAMMPS dump is a documented last resort); (c) distance-based bond inference **only when the format carries no connectivity at all** for those atoms — never layered on top of file-declared bonds — with `n_file_bonds` kept accurate so downstream code can tell file bonds from inferred ones; (d) identity-preserving reindexing required for trajectory frame alignment (the LAMMPS dump id sort). Two corollaries: host components must never reimplement a node executor's transform (viewer code calls the executor, it doesn't fork it), and information the file carries but Megane doesn't render yet should still be parsed into `ParsedStructure` channels rather than silently discarded when another host/tool would use it. The 2026-08 parser-purity audit fixed every catalogued violation (PR #667) and its document was retired — do not introduce new ones. The only tolerated fallback is the LAMMPS dump type-id-as-Z proxy under carve-out (b); use `ParsedStructure::scalar_channels` for per-atom data Megane doesn't render yet and `ParsedStructure::warnings` for anything a parser must skip, so nothing is dropped silently. Remaining host-consistency follow-ups (rule #6 territory) are tracked in issue #668.
12. **Every LLM benchmark case is a prompt + JSON + image triple — never add one without all three.** `bench/llm/` grades Megane's pipeline generator, and a case is only gradeable when the prompt, the pipeline that answers it, and the picture that pipeline draws live together and stay in sync. To add a case, write the prompt and rubric in `bench/llm/dataset.ts` **and** create `bench/llm/golden/<case id>/` holding all three: `pipeline.megane.json`, `expected.png`, and a `meta.json` naming the fixture, the expectation in prose, and where the pipeline came from. The folder name *is* the dataset case id — `bench/llm/golden.ts` throws on a folder that names no case, and `tests/ts/bench/golden.test.ts` fails if any of the three files is missing — so the pairing cannot silently rot. Four rules make the triple worth having: (a) **capture the JSON, never hand-author it** — build the pipeline in the editor and take `store.serialize()`; hand-written references have shipped bond queries Megane rejects (`resname` is not a bond field) and node params that live on a different node type, and every one of them scored full marks against the static rubric while drawing nothing. (b) **Capture the PNG through `renderPipeline()` in `bench/llm/render.ts`** — the same path the bench grades a candidate through — and **look at it** before committing. (c) **Give every case a counterexample**: a named wrong pipeline that must NOT reproduce the image. An image comparison that accepts everything is indistinguishable from one that works, and `tests/e2e/bench-golden.spec.ts` asserts both directions for exactly that reason. (d) When the runner fails, **re-capture the pipeline, do not re-record the PNG** — a moved reference image hides the regression it was meant to catch. Cases whose picture provably cannot discriminate (the ephemeral data a `SerializedPipeline` does not carry — trajectory frames, volumetric grids, `fileVectors` — is dropped by `deserialize`, so `load_trajectory` and `load_vector` draw nothing after a round trip) must say so in `meta.json` rather than ship an image that grades nothing.

## Dev Environment Setup

Required tools (install if missing):

- `wasm-pack`: `cargo install wasm-pack`
- `maturin`: `pip install maturin` or `uv pip install maturin`
- Node.js 22+, Rust/Cargo, Python 3.10+, uv

Setup sequence:

```
npm install
cargo install wasm-pack     # if `which wasm-pack` fails
npm run build:wasm           # MUST run before dev server
uv sync --extra dev          # Python dependencies
```

## Project Overview

Megane is a molecular viewer: Rust core (parsers) + TypeScript/React frontend (Three.js) + Python backend (FastAPI/anywidget) + VSCode extension.
Rust compiles to both PyO3 (Python) and WASM (browser) via a Cargo workspace with three crates:

- `megane-core` — Core parsers (PDB, GRO, XYZ, MOL/SDF, MOL2, CIF, mmCIF, LAMMPS data, LAMMPS dump, AMBER topology (.prmtop), GROMACS topology (.top), PSF topology (.psf), XTC, DCD, AMBER NetCDF (.nc), ASE `.traj`, XCrySDen (.xsf/.axsf), CML, VASP, Molden, Chem3D XML (.c3xml), Odyssey, CASTEP magres, GAMESS output, CASTEP phonon, JCAMP-DX spectra; the registry is `crates/megane-core/src/formats.rs`)
- `megane-wasm` — WASM bindings (wasm-bindgen)
- `megane-python` — PyO3 Python extension

## Key Commands

### Build

| Command                     | What it does                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `npm run build:wasm`        | Compile Rust to WASM (MUST run first)                                                |
| `npm run build`             | Full build: WASM + tsc + Vite app + Vite widget + Vite lib + JupyterLab labextension |
| `npm run build:app`         | WASM + tsc + Vite app only                                                           |
| `npm run build:widget`      | Vite widget bundle + Megane Builder widget bundle                                    |
| `npm run build:lib`         | WASM + widget bundle + npm library bundle (`vite.lib.config.ts`)                     |
| `npm run build:lab`         | Build only the JupyterLab labextension (`jupyterlab-megane/`)                        |
| `npm run dev`               | Vite dev server (requires WASM already built)                                        |
| `maturin develop --release` | Build+install Python extension (editable)                                            |

### Test

| Command                                                               | What it does                                                                      |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `npm test`                                                            | TypeScript unit tests (vitest)                                                    |
| `npm test -- --coverage`                                              | vitest with V8 coverage → `coverage/ts/lcov.info` (matches Codecov upload)        |
| `cargo test -p megane-core`                                           | Rust parser tests                                                                 |
| `cargo llvm-cov --package megane-core --lcov --output-path lcov.info` | Rust coverage in the exact form CI uploads                                        |
| `python -m pytest`                                                    | Python tests (needs maturin develop first); pytest config already enables `--cov` |
| `python -m pytest --cov-report=xml:coverage.xml`                      | Python coverage in the exact form CI uploads                                      |
| `make coverage-all`                                                   | Run all three coverage targets locally before pushing                             |
| `npm run test:all`                                                    | vitest + full Playwright suite                                                    |
| `make test-all`                                                       | Python + TypeScript + Rust + active Playwright projects + notebooks + integration |

#### E2E (Playwright)

E2E runs in two places with two separate baseline sets:

- **CI** (`.github/workflows/e2e.yml`) runs the webapp-host and JupyterLab-host projects inside the pinned Playwright container (`mcr.microsoft.com/playwright:v<playwright-version>-noble` — the tag must match the `playwright` devDependency; bump them together) against `tests/e2e/baselines-ci/`. Those baselines are re-recorded **in CI itself** by the "E2E update baselines" `workflow_dispatch` workflow (add the `update-e2e-baselines` label to the PR, or Actions → E2E update baselines → pick the branch), which commits the PNGs back to the branch — never capture `baselines-ci` PNGs outside that container. A missing CI baseline fails the check (`MEGANE_E2E_REQUIRE_BASELINE=1`), so a PR that adds pixel specs must also dispatch the update workflow. The VSCode-hosted projects (`vscode`, `widget-vscode`) are **not** in CI.
- **Locally** (including this sandbox), the full matrix runs against `tests/e2e/baselines/<project>/` exactly as before — re-baseline locally and commit PNGs there. `MEGANE_E2E_BASELINE_DIR` switches the baseline root; leave it unset for local work.

Full runbook including environment setup, per-host quirks, and matrix expansion lives in `.agents/skills/e2e-coverage/SKILL.md`.

| Category                  | Scripts                                                                                                                                         | Notes                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full sweep                | `npm run test:e2e`                                                                                                                              | All Playwright projects                                                                                                                                                          |
| Host projects             | `:webapp`, `:contract`, `:widget-jupyterlab`, `:widget-vscode`, `:jupyterlab-doc`, `:vscode`                                                    | `:webapp` / `:contract` run a Vite static server on port 15173; `:widget-vscode` / `:vscode` need `MEGANE_E2E_MODE=1` + code-server (see below)                                  |
| Feature × 5-host matrices | `:modify-node`, `:camera`, `:measurement`, `:subsystems`, `:trajectory-bonds`                                                                   | Each runs the feature on `webapp`, `jupyterlab-doc`, `vscode`, `widget-jupyterlab`, `widget-vscode`. Per-host variants exist (e.g. `:trajectory-bonds:webapp`, `:camera:webapp`) |
| Single-feature projects   | `:format-loading`, `:playback`, `:sidebar`, `:licorice`, `:widget-api`, `:widget-examples`, `:pipeline-editor`, `:pipeline-file`, `:remote-files`, `:builder`, `:render-modal`, `:atom-bond-junction`, `:templates`, `:phase2`, `:xr` | Webapp host unless the project name encodes another                                                                                                                              |
| Legacy mjs runner         | `:vscode:legacy`, `:vscode:legacy:update`                                                                                                       | `tests/e2e/vscode_full_screen.test.mjs`                                                                                                                                          |
| Re-baseline flag          | `MEGANE_E2E_UPDATE=1 npm run test:e2e:<project>`                                                                                                | Unlinks the existing baseline before capture                                                                                                                                     |

This table lists the npm-scripted projects; the **authoritative project list is `playwright.config.ts`**. Some webapp-hosted regression projects (`heterogeneous-traj`, `trajectory-bonds-vdw-leak`, `water-line`, `inspector`, `resname-filter-opacity`) have no npm script and run via `npx playwright test --project=<name>`; the feature × host matrix projects use `<feature>__<host>` internal names (e.g. `trajectory-bonds__webapp`).

When invoking Playwright directly (`npx playwright test ...`), prefix with `PATH="$(pwd)/.venv/bin:$PATH"` so the `jupyterlab-doc` / `widget-jupyterlab` projects can spawn the venv `jupyter`. `uv run --no-sync make test-all` already does this implicitly (keep `--no-sync` once `maturin develop` has run: a plain `uv run` reinstalls Megane from uv's own cached build, labextension included, and that build can predate the last `npm run build`). Re-baseline only when the failure is a pixel diff; treat timeouts and runtime errors as real regressions and fix the root cause instead.

The `:vscode` / `:widget-vscode` projects need code-server. In a sandboxed/proxied env the default `code-server.dev` binary download is blocked (HTTP 403); build from npm instead with `sudo apt-get install -y libkrb5-dev && MEGANE_CODE_SERVER_USE_NPM=1 bash scripts/install-code-server.sh`, then point the run at `MEGANE_CODE_SERVER_BIN="$(pwd)/.code-server/node_modules/.bin/code-server"`. The `e2e-coverage` skill has the full runbook.

### Lint / Format / Preview

| Command                                     | What it does             |
| ------------------------------------------- | ------------------------ |
| `npm run lint` / `lint:fix`                 | ESLint over `src/`       |
| `npm run format` / `format:check`           | Prettier over `src/`     |
| `node scripts/dev-preview.mjs --screenshot` | Dev preview screenshots  |
| `node scripts/capture-screenshots.mjs`      | Hero screenshot for docs |

## LLM pipeline generator (src/ai)

The AI assistant docked in the pipeline editor's Editor tab
(`src/components/PipelineChatBox.tsx`) turns a natural-language request into a
`SerializedPipeline`. Each request carries the current graph, the selected
nodes, and the recent turns (`src/ai/editContext.ts`), and the result is
installed with the store's `applyGeneratedPipeline`, which keeps loaded files
attached and records an undo checkpoint (`src/pipeline/generatedApply.ts`). It **self-checks its own output**: after each generation
`collectPipelineErrors()` (`src/ai/validatePipeline.ts`) runs the schema check,
the selection-DSL syntax check, and `src/ai/selfCheck.ts` — edge typing via
`canConnect`, two viewport branches that both change how the same atoms are
drawn (particle branches are merged per atom, so an unfiltered base beside a
`filter → modify(opacity: 0)` branch is the correct way to hide a species; what
gets flagged is two competing non-default treatments for one atom, whose winner
is unspecified), and, when a structure is loaded, the graph is actually executed
so the real `nodeErrors` (`Filter returned 0 atoms`, `Replicate requires a unit
cell`, …) come back. Findings are fed into the **same** conversation and the
model is asked to fix them, up to `MAX_REPAIR_ROUNDS` (`src/ai/generation.ts`).

Two rules when touching this code: the self-check must never report a node the
model did not write (`deserializePipeline` normalizes the graph and injects an
`add_bond` node plus default viewport edges), and it must never report a finding
that only means "the user has not opened a file yet" — every generated pipeline
has `fileName: null` by design. Both are enforced by `tests/ts/ai/selfCheck.test.ts`.

Megane Builder's Flow mode has the same assistant (`src/builder/flow/FlowChatBox.tsx`,
prompt / self-check in `src/builder/flow/ai/`), built on the shared provider loop
(`src/ai/generation.ts`, `runGeneration`) and dock (`src/components/AssistantDock.tsx`):
it emits a `SerializedFlow`, applied with the flow store's `applyGenerated` (one Undo
step; unchanged blocks keep their results). Both rules above hold for its check too
(a *Manual structure* block with nothing open is not a finding), enforced by
`tests/ts/builder/flow/ai/check.test.ts`.

## LLM Prompt-Eval CI (bench/llm)

`bench/llm/` is a prompt-suite + scorer that grades Megane's LLM pipeline
generator (`src/ai/prompt.ts` + skills, including the self-check repair loop) on
a fixed dataset of requests. Adding
the **`llm-eval`** label to a PR runs `.github/workflows/llm-prompt-eval.yml`,
which scores the PR branch and its base branch via OpenRouter, Preferred
Networks' PLaMo API, or the Anthropic API — the provider comes from the
`MEGANE_LLM_BENCH_PROVIDER` repository variable (`openrouter`, the default, or
`plamo` / `anthropic`), reading the matching `OPENROUTER_API_KEY` /
`PLAMO_API_KEY` / `ANTHROPIC_API_KEY` secret of the `llm-eval` environment; the model defaults per
provider (`anthropic/claude-haiku-4.5` / `plamo-3.0-prime` / `claude-haiku-4-5`)
and is overridable via the `MEGANE_LLM_BENCH_MODEL` repository variable — and posts a
before/after score comparison as a PR comment. It is opt-in (real, paid API calls) and only runs for PRs from
branches within this repository (forks don't get secrets). The job also only
runs for actors listed in the `LLM_EVAL_ALLOWED_USERS` repository variable (a
JSON array of usernames, defaults to `["hodakamori"]`), so applying the label
as another user is a no-op. See `bench/llm/README.md` for the full rubric and
local usage.

`bench/flow/` is the same for Megane Builder's Flow assistant, with one more
dimension: every generated flow is **run** in Node (production `runFlow`,
`megane-rdkit` for SMILES, the reference tool server's recorded results) and
what its output block builds is graded. Every case needs a reference answer and
counterexamples in `bench/flow/golden.ts` (built through the flow store, never
hand-written JSON); `tests/ts/bench/flow-bench.test.ts` fails unless each
reference scores 1.0 when run and a counterexample fails on what it builds.
The **`llm-eval-flow`** label runs `.github/workflows/llm-flow-eval.yml` with
the same provider variables, secrets and allowlist. See `bench/flow/README.md`.

## Skills

Project-specific skills are defined in `.agents/skills/<name>/SKILL.md` (the vendor-neutral [Agent Skills](https://agentskills.io/specification) layout). Codex CLI discovers that directory natively; Claude Code reads the same files through the `.claude/skills` symlink. Each skill provides instructions for a specific workflow. Always follow the skill's instructions when performing the corresponding task. Invoke one explicitly with `/<name>` in Claude Code or `$<name>` in Codex.

A shared SessionStart hook (`.agents/hooks/session-start.sh`, wired from `.claude/settings.json` for Claude Code and `.codex/hooks.json` for Codex) injects a reminder pointing here at the start of every session and asks the agent to verify that the skills below are loaded (`available skills` in Claude Code's system reminder, `/skills` in Codex).

| Skill          | What it covers                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `commit`       | Git commit guidelines (English-only messages, conventional style, post-commit CI verification) |
| `github-cli`   | `gh` CLI usage, including the remote-URL workaround for sandboxed envs                         |
| `dev-setup`    | Verifying / installing the dev toolchain (wasm-pack, maturin, uv, Node 22+)                    |
| `build`        | Build commands and required ordering (WASM first)                                              |
| `testing`      | Test taxonomy across TypeScript, Rust, Python, and E2E                                         |
| `e2e-coverage` | Full Playwright matrix runbook across the 5 host platforms                                     |
| `preview`      | Screenshot/video capture for visual review                                                     |
| `pre-release`  | Pre-release checklist (tests, version bump, **full 5-platform E2E matrix**, dry-run, tag)      |
| `post-release` | Post-release verification (publish workflows, package availability, docs)                      |
| `add-format`   | Per-host registration checklist for new file formats (enforces CRITICAL RULE #6)               |
| `add-node`     | Registration checklist for new visual-pipeline node types (types, catalog, executor, UI, builders) |

Total: 11 skills.

### Agent tooling layout

One set of instructions, skills, and hooks serves every agent. Edit the shared files; never fork per tool.

| Purpose | Shared source of truth | Claude Code | Codex CLI |
| --- | --- | --- | --- |
| Project instructions | `AGENTS.md` (this file) | `CLAUDE.md` is a shim that imports it with `@AGENTS.md` | Read natively (`AGENTS.md` at the git root) |
| Skills | `.agents/skills/<name>/SKILL.md` | `.claude/skills` → symlink to `../.agents/skills` | Read natively (`.agents/skills/` at the git root) |
| SessionStart hook | `.agents/hooks/session-start.sh` | `.claude/settings.json` | `.codex/hooks.json` |
| Tool config | — | `.claude/settings.json` | `.codex/config.toml` (raises `project_doc_max_bytes` above this file's size) |

Rules for keeping the two hosts in sync:

- Every `SKILL.md` frontmatter needs both `name` (equal to its directory name, lowercase/hyphens) and `description` (≤ 1024 chars): Codex requires `name`, Claude Code only recommends it. `tests/ts/agent-skills.test.ts` checks the layout, the symlink, the hook JSON, and that the skill list in this file and in the hook script match the directories.
- Add a skill by creating `.agents/skills/<name>/SKILL.md` and adding a row to the table above plus the hook's skill list. Do not put anything under `.claude/skills/` directly — it is a symlink and the file would land in `.agents/skills/` anyway.
- **Codex only applies the project `.codex/` layer (config, hooks) once the project is trusted** — accept the trust prompt on first launch or set `[projects."<absolute path>"] trust_level = "trusted"` in `~/.codex/config.toml`. Skills and `AGENTS.md` load regardless of trust.
- **Windows checkouts need symlink support** (`git config core.symlinks true` with Developer Mode or an elevated shell, then re-checkout) or Claude Code will see `.claude/skills` as a plain text file and load no project skills. Codex is unaffected because it reads `.agents/skills/` directly.
- Keep this file tool-neutral: no `.claude/`-only paths, no Claude- or Codex-specific UI wording outside this section. Keep it under Codex's combined AGENTS.md budget (`project_doc_max_bytes`, raised in `.codex/config.toml`); the vitest guard fails if the file outgrows that setting.

## Architecture

- TypeScript source: `src/` (import alias `@/` → `src/`)
- Python source: `python/megane/`
- Rust crates: `crates/{megane-core,megane-python,megane-wasm}/`
- VSCode extension workspace: `vscode-megane/` (extension code + `vite.webview.config.ts` for the webview bundle)
- RDKit WebAssembly toolchain: lives in its own repository, [hodakamori/megane-rdkit](https://github.com/hodakamori/megane-rdkit) (npm package `megane-rdkit`; Emscripten build of RDKit, currently ETKDG embedding + MMFF/UFF for Builder's 3D conformer generation). It was split out of this repo's former `rdkit-wasm/` directory; Megane consumes the `megane-rdkit-<RDKIT_TAG>` artifact its CI builds rather than compiling RDKit itself
- JupyterLab labextension source: `jupyterlab-megane/` (built with `@jupyterlab/builder` / webpack, imports the shared `src/` viewer via webpack alias `@megane/*`)
- Vite configs at repo root:
  - `vite.config.ts` — webapp (three entries: `index.html` the viewer, `builder.html` Megane Builder — the standalone structure editor, `multi-instance.html` the two-viewer E2E harness)
  - `vite.widget.config.ts` — anywidget bundle
  - `vite.lib.config.ts` — npm library (`megane-viewer`) bundle
  - `vite.docs-demo.config.ts` — docs demo build
  - `vite.builder-widget.config.ts` — Megane Builder anywidget bundle (`megane.Builder`, built into `python/megane/static/`)
  - VSCode webview configs live at `vscode-megane/vite.webview.config.ts` (viewer) and `vscode-megane/vite.builder.config.ts` (Builder, `media/builder/`) — not at repo root
- Playwright config at repo root: `playwright.config.ts` (declares all E2E projects)
- App builds to: `python/megane/static/app/` (the viewer at `/`, Megane Builder at `/builder.html`)
- Widget builds to: `python/megane/static/widget.js` (+ `builder_widget.js`); `npm run build` / `build:lib` also write the npm package copy `dist/widget.js` next to the library bundle `dist/lib.js`
- JupyterLab labextension builds to: `wheel-share/data/share/jupyter/labextensions/megane-jupyterlab/` and is shipped in the wheel via `[tool.maturin] data = "wheel-share"`
- Test fixtures: `tests/fixtures/` (PDB, XYZ, XTC files)
- E2E baselines: `tests/e2e/baselines/<project>/` (committed PNGs for the `*.spec.ts` 3-layer suite)
- Legacy `*.test.mjs` snapshots: `tests/e2e/snapshots/` (kept while the legacy runners survive)
