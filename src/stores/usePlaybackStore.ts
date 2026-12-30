/**
 * Playback zustand store for trajectory frame delivery.
 * Manages play/pause/seek/fps and frame providers (memory or stream).
 * Replaces the scattered playback state previously in index.tsx and useMeganeLocal.
 */

import { create, type StateCreator, type StoreApi } from "zustand";
import { createStore } from "zustand/vanilla";
import type { Frame } from "../types";
import type { FrameProvider } from "../pipeline/types";
import { registerTestStores, GLOBAL_BUNDLE_ID } from "./testRegistry";
import {
  clampLoopRange,
  nextPlaybackFrame,
  playbackIntervalMs,
  stepPlaybackFrame,
} from "../logic/playbackLoop";

export interface PlaybackStore {
  // State
  playing: boolean;
  fps: number;
  speedMultiplier: number;
  currentFrame: number;
  totalFrames: number;
  loopStart: number;
  loopEnd: number;

  // Frame delivery
  provider: FrameProvider | null;
  currentFrameData: Frame | null;

  // Ref-like access for setInterval callback
  _currentFrameRef: { current: number };

  // Actions
  setProvider: (p: FrameProvider | null) => void;
  seekFrame: (index: number) => void;
  play: () => void;
  pause: () => void;
  togglePlayPause: () => void;
  setFps: (fps: number) => void;
  setSpeedMultiplier: (speed: number) => void;
  setLoopRange: (start: number, end: number) => void;
  stepForward: () => void;
  stepBackward: () => void;

  // Internal: called with each frame the provider delivers late
  _onAsyncFrame: (frame: Frame) => void;
  /** Internal: stop listening to the current provider's late frames. */
  _unsubscribeFrames: (() => void) | null;

  // Interval management
  _intervalId: ReturnType<typeof setInterval> | null;
  _startInterval: () => void;
  _stopInterval: () => void;
}

