/**
 * Reading a structure or trajectory file without holding all of its frames,
 * for every host.
 *
 * A large file loads in two phases. Its first frame is read from the file's
 * first bytes and shown, so the wait does not grow with the file. Then the
 * parse worker indexes the file, and a {@link LazyFrameProvider} decodes each
 * other frame when it is needed. A file these readers do not take is parsed
 * whole: a small one, another format, one with a single frame or whose frames
 * differ in their atoms, and any file on a page without a parse worker
 * (`parseClientSync`).
 *
 * What the frames are written to is up to the caller, who passes a target;
 * `openFile.ts` has the targets that fill the pipeline store.
 */

import {
  indexStructureLazy,
  parseStructureFile,
  parseStructureHead,
  parseStructurePrefix,
  shouldUseLazyStructure,
} from "../parsers/structure";
import type {
  FileStructureKind,
  StructureLazyResult,
  StructureParseResult,
} from "../parsers/structure";
import {
  decodeTrajectoryFrame,
  decodeTrajectoryFrame0,
  disposeTrajectoryLazy,
  indexTrajectoryLazy,
  shouldUseLazyTrajectory,
} from "../parsers/xtc";
import { parseTrajectoryByName } from "../parsers/trajectoryDispatch";
import { mayHaveMoreFrames } from "../parsers/frameSniff";
import { structureExtFromFileName, trajectoryKindFromFileName } from "../parsers/fileNames";
import type { ProgressiveFile } from "../hosts/progressiveFile";
import { beginBackgroundLoad } from "../renderer/backgroundLoad";
import { LazyFrameProvider } from "../stream/LazyFrameProvider";
import { streamedVectorChannels } from "../stream/vectorChannelStream";
import { bondSearch, type DistanceBondParams } from "./distanceBonds";
import { perfMark } from "../perf";
import type { Frame, Snapshot, TrajectoryMeta, VectorChannel } from "../types";

/** Structure file extensions whose frames can be decoded one by one. */
const LAZY_STRUCTURE_KIND: Record<string, FileStructureKind> = {
  ".xyz": "xyz",
  ".extxyz": "xyz",
  ".pdb": "pdb",
  ".traj": "traj",
  ".lammpstrj": "lammpstrj",
  ".dump": "lammpstrj",
  ".trj": "lammpstrj",
};

function structureKind(name: string): FileStructureKind | undefined {
  return LAZY_STRUCTURE_KIND[structureExtFromFileName(name)];
}

/**
 * Which lazy reader takes a structure file, or null when it is parsed whole.
 * One that turns out to hold a single frame (`mayHaveMoreFrames`) is, too.
 */
export function lazyStructureKind(name: string, size: number): FileStructureKind | null {
  const kind = structureKind(name);
  return kind && shouldUseLazyStructure(kind, size) ? kind : null;
}

/** Where {@link loadStructureFile} puts what it reads. */
export interface StructureTarget {
  /**
   * False once the load is pointless: a newer one started, or what this one
   * showed is gone. Nothing is read or written for it from then on.
   */
  isCurrent: () => boolean;
  /**
   * Show a structure: frame 0 on its own, or the whole file with its frames.
   * Comes a second time when a file whose frame 0 is up turns out to need the
   * whole parse.
   */
  show: (result: StructureParseResult) => void | Promise<void>;
  /**
   * Add the frames after the one shown, and the vector channels the file
   * carries. A target without it gets every file parsed whole.
   */
  stream?: (provider: LazyFrameProvider, channels: VectorChannel[]) => void;
  /**
   * The pipeline's `distanceBondParams`: a frame that is decoded on demand then
   * comes with the bonds it is drawn with.
   */
  bondParams?: DistanceBondParams;
}

/** Load a structure file, or one that a host delivers in pieces, into `target`. */
export async function loadStructureFile(
  source: File | ProgressiveFile,
  target: StructureTarget,
): Promise<void> {
  if ("head" in source) return loadPieces(source, target);
  const kind = await streamedKind(source, target);
  const frame0 = kind && (await parseStructurePrefix(source, kind));
  if (!target.isCurrent()) return;
  if (!frame0) return loadRest(source, kind, null, target);
  await showThenLoad(frame0, target, () => loadRest(source, kind, frame0, target));
}

async function loadPieces(source: ProgressiveFile, target: StructureTarget): Promise<void> {
  const { name, size, head, tail } = source;
  // The first bytes of a .traj hold its frame 0 whatever the file's size, so
  // they are worth reading even when the file is too small to stream.
  const kind = lazyStructureKind(name, size) ?? (structureKind(name) === "traj" ? "traj" : null);
  const frame0 = kind && (await parseStructureHead(head, tail, size, kind));
  if (!target.isCurrent()) return;
  if (!frame0) {
    const file = await source.file;
    if (target.isCurrent()) await loadStructureFile(file, target);
    return;
  }
  await showThenLoad(frame0, target, async () => {
    const file = await source.file;
    if (!target.isCurrent()) return;
    await loadRest(file, await streamedKind(file, target), frame0, target);
  });
}

/** Which lazy reader takes `file` into `target`, or null when it is parsed whole. */
async function streamedKind(
  file: File,
  target: StructureTarget,
): Promise<FileStructureKind | null> {
  const kind = target.stream ? lazyStructureKind(file.name, file.size) : null;
  // A file that cannot be read here is left to the readers, which report it.
  return kind && (await mayHaveMoreFrames(file, kind).catch(() => true)) ? kind : null;
}

