# Contributing to Megane

Thank you for your interest in contributing to Megane. This document covers the development setup, testing, and submission process.

## Development Setup

Prerequisites: Node.js 22+, Rust (stable), Python 3.10+, [uv](https://github.com/astral-sh/uv).

```bash
# Install dependencies
npm install
cargo install wasm-pack       # if not already installed
npm run build:wasm             # MUST run before the dev server
uv sync --extra dev            # Python dependencies

# Build the Python extension (editable)
maturin develop --release
```

After setup, you can start the dev server with `npm run dev`.

To try the AI chat against the free-demo LLM proxy locally, run
`npm run dev:llm-proxy` (`scripts/dev-llm-proxy.sh`): it starts the Cloudflare
Worker in `workers/llm-proxy/` with `wrangler dev` and points the Vite dev
server at it. Copy `workers/llm-proxy/.dev.vars.example` to `.dev.vars` and fill
in a provider key first.

## Running the VSCode and JupyterLab Extensions Locally

After completing the Development Setup above, you can build and use either extension interactively on your machine.

### VSCode extension (via VSIX)

```bash
cd vscode-megane
npm install
npm run build       # builds webview bundle + extension
npm run package     # produces vscode-megane-<version>.vsix
code --install-extension ./vscode-megane-<version>.vsix
```

Open any supported file (the full list per host is in [`docs/docs/platform-support.md`](docs/docs/platform-support.md)) or a `.megane.json` pipeline file in VSCode to launch the Megane viewer.

To iterate on the extension code without repackaging, open `vscode-megane/` in VSCode and press `F5` to launch the Extension Development Host (after `npm run build`).

### JupyterLab extension

```bash
npm run build:lab          # builds labextension into wheel-share/...
maturin develop --release  # installs python pkg + ships labextension into the env
jupyter labextension list  # confirm "megane-jupyterlab" is enabled
jupyter lab
```

Double-click any supported structure file in the JupyterLab file browser, or use the anywidget API in a notebook:

```python
import megane
megane.view("path/to/protein.pdb")
```

If `jupyter labextension list` does not show Megane after `maturin develop`, copy the labextension manually:

```bash
mkdir -p "$(jupyter --data-dir)/labextensions"
cp -r wheel-share/data/share/jupyter/labextensions/megane-jupyterlab \
      "$(jupyter --data-dir)/labextensions/"
```

## Running Tests

| Command | Scope |
|---|---|
| `npm test` | TypeScript unit tests (vitest) |
| `cargo test -p megane-core` | Rust parser tests |
| `python -m pytest` | Python tests (requires `maturin develop` first) |
| `make test-all` | All of the above combined |

Please run `make test-all` before submitting a pull request.

### E2E tests and pixel baselines

UI-affecting changes are covered by a Playwright E2E suite with pixel-diff baselines. It runs in two places:

- **CI** runs the webapp-host and JupyterLab-host projects inside a pinned Playwright container (`.github/workflows/e2e.yml`), comparing against `tests/e2e/baselines-ci/`. If your change intentionally alters rendered pixels, re-record those baselines by adding the **`update-e2e-baselines`** label to your PR (or dispatching the **"E2E update baselines"** workflow on your branch from the Actions tab) — it re-captures them in the same container and commits the PNGs. Do not capture `baselines-ci` PNGs on your own machine; they only match when recorded inside the container. For fork PRs, a maintainer will run the workflow for you.
- **Locally** you can run the full matrix, including the VSCode-hosted projects that CI does not cover (`npm run test:e2e`, or per-project scripts like `npm run test:e2e:webapp`). Local runs use the separate `tests/e2e/baselines/` set; re-baseline with `MEGANE_E2E_UPDATE=1` when a pixel change is intended.

Codecov measures unit-test coverage only (patch coverage ≥ 70 % is required on every PR); E2E does not count toward it, so new code still needs unit tests.

Maintainers: the Codecov upload needs `CODECOV_TOKEN` stored **twice** — once as an Actions secret and once as a Dependabot secret (Settings → Secrets and variables → Dependabot). GitHub withholds Actions secrets from Dependabot-triggered runs, and without a token Codecov rejects the upload, so those PRs never receive a `codecov/patch` status at all. `.github/actions/codecov-upload` fails the job with an explicit message when that happens.

### CI on fork pull requests

Everything you need runs automatically on PRs from forks — no secrets or special setup required on your side:

- The full CI suite (lint, Rust/TS/Python tests, builds) and the E2E pixel checks run on fork PRs; the E2E jobs compare against the `tests/e2e/baselines-ci/` PNGs committed in the repository.
- Coverage uploads work without a token: this is a public repository, so codecov-action falls back to a tokenless upload for fork PRs. If the upload step itself fails transiently (e.g. a rate limit), ask a maintainer to re-run the job — do not try to work around the coverage gate.
- The **"E2E update baselines"** flow (the `update-e2e-baselines` label) cannot push to fork branches, so if your change intentionally shifts pixels, say so in the PR description and a maintainer will re-record `baselines-ci/` for you.
- The `llm-eval` label is maintainer-only (it triggers paid API calls) and is a no-op for other users.

## Code Style

- **TypeScript** -- Strict mode enabled. Use the `@/` import alias for paths under `src/`.
- **Rust** -- Stable toolchain. Run `cargo fmt` and `cargo clippy` before committing.
- **Python** -- Target Python 3.10+. Follow PEP 8 conventions.

Commit messages must be written in English.

## Design Rules

A few project-wide rules come up in almost every review — knowing them up
front saves a round trip:

- **Parsers read files as-is.** A parser must return exactly what the file
  asserts — nothing added, dropped, reordered, or restyled. Anything that
  changes what the user *sees* (symmetry expansion, unwrapping, filtering,
  supercells, bond rewrites, coloring, …) belongs in a pipeline node, so the
  user can see and disable it in the editor. The only transformations allowed
  inside a parser are lossless canonicalizations (unit conversion declared by
  the file/format, element resolution, bond inference *only* when the format
  carries no connectivity, identity-preserving reindexing). Per-atom data
  Megane doesn't render yet belongs in `ParsedStructure::scalar_channels`,
  and anything a parser must skip surfaces through
  `ParsedStructure::warnings` — please do not introduce new violations.
- **New file formats and pipeline nodes must work on every host.** Megane
  ships as a webapp, Jupyter widget, JupyterLab extension, VSCode extension,
  and Python API. When you add a format or node, register it on all of them
  (the walkthroughs in
  [`docs/docs/dev/architecture.md`](docs/docs/dev/architecture.md) and
  [`docs/docs/dev/custom-nodes.md`](docs/docs/dev/custom-nodes.md) list every
  registration point) and update the tables in
  [`docs/docs/platform-support.md`](docs/docs/platform-support.md) in the same
  PR. Host drift is the #1 source of "works in the webapp but not in VSCode"
  bugs.
- **Performance changes must be measured.** A change justified as "faster"
  needs a before/after A/B measurement (see `scripts/profile-loading.mjs` and
  `scripts/profile-streaming.mjs`), and is only merged if the numbers show a
  win. Include the before/after table in the PR description.

## Submitting a Pull Request

1. Fork the repository and create a feature branch from `main`.
2. Make your changes, keeping commits focused and well-described.
3. Run `make test-all` and confirm all tests pass.
4. Open a pull request against `main` and fill out the PR template.
5. A maintainer will review your PR. Please address any feedback promptly.

## CI credentials (maintainers)

Publishing and deploying use short-lived OIDC credentials wherever the target supports them, so the repository holds as few long-lived secrets as possible. Every secret that remains belongs to a GitHub **environment**, except the Codecov token.

| Workflow | Credential | Where it lives |
| --- | --- | --- |
| `publish-pypi.yml` | PyPI trusted publishing (OIDC) | pypi.org → project → Publishing: `megane-labs/megane`, `publish-pypi.yml`, environment `pypi` |
| `publish-npm.yml` | npm trusted publishing (OIDC) | npmjs.com → `megane-viewer` → Settings → Trusted publishing: `megane-labs/megane`, `publish-npm.yml`, environment `npm` |
| `publish-vscode.yml` | Marketplace trusted publishing (OIDC, `vsce publish --oidc`) | marketplace.visualstudio.com/manage → publisher → Trusted Publishing: `megane-labs`, `megane`, `publish-vscode.yml`, environment `vscode` |
| `deploy.yml` | AWS IAM role via OIDC | `AWS_ROLE_ARN` repository variable; the role trusts `repo:megane-labs@320438156/megane@1168431595:environment:demo` |
| `deploy-llm-proxy.yml` | `CLOUDFLARE_API_TOKEN` | secret of the `cloudflare` environment |
| LLM proxy Worker | `PLAMO_API_KEY`, `OPENROUTER_API_KEY` | Worker secrets only (`wrangler secret put`), never in GitHub |
| `llm-prompt-eval.yml`, `llm-flow-eval.yml` | `OPENROUTER_API_KEY` / `PLAMO_API_KEY` / `ANTHROPIC_API_KEY` | secrets of the `llm-eval` environment; only the provider `MEGANE_LLM_BENCH_PROVIDER` selects is needed |
| `ci.yml` | `CODECOV_TOKEN` | repository Actions secret **and** Dependabot secret (see above) |

Rules the workflows follow, which new workflows should keep:

- **Build where nothing can be published, publish where nothing is built.** `npm ci` runs every dependency's install scripts, so a job that runs it never has `id-token: write` or a deploy secret. The package, VSIX or site is built in one job and handed to a separate publish job as an artifact.
- **Least privilege per job.** Workflows default to `permissions: contents: read`; `id-token: write` and other grants are given only to the job that needs them.
- **No persisted checkout credentials** (`persist-credentials: false`) unless the job pushes, and **no dependency cache** in publish and deploy workflows.

Environment settings (Settings → Environments):

- `npm`, `pypi`, `vscode`: deployment tags `v*` only. Release tags should also be protected by a tag ruleset so only maintainers can create `v*` tags.
- `demo`, `cloudflare`: deployment branch `main` only.
- `llm-eval`: no branch restriction, because PR runs deploy from the PR ref. Use a provider key that is separate from the proxy's and has a spending limit.

The AWS role for `deploy.yml` needs an IAM OIDC identity provider for `token.actions.githubusercontent.com` (audience `sts.amazonaws.com`) and this trust policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:megane-labs@320438156/megane@1168431595:environment:demo"
        }
      }
    }
  ]
}
```

The subject is in GitHub's immutable format, `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>`, which GitHub applies to repositories created, renamed or transferred since July 2026; this repository was transferred to `megane-labs`, so the name-only form (`repo:megane-labs/megane:…`) is rejected with `Not authorized to perform sts:AssumeRoleWithWebIdentity`. The IDs come from `gh api repos/megane-labs/megane --jq '{owner_id: .owner.id, repo_id: .id}'`, and a rejected attempt's actual subject is the `userIdentity.userName` of the `AssumeRoleWithWebIdentity` event in CloudTrail (ap-northeast-1).

Its permissions are those `deploy/terraform` needs: the Terraform state bucket, the site bucket and its policy, CloudFront, ACM and the Route 53 records.

## Reporting Issues

Use the GitHub issue templates for bug reports and feature requests. Include as much detail as possible, especially the file format you were viewing and steps to reproduce the problem.

## License

By contributing, you agree that your contributions will be licensed under the same license as the project.
