/** The structure facade remembers the per-atom vectors of the files parsed through it. */
import { describe, expect, it, vi } from "vitest";
import { parseStructureFile, vectorChannelsOf } from "@/parsers/structure";

const velocity = { name: "velocity", frames: [] };
vi.mock("@/parsers/parseClient", () => ({
  parseStructureFile: vi.fn(async (file: File) => {
    if (file.name === "broken.gro") throw new Error("not a GRO file");
    return { vectorChannels: file.name === "npt.gro" ? [velocity] : [] };
  }),
}));

describe("vectorChannelsOf", () => {
  it("gives the vectors a parsed file carries", async () => {
    const file = new File([], "npt.gro");
    expect(vectorChannelsOf(file)).toEqual([]);
    await parseStructureFile(file);
    expect(vectorChannelsOf(file)).toEqual([velocity]);
  });

  it("gives none for a file without vectors, or one that is not readable", async () => {
    const [plain, broken] = [new File([], "a.pdb"), new File([], "broken.gro")];
    await parseStructureFile(plain);
    await expect(parseStructureFile(broken)).rejects.toThrow("not a GRO file");
    expect(vectorChannelsOf(plain)).toEqual([]);
    expect(vectorChannelsOf(broken)).toEqual([]);
  });
});
