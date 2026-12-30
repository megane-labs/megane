/**
 * The extension host's half of `src/hosts/hostFiles.ts`: the files a viewer
 * tab reads, each kept open on disk and read a range at a time as its webview
 * asks, instead of being posted whole.
 */

import * as path from "path";
import { promises as fsp } from "fs";
import * as vscode from "vscode";
import initWasm, { TextFrameIndexer, XtcIndexer } from "../../crates/megane-wasm/pkg";
import {
  MAX_RANGE_BYTES,
  type HostFilePayload,
  type HostFileReply,
  type HostFileRequest,
} from "../../src/hosts/hostFiles";
import { scanFrames, type FrameIndex, type ScannedKind } from "../../src/parsers/frameIndex";

/**
 * A structure file smaller than this is posted with its bytes. The viewer
 * streams files from this size on (`parseClient.ts`) and reads smaller ones
 * whole before it can draw anything, so asking for their bytes would only
 * add a round trip.
 */
export const INLINE_BYTES = 8 * 1024 * 1024;

/** How much of a file's end is remembered, to tell appending to it from rewriting it. */
const TAIL_BYTES = 4096;

/**
 * The exact bytes of `data` as a standalone ArrayBuffer. A Uint8Array handed
 * out by the filesystem may be a view into a larger (pooled) buffer, so
 * posting `data.buffer` as-is could ship unrelated bytes along with the file.
 */
export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
    return data.buffer as ArrayBuffer;
  }
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

interface OpenFile {
  name: string;
  handle: fsp.FileHandle;
  /** Its size when it was announced: what the webview reads, even if it grows. */
  size: number;
  /** The last {@link TAIL_BYTES} of those bytes. */
  tail: Uint8Array;
  /** Size and modification time under which the bytes were last known unchanged. */
  checked: { size: number; mtimeMs: number };
  /** Nothing more to tell the user: a failed read was reported, or the file is closed. */
  quiet: boolean;
}

/** `[start, end)` of an open file; shorter where the file ends before that. */
async function readBytes(
  handle: fsp.FileHandle,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, start + filled);
    if (bytesRead === 0) return bytes.slice(0, filled);
    filled += bytesRead;
  }
  return bytes;
}

