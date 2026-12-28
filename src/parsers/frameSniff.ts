/**
 * Does a structure file hold more than one frame?
 *
 * Asked before a large file is opened frame by frame: one frame has nothing to
 * stream, and would be read and parsed twice, to show it and to index the
 * file. The answer comes from the file's first bytes. It can be wrong for an
 * odd file, which then opens just the same, only slower.
 *
 * Keep it dependency-free beyond `fileBytes` — it only reads bytes.
 */

import { readBlobBuffer, readBlobText } from "./fileBytes";
import type { FileStructureKind } from "./parseCore";

/** How much of a text file {@link mayHaveMoreFrames} reads. */
export const SNIFF_BYTES = 1024 * 1024;

// A MODEL record (as the Rust parser reads it: "MODEL" once trailing blanks are
// trimmed from columns 1-6), or the first coordinate record.
const FIRST_MODEL_OR_ATOM = /^(?:(MODEL)(?:\s|$)|ATOM {2}|HETATM)/m;

// The lines before the first frame's atoms, with their number.
const FRAME_HEADER = {
  xyz: /^\s*(\d+)[^\n]*\n[^\n]*\n/,
  lammpstrj: /^ITEM: NUMBER OF ATOMS\s+(\d+)[^]*?^ITEM: ATOMS[^\n]*\n/m,
};

/**
 * True unless `head` proves a PDB file is single-model. The format puts a MODEL
 * record before each model's first ATOM/HETATM, so a first coordinate record
 * with no MODEL record before it does. A head with no coordinate record at all
 * (a very long header) cannot rule models out.
 */
function pdbHeadMayHaveModels(head: string): boolean {
  const first = FIRST_MODEL_OR_ATOM.exec(head);
  return first === null || first[1] === "MODEL";
}

/**
 * True unless the first frame takes up all of a `size`-byte file, going by its
 * number of atoms and the length of the atom lines in `head`. That length
 * varies a little along a file, while a second frame would double its size.
 */
function hasRoomForMoreFrames(head: string, size: number, frameHeader: RegExp): boolean {
  const header = frameHeader.exec(head);
  if (!header) return true;
  const atoms = head.slice(header.index + header[0].length, head.lastIndexOf("\n") + 1);
  const nLines = atoms.split("\n").length - 1;
  if (nLines === 0) return true;
  return size > 1.5 * Number(header[1]) * (atoms.length / nLines);
}

/** False when the first bytes of `file` show that it holds a single frame. */
export async function mayHaveMoreFrames(file: Blob, kind: FileStructureKind): Promise<boolean> {
  if (kind === "traj") {
    // The header's count of frames, in the byte order of the machine that wrote it.
    const count = new DataView(await readBlobBuffer(file, 32, 40));
    return count.getBigInt64(0, true) !== 1n && count.getBigInt64(0, false) !== 1n;
  }
  const head = await readBlobText(file, 0, SNIFF_BYTES);
  return kind === "pdb"
    ? pdbHeadMayHaveModels(head)
    : hasRoomForMoreFrames(head, file.size, FRAME_HEADER[kind]);
}
