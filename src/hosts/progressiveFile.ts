/**
 * A file a host delivers in pieces so the viewer can draw frame 0 before the
 * whole file has arrived.
 *
 * JupyterLab downloads a document from the Jupyter server, which may be far
 * away (`jupyterlab-megane/src/serverFileBytes.ts`). Of a file larger than
 * {@link PROGRESSIVE_HEAD_BYTES} + {@link PROGRESSIVE_TAIL_BYTES} it fetches the
 * head and the tail first and the middle after: frame 0 of a multi-frame XYZ, a
 * multi-MODEL PDB or a LAMMPS dump is in the head (a PDB's CONECT records are in
 * the tail), and an ASE `.traj` keeps frame 0 in the head and the offset table
 * that locates it in the tail (`parseStructureHead`).
 */

/** Bytes of the file's start sent first — the parse client's first prefix read. */
export const PROGRESSIVE_HEAD_BYTES = 8 * 1024 * 1024;
/** Bytes of the file's end sent first — the parse client's PDB tail read. */
export const PROGRESSIVE_TAIL_BYTES = 4 * 1024 * 1024;

/** The pieces of a progressively delivered file, as the viewer receives them. */
export interface ProgressiveFile {
  name: string;
  /** Size of the whole file. */
  size: number;
  /** The first {@link PROGRESSIVE_HEAD_BYTES} bytes. */
  head: Uint8Array;
  /** The last {@link PROGRESSIVE_TAIL_BYTES} bytes. */
  tail: Uint8Array;
  /** The whole file, once the middle has arrived (rejects if it never does). */
  file: Promise<File>;
}
