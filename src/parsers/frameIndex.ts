/**
 * Finding the frames of a trajectory or a multi-frame structure file.
 *
 * An XTC, a LAMMPS dump, a multi-frame XYZ and a multi-model PDB do not say
 * where their frames start: the file has to be read through once. The result
 * is plain data, so that pass can run where the file is while the frames are
 * decoded somewhere else: the parse worker scans a File the browser holds, and
 * the VS Code extension host scans the file on its own disk and sends the
 * index to the webview, which then fetches only the frames it shows.
 * `parseCore.ts` has the decoding half.
 *
 * The WASM module is a parameter and no parser is imported, so the extension
 * host bundles this module without the rest of them.
 */

import { withBytes } from "../utils/buffers";

/** Reads the bytes `[start, end)` of a file into a buffer the caller owns. */
export type RangeReader = (start: number, end: number) => Promise<ArrayBuffer>;

/** Multi-frame text formats indexed line by line. */
export type TextFrameKind = "xyz" | "pdb" | "lammpstrj";

/** Formats whose frames are found by reading through the file. */
export type ScannedKind = "xtc" | TextFrameKind;

/** Where a file's frames are and what they share. */
export interface FrameIndex {
  nAtoms: number;
  /**
   * Byte offset of each frame: every frame of a trajectory, the frames after
   * frame 0 of a structure file (XYZ / PDB), whose frame 0 is the structure.
   */
  offsets: Float64Array;
  /** Where the last frame's bytes end. */
  framesEnd: number;
  /**
   * True when frames vary in atom count (or, for XYZ, in elements, cell or
   * per-frame properties): they cannot be decoded one by one into the first
   * frame's shape.
   */
  heterogeneous: boolean;
  /**
   * LAMMPS dumps only: true when an atom changes its type between frames, so
   * that frame 0's do not do for a dump that is opened on its own.
   */
  typesVary: boolean;
  timestepPs: number;
  /** Time of each frame (ps); empty unless the format stores it (XTC). */
  times: Float32Array;
  /** Frame 0's box (row-major 3×3, Å); null without one. */
  box: Float32Array | null;
  /** Box origin (length 3); null ⇒ (0,0,0). LAMMPS dumps only. */
  boxOrigin: Float32Array | null;
  /**
   * Each frame's own box, nine numbers per frame, when the box changes between
   * frames (an NPT run); NaN for a frame without one. Null when it is constant.
   */
  cells: Float32Array | null;
  /** Per-atom vector channels every frame carries (LAMMPS velocity / force). */
  vectorChannelNames: string[];
  /** Structure files: `file[0, frame0End)` holds frame 0, … */
  frame0End: number;
  /** …a PDB's together with `file[tailStart, size)`, the records after its last model, … */
  tailStart: number;
  /** …unless model 0 needs records from between the later models. */
  frame0NeedsWholeFile: boolean;
  /** What was left out of a damaged file, newline-delimited (empty when clean). */
  warnings: string;
}

/** Windowed XTC frame indexer (see `XtcIndexer` in megane-wasm). */
interface WasmXtcIndexer {
  /** File offset the next window must start at. */
  readonly next_offset: number;
  /** How many bytes to read for the next window. */
  readonly window_len: number;
  scan(window: Uint8Array, atEof: boolean): number;
  finish(fileLen: number): void;
  readonly n_atoms: number;
  readonly timestep_ps: number;
  readonly has_box: boolean;
  /** Frame 0's box. */
  box_matrix(): Float32Array;
  /** True when the box changes between frames (an NPT run). */
  readonly varying_cells: boolean;
  /** Frame `frame`'s box; empty unless the box changes between frames. */
  frame_cell(frame: number): Float32Array;
  offsets(): Float64Array;
  times(): Float32Array;
  free(): void;
}

/** Windowed text frame indexer (see `TextFrameIndexer` in megane-wasm). */
interface WasmTextFrameIndexer {
  readonly next_offset: number;
  scan(window: Uint8Array, atEof: boolean): number;
  finish(fileLen: number): void;
  readonly n_atoms: number;
  readonly heterogeneous: boolean;
  offsets(): Float64Array;
  frames_end(fileLen: number): number;
  readonly frame0_end: number;
  readonly tail_start: number;
  readonly frame0_needs_whole_file: boolean;
  readonly timestep_ps: number;
  readonly has_box: boolean;
  box_matrix(): Float32Array;
  box_origin(): Float32Array;
  /** Dump only: true when the box changes between frames (an NPT run). */
  readonly varying_cells: boolean;
  /** Dump only: frame `frame`'s box; empty unless the box changes between frames. */
  frame_cell(frame: number): Float32Array;
  readonly vector_channel_names: string;
  /** Dump only: true when an atom changes its type between frames. */
  readonly varying_types: boolean;
  /** Newline-joined warnings. */
  readonly warnings: string;
  free(): void;
}