/** Show frame 0, then load what follows it as background work. */
async function showThenLoad(
  frame0: StructureParseResult,
  target: StructureTarget,
  loadOthers: () => Promise<void>,
): Promise<void> {
  perfMark("megane:lazy:prefix");
  await target.show(frame0);
  const endLoad = beginBackgroundLoad();
  try {
    if (target.isCurrent()) await loadOthers();
  } finally {
    endLoad();
  }
}

/**
 * Load what is not on screen yet: the frames after `shown`, the file's frame 0,
 * or all of the file when nothing of it has been shown.
 */
async function loadRest(
  file: File,
  kind: FileStructureKind | null,
  shown: StructureParseResult | null,
  target: StructureTarget,
): Promise<void> {
  const indexed = kind && (await indexStructure(file, kind));
  if (!indexed) {
    if (target.isCurrent()) await loadWhole(file, shown, target);
    return;
  }
  perfMark("megane:lazy:indexed");
  const { handle, frame0 } = indexed;
  const { heterogeneous, nFrames, vectorChannelNames } = handle.index;
  if (!shown && !heterogeneous && target.isCurrent()) await target.show(frame0);

  if (target.isCurrent() && target.stream && !heterogeneous && nFrames > 0) {
    const { snapshot } = shown ?? frame0;
    const provider = new LazyFrameProvider(
      handle,
      { nFrames: nFrames + 1, timestepPs: 1.0, nAtoms: snapshot.nAtoms },
      {
        decode: decodeTrajectoryFrame,
        dispose: disposeTrajectoryLazy,
        basePositions: snapshot.positions,
        bondSearch: target.bondParams && bondSearch(snapshot, target.bondParams),
      },
    );
    target.stream(
      provider,
      streamedVectorChannels(provider, vectorChannelNames ?? [], frame0.vectorChannels),
    );
    return;
  }

  disposeTrajectoryLazy(handle.trajectoryId);
  if (heterogeneous && target.isCurrent()) await loadWhole(file, shown, target);
}

/**
 * Index the frames of a file, or give null when it has to be parsed whole. That
 * includes an ASE .traj the index cannot read frame by frame. For any other
 * file the index refuses, the whole parse would fail the same way.
 */
async function indexStructure(
  file: File,
  kind: FileStructureKind,
): Promise<StructureLazyResult | null> {
  try {
    return await indexStructureLazy(file, kind);
  } catch (err) {
    if (kind !== "traj") throw err;
    return null;
  }
}

async function loadWhole(
  file: File,
  shown: StructureParseResult | null,
  target: StructureTarget,
): Promise<void> {
  const result = await parseStructureFile(file);
  if (!target.isCurrent()) return;
  // The frame 0 on screen stays, so the camera is not fitted again under the
  // user. Only a PDB's can lack something: bonds from records far from it.
  const keep = shown && structureKind(file.name) !== "pdb";
  await target.show(keep ? { ...result, snapshot: shown.snapshot } : result);
}

/** Where {@link loadTrajectoryFile} puts what it reads. */
export interface TrajectoryTarget {
  /** As in {@link StructureTarget}. */
  isCurrent: () => boolean;
  /**
   * Show frames that are all in memory: the whole file with its vector
   * `channels`, or, without `channels`, frame 0 while the file is indexed.
   */
  show: (frames: Frame[], meta: TrajectoryMeta | null, channels?: VectorChannel[]) => void;
  /** Show the frames `provider` decodes, frame 0 included. */
  stream: (provider: LazyFrameProvider, channels: VectorChannel[]) => void;
  /** As in {@link StructureTarget}. */
  bondParams?: DistanceBondParams;
}

/** Load a trajectory file of the atoms of `structure` into `target`. */
export async function loadTrajectoryFile(
  file: File,
  structure: Pick<Snapshot, "nAtoms" | "elements" | "box">,
  target: TrajectoryTarget,
): Promise<void> {
  const { nAtoms, elements } = structure;
  const kind = trajectoryKindFromFileName(file.name);
  if (kind && shouldUseLazyTrajectory(kind, file.size)) {
    // The index of a DCD or NetCDF file is read from its header alone, so
    // there is no wait to bridge with frame 0.
    const fixedLayout = kind === "dcd" || kind === "netcdf";
    const search = target.bondParams && bondSearch(structure, target.bondParams);
    const frame0 = fixedLayout ? null : await decodeTrajectoryFrame0(file, kind, nAtoms, search);
    if (!target.isCurrent()) return;
    if (frame0) {
      target.show([{ frameId: 0, nAtoms, positions: frame0 }], {
        nFrames: 1,
        timestepPs: 1.0,
        nAtoms,
      });
    }
    const handle = await indexTrajectoryLazy(file, kind, nAtoms);
    if (handle && target.isCurrent() && !handle.index.heterogeneous) {
      const { nFrames, timestepPs, vectorChannelNames, frameCells, box } = handle.index;
      const provider = new LazyFrameProvider(
        handle,
        { nFrames, timestepPs, nAtoms: handle.index.nAtoms },
        {
          decode: decodeTrajectoryFrame,
          dispose: disposeTrajectoryLazy,
          // Frame 0 is on screen, so the swap to the provider shows no gap. Of
          // a file with vectors it is decoded again, to get them.
          seedFrame0: vectorChannelNames.length > 0 ? null : frame0,
          // Frames that each carry a cell: the seeded frame 0 carries its own too.
          seedBox0: frameCells ? box : null,
          bondSearch: search,
        },
      );
      target.stream(provider, streamedVectorChannels(provider, vectorChannelNames));
      return;
    }
    if (handle) disposeTrajectoryLazy(handle.trajectoryId);
    if (!target.isCurrent()) return;
  }
  const { frames, meta, vectorChannels } = await parseTrajectoryByName(file, nAtoms, elements);
  if (target.isCurrent()) target.show(frames, meta, vectorChannels);
}
