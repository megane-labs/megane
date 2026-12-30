/**
 * Bonds of the frames that a kernel sends, found before the player shows them.
 * (The parse worker finds those of the frames it decodes.)
 *
 * They are found in a small worker of their own, built into the bundle: the
 * Jupyter widget is one file, with nothing beside it to start a worker from.
 */

import BondsWorker from "./bonds.worker?worker&inline";
import { isSameSearch, rememberBonds, type BondSearch } from "../pipeline/distanceBonds";
import type { DistanceBonds } from "../parsers/inferBondsJS";
import type { FrameBondsRequest } from "./bonds.worker";

/** With fewer atoms, the search is over before it is worth handing on. */
export const MIN_ATOMS = 5_000;

/** How long the worker stays with nothing to do. */
export const IDLE_MS = 10_000;

let worker: Worker | null = null;
/** The search the worker was last sent. */
let sent: BondSearch | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
/** A page may not let a worker start from a script inside the bundle. */
let unavailable = typeof Worker === "undefined";
/** What the worker was sent and has not answered, the oldest first. */
const waiting: { positions: Float32Array; search: BondSearch; done: () => void }[] = [];

/**
 * Find the bonds at `positions` and keep them with `rememberBonds`, then call
 * `done`. It is called at once when no worker looks for them: without known
 * bonds, a frame's are found when it is shown.
 */
export function findFrameBonds(
  positions: Float32Array,
  search: BondSearch | null,
  done: () => void,
): void {
  const target = search && search.nAtoms >= MIN_ATOMS ? bondsWorker() : null;
  if (!search || !target) {
    done();
    return;
  }
  clearTimeout(idleTimer);
  waiting.push({ positions, search, done });
  // The page keeps its arrays: the worker gets copies, without what else may be
  // in their buffers (the atoms' may hold a whole structure).
  const box = search.box?.slice() ?? null;
  const request: FrameBondsRequest = { positions: positions.slice(), box };
  if (!sent || !isSameSearch({ ...sent, box: search.box }, search)) {
    request.search = { ...search, elements: search.elements.slice(), box };
    sent = search;
  }
  target.postMessage(request, [request.positions.buffer]);
}

function bondsWorker(): Worker | null {
  if (worker || unavailable) return worker;
  try {
    worker = new BondsWorker();
    worker.onmessage = ({ data }: MessageEvent<DistanceBonds>) => {
      const { positions, search, done } = waiting.shift()!;
      rememberBonds(positions, search, data);
      if (waiting.length === 0) idleTimer = setTimeout(stop, IDLE_MS);
      done();
    };
    worker.onerror = giveUp;
  } catch {
    giveUp();
  }
  return worker;
}

function stop(): void {
  worker?.terminate();
  worker = null;
  sent = null;
}

function giveUp(): void {
  unavailable = true;
  stop();
  for (const { done } of waiting.splice(0)) done();
}