/** The part of the megane-wasm module the scans use. */
export interface WasmFrameIndexers {
  XtcIndexer: new () => WasmXtcIndexer;
  TextFrameIndexer: new (kind: TextFrameKind) => WasmTextFrameIndexer;
}

/**
 * Window the text frame index scan reads at a time. Every line is looked at,
 * so the window only bounds the memory the scan takes (each one is copied into
 * WASM memory, which never shrinks) and the number of reads; a line longer
 * than it doubles it for that read.
 */
export const TEXT_INDEX_WINDOW = 4 * 1024 * 1024;
const TEXT_INDEX_WINDOW_MAX = 256 * 1024 * 1024;

/**
 * Index the frames of a file of `size` bytes from windows of it, never holding
 * it whole: `wasm` is the initialised megane-wasm module. Each window is
 * awaited, so whatever else runs on the thread gets its turn between them.
 * Rejects a file the format's reader cannot index.
 */
export function scanFrames(
  wasm: WasmFrameIndexers,
  kind: ScannedKind,
  size: number,
  read: RangeReader,
  textWindow = TEXT_INDEX_WINDOW,
): Promise<FrameIndex> {
  return kind === "xtc"
    ? scanXtcFrames(wasm, size, read)
    : scanTextFrames(wasm, kind, size, read, textWindow);
}

async function scanXtcFrames(
  wasm: WasmFrameIndexers,
  size: number,
  read: RangeReader,
): Promise<FrameIndex> {
  const indexer = new wasm.XtcIndexer();
  try {
    while (indexer.next_offset < size) {
      const start = indexer.next_offset;
      const end = Math.min(start + indexer.window_len, size);
      const atEof = end === size;
      withBytes(await read(start, end), (window) => indexer.scan(window, atEof));
      if (atEof) break;
      // A window holds at least one frame's header, so the scan always moves on.
      if (indexer.next_offset <= start) throw new Error("XTC index scan made no progress");
    }
    indexer.finish(size);
    const offsets = indexer.offsets();
    return {
      nAtoms: indexer.n_atoms,
      offsets,
      framesEnd: size,
      heterogeneous: false,
      typesVary: false,
      timestepPs: indexer.timestep_ps,
      times: indexer.times(),
      box: indexer.has_box ? indexer.box_matrix() : null,
      boxOrigin: null,
      cells: frameCells(indexer, offsets.length),
      vectorChannelNames: [],
      frame0End: 0,
      tailStart: 0,
      frame0NeedsWholeFile: false,
      warnings: "",
    };
  } finally {
    indexer.free();
  }
}

async function scanTextFrames(
  wasm: WasmFrameIndexers,
  kind: TextFrameKind,
  size: number,
  read: RangeReader,
  firstWindow: number,
): Promise<FrameIndex> {
  const indexer = new wasm.TextFrameIndexer(kind);
  try {
    let window = firstWindow;
    while (indexer.next_offset < size) {
      const start = indexer.next_offset;
      const end = Math.min(start + window, size);
      const used = withBytes(await read(start, end), (bytes) => indexer.scan(bytes, end === size));
      if (used > 0) {
        window = firstWindow;
        continue;
      }
      // Not one whole line in the window: read a larger one.
      if (window >= TEXT_INDEX_WINDOW_MAX) throw new Error("line too long to index");
      window *= 2;
    }
    indexer.finish(size);
    const offsets = indexer.offsets();
    const hasBox = indexer.has_box;
    const origin = indexer.box_origin();
    return {
      nAtoms: indexer.n_atoms,
      offsets,
      framesEnd: indexer.frames_end(size),
      heterogeneous: indexer.heterogeneous,
      typesVary: indexer.varying_types,
      timestepPs: indexer.timestep_ps,
      times: new Float32Array(0),
      box: hasBox ? indexer.box_matrix() : null,
      boxOrigin: hasBox && origin.length === 3 ? origin : null,
      cells: frameCells(indexer, offsets.length),
      vectorChannelNames: indexer.vector_channel_names.split("\n").filter((n) => n.length > 0),
      frame0End: indexer.frame0_end,
      tailStart: indexer.tail_start,
      frame0NeedsWholeFile: indexer.frame0_needs_whole_file,
      warnings: indexer.warnings,
    };
  } finally {
    indexer.free();
  }
}

/** The boxes of a file whose box changes between frames (see {@link FrameIndex.cells}). */
function frameCells(
  indexer: Pick<WasmXtcIndexer, "varying_cells" | "frame_cell">,
  nFrames: number,
): Float32Array | null {
  if (!indexer.varying_cells) return null;
  const cells = new Float32Array(nFrames * 9).fill(NaN);
  for (let frame = 0; frame < nFrames; frame++) {
    const cell = indexer.frame_cell(frame);
    if (cell.length === 9) cells.set(cell, frame * 9);
  }
  return cells;
}
