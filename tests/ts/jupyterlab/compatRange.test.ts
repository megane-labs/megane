// @vitest-environment node
/**
 * The `@jupyterlab/*` and `@lumino/*` ranges in `jupyterlab-megane/package.json`
 * are not only build inputs: the labextension ships them, and JupyterLab
 * compares them with its own packages. A range that starts above a JupyterLab
 * release makes that release list Megane as "not compatible".
 *
 * Dependency updates raise these ranges along with the lockfile. Only the
 * lockfile may move; the ranges have to start at the packages of JupyterLab
 * 4.0, which are the first release of their major version.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const LABEXTENSION = path.resolve(__dirname, "..", "..", "..", "jupyterlab-megane");
const { dependencies } = JSON.parse(
  fs.readFileSync(path.join(LABEXTENSION, "package.json"), "utf8"),
) as { dependencies: Record<string, string> };

const hostPackages = Object.entries(dependencies).filter(([name]) =>
  /^@(jupyterlab|lumino)\//.test(name),
);

describe("JupyterLab compatibility range", () => {
  it("covers the packages JupyterLab provides", () => {
    expect(hostPackages.map(([name]) => name)).toContain("@jupyterlab/application");
  });

  it.each(hostPackages)("%s (%s) starts at JupyterLab 4.0", (_name, range) => {
    expect(range).toMatch(/^\^\d+\.0\.0$/);
  });
});
