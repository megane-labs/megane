// @vitest-environment node
import { describe, expect, it } from "vitest";

// scripts/generate-node-reference.mjs writes docs/docs/reference/node-reference.md,
// which Docusaurus compiles as MDX. The docs build only runs for release tags
// and the release dry run, so a catalog string MDX cannot parse goes unnoticed
// until release time: `d <= …` (a JSX tag) and `{"Al": 1.3}` (a JS expression)
// broke it once. These tests keep the generator's escaping honest.
import { cell, mdxProse, renderNode } from "../../scripts/generate-node-reference.mjs";
import { NODE_CATALOG } from "@/pipeline/catalog";
import { NODE_CATEGORY, NODE_PORTS, NODE_TYPE_LABELS } from "@/pipeline/types";

/** Prose MDX would read as JSX or an expression: what is left after removing
 *  code spans, `{#id}` heading anchors, comments and escaped characters. */
function unescapedMdx(markdown: string): string[] {
  return markdown
    .split("\n")
    .map((line) =>
      line
        .replace(/`[^`]*`/g, "")
        .replace(/ \{#[a-z_]+\}$/, "")
        .replace(/<!--.*?-->/g, "")
        .replace(/\\[\\<{}|]/g, ""),
    )
    .filter((line) => /[<{}]/.test(line));
}

describe("mdxProse", () => {
  it("escapes a comparison that MDX would open as a JSX tag", () => {
    expect(mdxProse("bond when d <= r")).toBe("bond when d \\<= r");
  });

  it("escapes braces that MDX would evaluate as an expression", () => {
    expect(mdxProse('e.g. {"Al": 1.3}')).toBe('e.g. \\{"Al": 1.3\\}');
  });

  it("leaves code spans alone, where MDX reads characters literally", () => {
    expect(mdxProse("type `Record<string, number>` or {x}")).toBe(
      "type `Record<string, number>` or \\{x\\}",
    );
  });

  it("returns text without MDX syntax unchanged", () => {
    expect(mdxProse("Higher gives more bonds.")).toBe("Higher gives more bonds.");
  });
});

describe("renderNode", () => {
  const ports = { inputs: [{ name: "in", dataType: "particle" }], outputs: [] };

  it("escapes the description and parameter docs but not the code columns", () => {
    const out = renderNode(
      "demo",
      {
        description: "Bonds atoms when d <= cutoff.",
        params: [
          {
            jsonKey: "radii",
            optional: true,
            tsType: "Record<string, number>",
            default: "{}",
            doc: 'Overrides, e.g. {"Al": 1.3}; a | b',
          },
        ],
        inPrompt: true,
        pythonClass: "Demo",
      },
      ports,
      "Demo",
      "Bonds",
    );
    expect(out).toContain("Bonds atoms when d \\<= cutoff.");
    expect(out).toContain(
      '| `radii?` | `Record<string, number>` | `{}` | Overrides, e.g. \\{"Al": 1.3\\}; a \\| b |',
    );
    expect(unescapedMdx(out)).toEqual([]);
  });

  it("keeps cell() escaping the pipe and the backslash", () => {
    expect(cell("a | b \\ c")).toBe("a \\| b \\\\ c");
  });

  it("renders every catalog node as MDX-safe Markdown", () => {
    for (const type of Object.keys(NODE_CATALOG) as (keyof typeof NODE_CATALOG)[]) {
      const out = renderNode(
        type,
        NODE_CATALOG[type],
        NODE_PORTS[type],
        NODE_TYPE_LABELS[type],
        NODE_CATEGORY[type],
      );
      expect({ type, unescaped: unescapedMdx(out) }).toEqual({ type, unescaped: [] });
    }
  });
});
