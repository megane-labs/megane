/**
 * The browser's synchronous bond inference (`src/parsers/inferBondsJS.ts`) is
 * a port of `crates/megane-core/src/bonds.rs`, and the two read their radii,
 * metal set and default scale from separate tables. These tests read the Rust
 * sources and pin them to the TS ones, so a change on one side fails here
 * until the other side follows.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  COVALENT_RADII,
  DEFAULT_COVALENT_RADIUS,
  DEFAULT_RADIUS,
  VDW_RADII,
  isMetal,
} from "@/constants";
import { DEFAULT_BOND_SCALE, DEFAULT_VDW_BOND_SCALE } from "@/parsers/inferBondsJS";

const rust = (file: string): string =>
  readFileSync(resolve(process.cwd(), "crates/megane-core/src", file), "utf8");

describe("covalent radii, metals and scale match the Rust core", () => {
  const atomic = rust("atomic.rs");

  it("has the same covalent radius table", () => {
    const body = atomic.match(/pub const COVALENT_RADII: \[f32; 96\] = \[([\s\S]*?)\];/);
    expect(body, "COVALENT_RADII not found in atomic.rs").not.toBeNull();
    const values = body![1]
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join(" ")
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v !== "")
      .map(Number);
    expect(values).toHaveLength(96);
    const ts = Array.from({ length: 96 }, (_, k) => COVALENT_RADII[k + 1]);
    expect(values).toEqual(ts);
    expect(Object.keys(COVALENT_RADII)).toHaveLength(96);
  });

  it("falls back to the same radius", () => {
    const m = atomic.match(/pub const DEFAULT_COVALENT_RADIUS: f32 = ([\d.]+);/);
    expect(Number(m?.[1])).toBe(DEFAULT_COVALENT_RADIUS);
  });

  it("calls the same elements metals", () => {
    const m = atomic.match(
      /pub fn is_metal\(atomic_num: u8\) -> bool \{\s*matches!\(\s*atomic_num,\s*([^)]*)\)/,
    );
    expect(m, "is_metal not found in atomic.rs").not.toBeNull();
    const ranges = m![1]
      .split("|")
      .map((r) => r.trim().split("..=").map(Number) as [number, number]);
    const rustIsMetal = (z: number) => ranges.some(([lo, hi]) => z >= lo && z <= hi);
    for (let z = 0; z < 256; z++) expect(isMetal(z), `Z ${z}`).toBe(rustIsMetal(z));
  });

  it("uses the same default scale", () => {
    const m = rust("bonds.rs").match(/pub const DEFAULT_BOND_SCALE: f32 = ([\d.]+);/);
    expect(Number(m?.[1])).toBe(DEFAULT_BOND_SCALE);
  });

  it("has the same legacy van der Waals table, fallback and scale", () => {
    const body = atomic.match(/pub const VDW_RADII: \[f32; 118\] = \[([\s\S]*?)\];/);
    expect(body, "VDW_RADII not found in atomic.rs").not.toBeNull();
    const values = body![1]
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, ""))
      .join(" ")
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v !== "")
      .map(Number);
    expect(values).toEqual(Array.from({ length: 118 }, (_, k) => VDW_RADII[k + 1]));
    const fallback = atomic.match(/pub const DEFAULT_VDW_RADIUS: f32 = ([\d.]+);/);
    expect(Number(fallback?.[1])).toBe(DEFAULT_RADIUS);
    const scale = rust("bonds.rs").match(/pub const DEFAULT_VDW_BOND_SCALE: f32 = ([\d.]+);/);
    expect(Number(scale?.[1])).toBe(DEFAULT_VDW_BOND_SCALE);
  });
});