/** Open the file at `fsPath` for ranged reads; null when it is smaller than `minBytes`. */
async function openOnDisk(fsPath: string, minBytes: number): Promise<OpenFile | null> {
  const stat = await fsp.stat(fsPath);
  if (!stat.isFile() || stat.size < minBytes) return null;
  const handle = await fsp.open(fsPath, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const tail = await readBytes(handle, Math.max(0, size - TAIL_BYTES), size);
    const name = path.basename(fsPath);
    return { name, handle, size, tail, checked: { size, mtimeMs }, quiet: false };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/**
 * Whether the bytes the webview was told about are still what the file holds.
 * A trajectory a running simulation appends to is: it is longer, with what
 * used to be its end still in place.
 */
async function isIntact(file: OpenFile): Promise<boolean> {
  const { size, mtimeMs } = await file.handle.stat();
  if (size === file.checked.size && mtimeMs === file.checked.mtimeMs) return true;
  if (size <= file.size) return false;
  const tail = await readBytes(file.handle, file.size - file.tail.length, file.size);
  if (Buffer.compare(tail, file.tail) !== 0) return false;
  file.checked = { size, mtimeMs };
  return true;
}

let wasmStarted: Promise<unknown> | null = null;

/** Start the webview's WASM module in this process, when the first file is indexed. */
function startWasm(wasmFile: string): Promise<unknown> {
  wasmStarted ??= fsp.readFile(wasmFile).then((bytes) => initWasm({ module_or_path: bytes }));
  return wasmStarted;
}

/** The files one viewer tab has open. */
export class HostFiles {
  private readonly files = new Map<number, OpenFile>();
  private nextId = 1;
  private disposed = false;

  /** `wasmFile` is the path of the extension's `megane_wasm_bg.wasm`. */
  constructor(
    private readonly webview: Pick<vscode.Webview, "postMessage">,
    private readonly wasmFile: string,
  ) {}

  /**
   * What to post for the file at `uri`: its bytes when it is smaller than
   * `inlineBelow` or not on disk (a virtual workspace has no ranged reads),
   * else its size and the id under which the webview may read it. Rejects when
   * it cannot be read.
   */
  async open(uri: vscode.Uri, inlineBelow = INLINE_BYTES): Promise<HostFilePayload> {
    const filename = path.basename(uri.fsPath);
    if (uri.scheme === "file") {
      // One that Node cannot open is left to the workspace filesystem, whose error says why.
      const file = await openOnDisk(uri.fsPath, inlineBelow).catch(() => null);
      if (file && this.disposed) {
        await file.handle.close();
        throw new Error("the tab was closed");
      }
      if (file) {
        const fileId = this.nextId++;
        this.files.set(fileId, file);
        return { filename, fileId, size: file.size };
      }
    }
    return { filename, contentBytes: toArrayBuffer(await vscode.workspace.fs.readFile(uri)) };
  }

  /** Answer a message of the webview's; `true` when it was a question about a file. */
  handle(message: { type?: unknown }): boolean {
    if (message.type !== "readFileRange" && message.type !== "indexFileFrames") return false;
    const request = message as HostFileRequest;
    void this.answer(request).then((answer) => {
      const { requestId } = request;
      return this.webview.postMessage({ type: "hostFileReply", requestId, ...answer });
    });
    return true;
  }

  private async answer(
    request: HostFileRequest,
  ): Promise<Pick<HostFileReply, "bytes" | "frames" | "error">> {
    try {
      const file = this.files.get(request.fileId);
      if (!file) throw new Error("this file is not open in this tab");
      if (request.type === "indexFileFrames") {
        return { frames: await this.index(file, request.kind) };
      }
      const { start, end } = request;
      const valid = Number.isInteger(start) && Number.isInteger(end) && 0 <= start && start <= end;
      if (!valid || end > file.size || end - start > MAX_RANGE_BYTES) {
        throw new Error(`invalid range ${start}-${end} of ${file.name}`);
      }
      return { bytes: await this.read(file, start, end) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async read(file: OpenFile, start: number, end: number): Promise<ArrayBuffer> {
    try {
      const bytes = await readBytes(file.handle, start, end);
      // Looked at after the read, so a change during it shows too.
      if (bytes.length === end - start && (await isIntact(file))) return bytes.buffer;
      throw new Error("it has changed on disk. Close its tab and open it again");
    } catch (err) {
      const message = `Cannot read more of ${file.name}: ${(err as Error).message}`;
      // The viewer only keeps showing the last frame it could read.
      if (!file.quiet) void vscode.window.showWarningMessage(message);
      file.quiet = true;
      throw new Error(message);
    }
  }

  /**
   * The file's frame index, scanned here instead of in the webview, which
   * would have to be sent the whole file for it. Null when that fails: the
   * webview then scans the file itself and reports what is wrong with it.
   */
  private async index(file: OpenFile, kind: ScannedKind): Promise<FrameIndex | null> {
    const read = (start: number, end: number) => this.read(file, start, end);
    try {
      await startWasm(this.wasmFile);
      return await scanFrames({ TextFrameIndexer, XtcIndexer }, kind, file.size, read);
    } catch {
      return null;
    }
  }

  /** Close every file, for a webview that starts over. */
  async close(): Promise<void> {
    const open = [...this.files.values()];
    this.files.clear();
    for (const file of open) file.quiet = true;
    await Promise.all(open.map((file) => file.handle.close()));
  }

  /** The tab is gone: close its files, also one that is being opened right now. */
  dispose(): void {
    this.disposed = true;
    void this.close();
  }
}
