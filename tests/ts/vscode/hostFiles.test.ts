// @vitest-environment node
/**
 * The files the VS Code extension host keeps for a tab, read from the disk
 * through both halves of the channel: what the webview's `File`s give must be
 * what the files hold, or an error.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, promises as fsp, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as wasm from "../../../crates/megane-wasm/pkg";
import { createHostFiles, MAX_RANGE_BYTES, type HostFilePayload } from "@/hosts/hostFiles";
import { isResident, rangedSource, readBlobBuffer, readBlobText } from "@/parsers/fileBytes";
import { scanFrames, type ScannedKind } from "@/parsers/frameIndex";

const { readFile, showWarningMessage } = vi.hoisted(() => ({
  readFile: vi.fn(),
  showWarningMessage: vi.fn(),
}));
vi.mock("vscode", () => ({ workspace: { fs: { readFile } }, window: { showWarningMessage } }));

const { HostFiles, INLINE_BYTES, toArrayBuffer } =
  await import("../../../vscode-megane/src/hostFiles");

const ROOT = process.cwd();
const FIXTURES = join(ROOT, "tests/fixtures");
const WASM_FILE = join(ROOT, "crates/megane-wasm/pkg/megane_wasm_bg.wasm");

type FileUri = Parameters<InstanceType<typeof HostFiles>["open"]>[0];
const uriOf = (fsPath: string, scheme = "file") => ({ scheme, fsPath }) as FileUri;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "megane-host-files-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  readFile.mockImplementation(async ({ fsPath }: FileUri) => new Uint8Array(readFileSync(fsPath)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** Write `content` to a file of the test's own; the path. */
function onDisk(name: string, content: string | Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** A tab: the extension host's half and its webview's, their messages cloned on the way. */
function openTab(wasmFile = WASM_FILE) {
  const page = createHostFiles((request) => {
    expect(host.handle(structuredClone(request))).toBe(true);
  });
  const webview = {
    postMessage: vi.fn(async (message: unknown) =>
      page.receive(structuredClone(message as { type: string })),
    ),
  };
  const host = new HostFiles(webview, wasmFile);
  /** Open a file as the extension does and hand it to the webview. */
  const open = async (path: string, inlineBelow?: number): Promise<File> =>
    page.open(structuredClone(await host.open(uriOf(path), inlineBelow)));
  return { host, webview, open };
}

const text = "HEADER    WATER\nATOM      1  O   HOH\nEND\n";

describe("opening a file", () => {
  it("sends a small one with its bytes", async () => {
    const { open } = openTab();
    const file = await open(onDisk("small.pdb", text));
    expect(file.name).toBe("small.pdb");
    expect(isResident(file)).toBe(true);
    expect(await readBlobText(file)).toBe(text);
  });

  it("sends only the name and size of a large one", async () => {
    const { host } = openTab();
    const path = onDisk("large.xyz", new Uint8Array(INLINE_BYTES));
    expect(await host.open(uriOf(path))).toEqual({
      filename: "large.xyz",
      fileId: expect.any(Number),
      size: INLINE_BYTES,
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("sends a file of a virtual workspace with its bytes, whatever its size", async () => {
    const { host } = openTab();
    const open = vi.spyOn(fsp, "open");
    const bytes = new Uint8Array(INLINE_BYTES);
    readFile.mockResolvedValue(bytes);
    const uri = uriOf("/repo/large.xyz", "vscode-vfs");
    const payload = (await host.open(uri, 0)) as { filename: string; contentBytes: ArrayBuffer };
    expect(payload.filename).toBe("large.xyz");
    expect(payload.contentBytes).toBe(bytes.buffer);
    expect(readFile).toHaveBeenCalledWith(uri);
    expect(open).not.toHaveBeenCalled();
  });

  it("fails with the workspace's reason when there is no such file", async () => {
    const { host } = openTab();
    readFile.mockRejectedValue(new Error("Unable to resolve nonexistent file"));
    await expect(host.open(uriOf(join(dir, "none.xtc")), 0)).rejects.toThrow("nonexistent file");
    await expect(host.open(uriOf(dir), 0)).rejects.toThrow("nonexistent file");
  });

  it("does not keep a file open that it cannot read", async () => {
    const { host } = openTab();
    const path = onDisk("broken.xtc", text);
    const opened = vi.spyOn(fsp, "open").mockImplementationOnce(async (...args) => {
      const handle = await fsp.open(...args);
      vi.spyOn(handle, "stat").mockRejectedValue(new Error("I/O error"));
      return handle;
    });
    expect(await host.open(uriOf(path), 0)).toHaveProperty("contentBytes");
    expect((await opened.mock.results[0].value).fd).toBe(-1);
  });
});

describe("reading an announced file", () => {
  it("gives the bytes of each range", async () => {
    const { open } = openTab();
    const file = await open(onDisk("a.pdb", text), 0);
    expect(isResident(file)).toBe(false);
    expect(file.size).toBe(text.length);
    expect(await readBlobText(file, 10, 15)).toBe("WATER");
    expect(await readBlobText(file, 5, 5)).toBe("");
    expect(await readBlobText(file)).toBe(text);
  });

  it("gives a file longer than one request may be", async () => {
    const { open } = openTab();
    const bytes = Uint8Array.from({ length: MAX_RANGE_BYTES + 1000 }, (_, i) => (i * 7) % 251);
    const file = await open(onDisk("b.traj", bytes));
    expect(Buffer.compare(new Uint8Array(await readBlobBuffer(file)), bytes)).toBe(0);
  });

  it("is refused for files the tab has not opened and for ranges outside them", async () => {
    const [tab, other] = [openTab(), openTab()];
    const announce = async (path: string) =>
      ((await tab.host.open(uriOf(path), 0)) as Extract<HostFilePayload, { fileId: number }>)
        .fileId;
    const fileId = await announce(onDisk("a.pdb", text));
    const ask = async ({ host, webview }: typeof tab, question: object) => {
      webview.postMessage.mockClear();
      expect(host.handle({ type: "readFileRange", requestId: 5, ...question })).toBe(true);
      await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledOnce());
      return webview.postMessage.mock.calls[0][0] as { error?: string; bytes?: ArrayBuffer };
    };
    const range = { start: 0, end: 4 };
    expect(await ask(tab, { fileId, ...range })).toMatchObject({ requestId: 5 });
    for (const [from, id] of [
      [other, fileId],
      [tab, fileId + 1],
      [tab, "/etc/passwd"],
      [tab, undefined],
    ] as const) {
      const { error, bytes } = await ask(from, { fileId: id, ...range });
      expect(error).toBe("this file is not open in this tab");
      expect(bytes).toBeUndefined();
    }
    for (const [start, end] of [
      [-1, 4],
      [4, 2],
      [0, 1.5],
      [NaN, 4],
      ["0", "4"],
      [undefined, undefined],
      [0, text.length + 1],
    ]) {
      const { error } = await ask(tab, { fileId, start, end });
      expect(error).toBe(`invalid range ${start}-${end} of a.pdb`);
    }
    const large = await announce(onDisk("b.pdb", new Uint8Array(2 * MAX_RANGE_BYTES)));
    const longest = await ask(tab, { fileId: large, start: 1, end: MAX_RANGE_BYTES + 1 });
    expect(longest.bytes?.byteLength).toBe(MAX_RANGE_BYTES);
    const tooLong = await ask(tab, { fileId: large, start: 0, end: MAX_RANGE_BYTES + 1 });
    expect(tooLong.error).toBe(`invalid range 0-${MAX_RANGE_BYTES + 1} of b.pdb`);
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it("leaves the webview's other messages alone", () => {
    const { host } = openTab();
    expect(host.handle({ type: "ready" })).toBe(false);
    expect(host.handle({})).toBe(false);
  });
});

describe("indexing an announced file", () => {
  const cases: [string, ScannedKind][] = [
    ["1crn_vibration.xtc", "xtc"],
    ["water.lammpstrj", "lammpstrj"],
    ["water_multiframe.xyz", "xyz"],
  ];

  it.each(cases)("gives what a scan of the bytes gives (%s)", async (name, kind) => {
    const { open } = openTab();
    const bytes = new Uint8Array(readFileSync(join(FIXTURES, name)));
    const file = await open(join(FIXTURES, name), 0);
    const index = await rangedSource(file)!.frames!(kind);
    const scanned = await scanFrames(
      wasm,
      kind,
      bytes.length,
      async (start, end) => bytes.slice(start, end).buffer,
    );
    expect(index).toEqual(scanned);
    expect(index!.offsets.length).toBeGreaterThan(0);
  });

  it("is left to the webview when the file cannot be indexed", async () => {
    const { open } = openTab();
    const file = await open(onDisk("broken.xtc", text), 0);
    expect(await rangedSource(file)!.frames!("xtc")).toBeNull();
    expect(await readBlobText(file, 0, 6)).toBe("HEADER");
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it("is left to the webview when the parser module does not start", async () => {
    vi.resetModules();
    const fresh = await import("../../../vscode-megane/src/hostFiles");
    const webview = { postMessage: vi.fn(async () => true) };
    const host = new fresh.HostFiles(webview, join(dir, "missing.wasm"));
    const path = join(FIXTURES, "1crn_vibration.xtc");
    const { fileId } = (await host.open(uriOf(path), 0)) as { fileId: number };
    host.handle({ type: "indexFileFrames", requestId: 1, fileId, kind: "xtc" } as { type: string });
    await vi.waitFor(() =>
      expect(webview.postMessage).toHaveBeenCalledWith({
        type: "hostFileReply",
        requestId: 1,
        frames: null,
      }),
    );
    host.dispose();
  });
});

describe("a file that changes while it is open", () => {
  /** Set the modification time apart, which may otherwise be the same tick. */
  const touch = (path: string, seconds: number) => fsp.utimes(path, seconds, seconds);

  it("fails to read once it is rewritten, and says so once", async () => {
    const { open } = openTab();
    const path = onDisk("md.xtc", text);
    const file = await open(path, 0);
    expect(await readBlobText(file, 0, 6)).toBe("HEADER");
    writeFileSync(path, text.toLowerCase());
    await touch(path, 1000);
    const reason =
      "Cannot read more of md.xtc: it has changed on disk. Close its tab and open it again";
    await expect(readBlobText(file, 0, 6)).rejects.toThrow(reason);
    await expect(readBlobText(file, 6, 9)).rejects.toThrow(reason);
    expect(showWarningMessage.mock.calls).toEqual([[reason]]);
  });

  it("fails to read once its beginning alone is rewritten", async () => {
    const { open } = openTab();
    const long = text + "REMARK\n".repeat(2000);
    const path = onDisk("head.xtc", long);
    const file = await open(path, 0);
    writeFileSync(path, "header" + long.slice(6));
    await touch(path, 1000);
    await expect(readBlobText(file, 0, 6)).rejects.toThrow("it has changed on disk");
  });

  it("fails to read once it is cut short", async () => {
    const { open } = openTab();
    const path = onDisk("cut.xtc", text);
    const file = await open(path, 0);
    writeFileSync(path, text.slice(0, 8));
    await expect(readBlobText(file, 0, 6)).rejects.toThrow("it has changed on disk");
    await expect(readBlobText(file, 5, 20)).rejects.toThrow("it has changed on disk");
  });

  it("is read on, as it was, while something is appended to it", async () => {
    const { open } = openTab();
    const path = onDisk("running.xtc", text);
    const file = await open(path, 0);
    for (const seconds of [1000, 2000]) {
      await fsp.appendFile(path, "ATOM      2  H   HOH\n");
      await touch(path, seconds);
      expect(await readBlobText(file)).toBe(text);
      expect(await readBlobText(file, 0, 6)).toBe("HEADER");
    }
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it("fails to read once it is replaced by a longer one", async () => {
    const { open } = openTab();
    const path = onDisk("longer.xtc", text);
    const file = await open(path, 0);
    writeFileSync(path, text.toLowerCase() + text);
    await expect(readBlobText(file, 0, 6)).rejects.toThrow("it has changed on disk");
  });
});

describe("closing", () => {
  it("ends the reads of the files that were open, without a warning", async () => {
    const { host, open } = openTab();
    const opened = vi.spyOn(fsp, "open");
    const path = onDisk("a.pdb", text);
    const file = await open(path, 0);
    const inFlight = readBlobText(file, 0, 6).catch((err: Error) => err.message);
    await host.close();
    expect((await opened.mock.results[0].value).fd).toBe(-1);
    await inFlight;
    await expect(readBlobText(file, 0, 6)).rejects.toThrow("this file is not open in this tab");
    expect(showWarningMessage).not.toHaveBeenCalled();
    // A webview that starts over gets its files under new ids.
    const again = await open(path, 0);
    expect(await readBlobText(again, 0, 6)).toBe("HEADER");
    await expect(readBlobText(file, 0, 6)).rejects.toThrow("this file is not open in this tab");
  });

  it("also closes a file that is being opened when the tab goes", async () => {
    const { host } = openTab();
    const opened = vi.spyOn(fsp, "open");
    const opening = host.open(uriOf(onDisk("a.pdb", text)), 0);
    host.dispose();
    await expect(opening).rejects.toThrow("the tab was closed");
    expect((await opened.mock.results[0].value).fd).toBe(-1);
  });
});

describe("toArrayBuffer", () => {
  it("returns the buffer itself when the view covers all of it", () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(toArrayBuffer(data)).toBe(data.buffer);
  });

  it("copies just the viewed bytes out of a pooled buffer", () => {
    const pool = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const buffer = toArrayBuffer(pool.subarray(2, 5));
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([1, 2, 3]));
  });
});
