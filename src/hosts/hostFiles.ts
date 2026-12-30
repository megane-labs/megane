/**
 * Files the VS Code extension host keeps and its webview reads from there.
 *
 * The extension host runs next to the user's files; the webview does not, and
 * what it needs of them crosses a message channel (about 20 MB/s in
 * code-server) into another process. So a large file is only announced, by
 * name, size and id, and the webview asks for the ranges its parsers read and
 * for the file's frame index, which the extension host builds beside the file.
 * A small file comes with its bytes ({@link HostFilePayload}).
 *
 * This module holds the messages and the webview's half; the extension host's
 * half is `vscode-megane/src/hostFiles.ts`.
 */

import { fileFromBytes, rangedFile } from "../parsers/fileBytes";
import type { FrameIndex, ScannedKind } from "../parsers/frameIndex";

/** A file as the extension host posts it. */
export type HostFilePayload = { filename: string } & (
  | { contentBytes: ArrayBuffer }
  | { fileId: number; size: number }
);

/** What the webview asks about an announced file. */
type HostFileQuestion =
  | { type: "readFileRange"; fileId: number; start: number; end: number }
  | { type: "indexFileFrames"; fileId: number; kind: ScannedKind };

export type HostFileRequest = HostFileQuestion & { requestId: number };

/** The answer: the range's bytes, or the index (null: it cannot be built there), or an error. */
export interface HostFileReply {
  type: "hostFileReply";
  requestId: number;
  bytes?: ArrayBuffer;
  frames?: FrameIndex | null;
  error?: string;
}

/** Most bytes one request may ask for; a longer read takes several. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024;

/** Requests a longer read keeps under way, so the channel is not idle between them. */
const PARALLEL_RANGES = 3;

/** The webview's end of the channel: `post` sends a message to the extension host. */
export function createHostFiles(post: (request: HostFileRequest) => void) {
  const waiting = new Map<
    number,
    { resolve: (reply: HostFileReply) => void; reject: (err: Error) => void }
  >();
  let nextRequestId = 0;

  const ask = (question: HostFileQuestion): Promise<HostFileReply> =>
    new Promise((resolve, reject) => {
      const requestId = nextRequestId++;
      waiting.set(requestId, { resolve, reject });
      post({ ...question, requestId });
    });

  const askRange = async (fileId: number, start: number, end: number): Promise<ArrayBuffer> =>
    (await ask({ type: "readFileRange", fileId, start, end })).bytes!;

  const readRange = async (fileId: number, start: number, end: number): Promise<ArrayBuffer> => {
    if (end - start <= MAX_RANGE_BYTES) return askRange(fileId, start, end);
    const out = new Uint8Array(end - start);
    let next = start;
    const readParts = async (): Promise<void> => {
      while (next < end) {
        const from = next;
        next = Math.min(end, from + MAX_RANGE_BYTES);
        try {
          out.set(new Uint8Array(await askRange(fileId, from, next)), from - start);
        } catch (err) {
          next = end; // the read has failed: ask for no more of it
          throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_RANGES }, readParts));
    return out.buffer;
  };

  return {
    /** The File a payload stands for, for the parsers to read. */
    open(payload: HostFilePayload): File {
      if ("contentBytes" in payload) {
        return fileFromBytes(new Uint8Array(payload.contentBytes), payload.filename);
      }
      const { filename, fileId, size } = payload;
      return rangedFile(filename, size, {
        read: (start, end) => readRange(fileId, start, end),
        frames: async (kind) => (await ask({ type: "indexFileFrames", fileId, kind })).frames!,
      });
    },

    /** Take a message from the extension host; `true` when it was an answer. */
    receive(message: { type?: unknown }): boolean {
      if (message.type !== "hostFileReply") return false;
      const reply = message as HostFileReply;
      const asked = waiting.get(reply.requestId);
      waiting.delete(reply.requestId);
      if (reply.error === undefined) asked?.resolve(reply);
      else asked?.reject(new Error(reply.error));
      return true;
    },
  };
}