export const playbackStateCreator: StateCreator<PlaybackStore> = (set, get) => ({
  playing: false,
  fps: 30,
  speedMultiplier: 1,
  currentFrame: 0,
  totalFrames: 0,
  loopStart: 0,
  loopEnd: 0,
  provider: null,
  currentFrameData: null,
  _currentFrameRef: { current: 0 },
  _intervalId: null,
  _unsubscribeFrames: null,

  setProvider: (p) => {
    const state = get();
    state._stopInterval();
    state._unsubscribeFrames?.();
    const totalFrames = p ? p.meta.nFrames : 0;

    // A provider swap with identical frame/atom counts is a re-mapping of the
    // trajectory already loaded — a modifier node (wrap, replicate) re-ran and
    // wrapped the same underlying frames. Keep the playhead, loop range, and
    // play state so toggling the modifier doesn't yank the user back to frame
    // 0. A different shape means a genuinely new trajectory: start over.
    const isRemap =
      p !== null &&
      state.provider !== null &&
      totalFrames === state.totalFrames &&
      p.meta.nAtoms === state.provider.meta.nAtoms;

    const frameIndex = isRemap ? Math.min(state._currentFrameRef.current, totalFrames - 1) : 0;
    const wasPlaying = isRemap && state.playing;
    const loopStart = isRemap ? state.loopStart : 0;
    const loopEnd = isRemap ? state.loopEnd : totalFrames > 0 ? totalFrames - 1 : 0;
    p?.setLoopRange?.(loopStart, loopEnd);
    set({
      _unsubscribeFrames: p?.onFrameReady?.((frame) => get()._onAsyncFrame(frame)) ?? null,
      provider: p,
      totalFrames,
      currentFrame: frameIndex,
      currentFrameData: p ? p.getFrame(frameIndex) : null,
      playing: wasPlaying,
      loopStart,
      loopEnd,
    });
    state._currentFrameRef.current = frameIndex;
    if (wasPlaying) get()._startInterval();
  },

  seekFrame: (index) => {
    const { provider, _currentFrameRef } = get();
    if (!provider) return;
    const frame = provider.getFrame(index);
    _currentFrameRef.current = index;
    set({ currentFrame: index, currentFrameData: frame });
  },

  play: () => {
    const { totalFrames } = get();
    if (totalFrames <= 1) return;
    set({ playing: true });
    get()._startInterval();
  },

  pause: () => {
    get()._stopInterval();
    set({ playing: false });
  },

  togglePlayPause: () => {
    if (get().playing) {
      get().pause();
    } else {
      get().play();
    }
  },

  setFps: (fps) => {
    set({ fps });
    if (get().playing) {
      get()._stopInterval();
      get()._startInterval();
    }
  },

  setSpeedMultiplier: (speed) => {
    set({ speedMultiplier: speed });
    if (get().playing) {
      get()._stopInterval();
      get()._startInterval();
    }
  },

  setLoopRange: (start, end) => {
    const range = clampLoopRange(start, end, get().totalFrames);
    set(range);
    get().provider?.setLoopRange?.(range.loopStart, range.loopEnd);
  },

  stepForward: () => {
    const { provider, currentFrame, _currentFrameRef } = get();
    if (!provider) return;
    const next = stepPlaybackFrame(currentFrame, 1, get());
    const frame = provider.getFrame(next);
    _currentFrameRef.current = next;
    set({ currentFrame: next, currentFrameData: frame });
  },

  stepBackward: () => {
    const { provider, currentFrame, _currentFrameRef } = get();
    if (!provider) return;
    const prev = stepPlaybackFrame(currentFrame, -1, get());
    const frame = provider.getFrame(prev);
    _currentFrameRef.current = prev;
    set({ currentFrame: prev, currentFrameData: frame });
  },

  _onAsyncFrame: (frame) => {
    const { currentFrame, provider } = get();
    if (frame.frameId !== currentFrame) return;
    // `frame` comes from the UNDERLYING decoder (the lazy XTC / stream
    // provider), so it carries raw, un-remapped positions. The store's
    // provider may be a wrapper chain on top of that decoder (wrap node,
    // replicate node) — re-fetch through it so the mapping is applied. The
    // decoded frame is cached by now, so this is synchronous; fall back to
    // the raw frame only if the chain cannot serve it.
    const mapped = provider ? (provider.getFrame(frame.frameId) ?? frame) : frame;
    set({ currentFrameData: mapped });
  },

  _startInterval: () => {
    const state = get();
    if (state._intervalId !== null) return;
    // Ask for the next frame now, so that it can be there for the first tick.
    const first = nextPlaybackFrame(state._currentFrameRef.current, state);
    if (first !== null) state.provider?.getFrame(first);
    const id = setInterval(
      () => {
        const { _currentFrameRef, provider } = get();
        if (!provider) return;
        const nextFrame = nextPlaybackFrame(_currentFrameRef.current, get());
        if (nextFrame === null) return;
        const frame = provider.getFrame(nextFrame);
        // Wait for a frame that is on its way. A playhead that ran on would
        // leave every frame that takes longer than a tick unseen.
        if (frame === null && provider.pending?.(nextFrame)) return;
        _currentFrameRef.current = nextFrame;
        set({ currentFrame: nextFrame, currentFrameData: frame });
      },
      playbackIntervalMs(state.fps, state.speedMultiplier),
    );
    set({ _intervalId: id });
  },

  _stopInterval: () => {
    const { _intervalId } = get();
    if (_intervalId !== null) {
      clearInterval(_intervalId);
      set({ _intervalId: null });
    }
  },
});

/**
 * App-wide singleton. Used by any host that mounts a single viewer and by
 * every consumer that is not wrapped in a <MeganeProvider>.
 */
export const usePlaybackStore = create<PlaybackStore>(playbackStateCreator);

/**
 * Private playback store for one viewer. Each instance owns its own playhead
 * and `setInterval`, so two viewers on a page can play different trajectories
 * at different speeds.
 */
export function createPlaybackStore(): StoreApi<PlaybackStore> {
  return createStore<PlaybackStore>(playbackStateCreator);
}

// Expose the playback store for E2E tests that need to drive playback
// without a Timeline UI (e.g., the JupyterLab DocWidget host does not
// mount Timeline). Registered through the shared registry so a mounted
// <MeganeProvider> can take the hook over with the store it actually
// renders — see ./testRegistry.ts. No-op outside testMode.
registerTestStores(GLOBAL_BUNDLE_ID, { playback: usePlaybackStore });
