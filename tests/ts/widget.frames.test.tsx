import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WidgetViewer } from "@/components/WidgetViewer";
import type { ControlledPlayback } from "@/hooks/useControlledPlayback";
import { frameMessage, trajectoryMessage } from "./protocol/trajectoryMessage";

/**
 * The frames of the Jupyter widget: src/widget.ts with the real playback hook
 * and the real frame provider, against stand-ins for the viewer (which records
 * what it is given to draw) and for the kernel.
 */

type ViewerProps = Parameters<typeof WidgetViewer>[0];

/** A mounted viewer. */
interface View {
  /** The props it was last given. */
  props: ViewerProps;
  /** Its transport. */
  playback: ControlledPlayback;
  /** Every frame it was given to draw (null: the structure itself). */
  drawn: (number | null)[];
  /** Remove its output from the notebook. */
  remove(): void;
}

const views = vi.hoisted((): View[] => []);

vi.mock("@/components/WidgetViewer", async () => {
  const { useState } = await import("react");
  const { useControlledPlayback } = await import("@/hooks/useControlledPlayback");
  return {
    WidgetViewer(props: ViewerProps) {
      const playback = useControlledPlayback(props);
      const [view] = useState(() => {
        views.push({ props, playback, drawn: [], remove: () => {} });
        return views[views.length - 1];
      });
      Object.assign(view, { props, playback });
      const drawn = props.frame ? props.frame.positions[0] : null;
      if (view.drawn[view.drawn.length - 1] !== drawn) view.drawn.push(drawn);
      return null;
    },
  };
});

import widgetEntry from "@/widget";

/** A structure message: atoms at the origin, no bonds. */
function snapshotMessage(nAtoms: number): DataView {
  const view = new DataView(new ArrayBuffer(16 + nAtoms * 13));
  view.setUint32(0, 0x4e47454d, true); // "MEGN", then the message type 0
  view.setUint32(8, nAtoms, true);
  return view;
}

const NO_BYTES = new DataView(new ArrayBuffer(0));

type Listener = (...args: unknown[]) => void;

/**
 * A widget model with its kernel: the front end's side is what anywidget hands
 * to a view, the kernel's side does what `MolecularViewer` in
 * python/megane/widget.py does. Frame `i` of the trajectory of epoch `e` has its
 * atom at x = `100 * e + i`.
 */
class FakeWidget {
  /** How long a message takes to the kernel, and back. */
  latency = 20;
  /** Whether custom messages reach the other side. */
  customMessages = true;
  /** The frames asked for, one list per request. */
  readonly requests: number[][] = [];
  readonly python: Record<string, unknown> = {
    _trajectory_epoch: 1,
    _front_end_frame: -1,
    frame_index: 0,
    total_frames: 500,
    _frame_data: NO_BYTES,
    _node_snapshots_data: { "load_structure-1": snapshotMessage(1) },
  };
  unreadable: number | null = null;
  private readonly state = { ...this.python };
  private readonly listeners = new Map<string, Set<Listener>>();
  private unsaved: Record<string, unknown> = {};

  constructor(state: Record<string, unknown> = {}) {
    Object.assign(this.python, state);
    Object.assign(this.state, state);
  }

  get = (key: string): unknown => this.state[key];

  set = (key: string, value: unknown): void => {
    this.unsaved[key] = value;
    this.assign({ [key]: value });
  };

  on = (event: string, listener: Listener): void => {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  };

  off = (event: string, listener: Listener): void => {
    this.listeners.get(event)?.delete(listener);
  };

  /** How many listeners the views have on the model. */
  listenerCount(): number {
    return [...this.listeners.values()].reduce((count, { size }) => count + size, 0);
  }

  save_changes = (): void => {
    const changes = this.unsaved;
    this.unsaved = {};
    this.later(() => {
      Object.assign(this.python, changes);
      const { frame_index, _front_end_frame } = this.python;
      if ("frame_index" in changes && frame_index !== _front_end_frame) this.sendFrameData();
      if (changes._front_end_frame === -1) this.sendFrameData();
    });
  };

  send = (content: unknown): void => {
    const { type, epoch, indices } = content as { type: string; epoch: number; indices: number[] };
    this.requests.push(indices);
    if (!this.customMessages) return;
    this.later(() => {
      if (epoch !== this.python._trajectory_epoch) return;
      const served = indices.filter((index) => index !== this.unreadable);
      const buffers = served.map((index) => this.frame(index));
      const failed = indices.filter((index) => index === this.unreadable);
      this.later(() => this.emit("msg:custom", { type, epoch, failed }, buffers));
    });
  };

  /** Python code changes traits: one update, whose values are all there before it is announced. */
  update(changes: Record<string, unknown>): void {
    Object.assign(this.python, changes);
    this.later(() => this.assign(changes));
  }

  /** `viewer.frame_index = index` */
  moveTo(index: number): void {
    this.update({ frame_index: index });
    this.sendFrameData();
  }

  /** `viewer.set_pipeline(...)` */
  setPipeline(totalFrames: number, extra: Record<string, unknown> = {}): void {
    this.update({
      frame_index: 0,
      _trajectory_epoch: (this.python._trajectory_epoch as number) + 1,
      _front_end_frame: -1,
      _frame_data: NO_BYTES,
      total_frames: totalFrames,
      ...extra,
    });
  }

  private sendFrameData(): void {
    const index = this.python.frame_index as number;
    if (index !== this.unreadable) this.update({ _frame_data: this.frame(index) });
  }

  private frame(index: number): DataView {
    const x = 100 * (this.python._trajectory_epoch as number) + index;
    return new DataView(frameMessage(index, [x, 0, 0]).buffer);
  }

  private assign(changes: Record<string, unknown>): void {
    const changed = Object.keys(changes).filter((key) => this.state[key] !== changes[key]);
    Object.assign(this.state, changes);
    for (const key of changed) this.emit(`change:${key}`);
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  private later(task: () => void): void {
    setTimeout(task, this.latency);
  }
}

/** Let `ms` milliseconds pass, rendering as they go. */
function pass(ms: number): void {
  for (let t = 0; t < ms; t += 10) act(() => vi.advanceTimersByTime(10));
}

/** Display the widget. */
function display(widget: FakeWidget): View {
  const el = document.body.appendChild(document.createElement("div"));
  let cleanup!: () => void;
  act(() => {
    cleanup = widgetEntry.render({ model: widget, el });
  });
  const view = views[views.length - 1];
  view.remove = () => act(cleanup);
  return view;
}

const press = (action: () => void) => act(action);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
});

afterEach(() => {
  views.length = 0;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("widget frames: playback from the kernel", () => {
  it("asks for nothing, and draws the structure itself, until the playhead moves", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    pass(1000);
    expect(widget.requests).toEqual([]);
    expect(view.drawn).toEqual([null]);
  });

  it("shows every frame, at full speed, however far away the kernel is", () => {
    const widget = new FakeWidget();
    widget.latency = 60; // 120 ms there and back: 4 ticks
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(1000);
    expect(view.drawn).toEqual([null, ...range(101, 100 + view.props.currentFrame)]);
    expect(view.props.currentFrame).toBeGreaterThanOrEqual(24);
    // Nothing was sent twice.
    expect(new Set(widget.requests.flat()).size).toBe(widget.requests.flat().length);
    expect(widget.python._frame_data).toBe(NO_BYTES);
  });

  it("follows the loop range", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(() => view.playback.onLoopRangeChange(3, 5));
    press(view.playback.onPlayPause);
    pass(1000);
    expect(view.drawn.slice(0, 9)).toEqual([null, 101, 102, 103, 104, 105, 103, 104, 105]);
    expect(widget.requests.flat().sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("leaves the frame on screen in _frame_data when playback pauses", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(500);
    press(view.playback.onPlayPause);
    pass(200);
    expect(widget.python._frame_data).toBe(NO_BYTES);
    const { props } = view;
    pass(300);
    expect((widget.get("_frame_data") as DataView).getUint32(8, true)).toBe(props.currentFrame);
    expect(widget.python._front_end_frame).toBe(-1);
    // It is on screen already, so it is not drawn again.
    expect(view.props).toBe(props);
  });

  it("leaves the frame on screen in _frame_data when its output is removed", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(500);
    view.remove();
    pass(100);
    const { currentFrame } = view.props;
    expect((widget.get("_frame_data") as DataView).getUint32(8, true)).toBe(currentFrame);
  });

  it("leaves nothing of a removed output on the model, which would keep its frames", () => {
    const widget = new FakeWidget();
    const removed = display(widget);
    const other = display(widget);
    const perView = widget.listenerCount() / 2;
    removed.remove();
    expect(widget.listenerCount()).toBe(perView);
    other.remove();
    expect(widget.listenerCount()).toBe(0);
  });

  it("goes on from the frame that Python code moves the playhead to", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(300);
    const before = view.props.currentFrame;
    widget.moveTo(30);
    pass(300);
    const after = view.props.currentFrame;
    expect(after).toBeGreaterThan(30);
    const jump = view.drawn.indexOf(130);
    expect(view.drawn.slice(1, jump)).toEqual(range(101, 100 + jump - 1));
    expect(jump).toBeGreaterThanOrEqual(before);
    expect(view.drawn.slice(jump)).toEqual(range(130, 100 + after));
  });

  it("draws the frames of an animation that Python code runs", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    for (let i = 1; i <= 5; i++) {
      widget.moveTo(i);
      pass(50);
    }
    expect(view.drawn).toEqual([null, 101, 102, 103, 104, 105]);
    expect(widget.requests).toEqual([]);
  });

  it("starts over when it is given another trajectory while it plays", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(300);
    // Frames of the old trajectory are still on their way.
    widget.setPipeline(10);
    pass(300);
    const start = view.drawn.lastIndexOf(null);
    expect(start).toBeGreaterThan(0);
    expect(view.drawn.slice(start + 1)).toEqual(range(201, 200 + view.props.currentFrame));
    expect(view.props.currentFrame).toBeGreaterThan(1);
    pass(300);
    expect(view.drawn.slice(start + 1, start + 13)).toEqual([...range(201, 209), 200, 201, 202]);
  });

  it("plays the trajectory of load(), whose structure is in _snapshot_data", () => {
    const widget = new FakeWidget({
      _node_snapshots_data: {},
      _snapshot_data: snapshotMessage(200_000),
    });
    const view = display(widget);
    press(view.playback.onPlayPause);
    // Of so many atoms, two frames at a time are enough.
    expect(widget.requests).toEqual([[1, 2]]);
    pass(500);
    expect(view.drawn.slice(0, 4)).toEqual([null, 101, 102, 103]);
  });

  it("shows the widget in two outputs, and sends each frame once for both", () => {
    const widget = new FakeWidget();
    const [first, second] = [display(widget), display(widget)];
    press(first.playback.onPlayPause);
    pass(1000);
    const { currentFrame } = first.props;
    expect(currentFrame).toBeGreaterThan(20);
    for (const view of [first, second]) {
      expect(view.drawn).toEqual([null, ...range(101, 100 + currentFrame)]);
    }
    expect(new Set(widget.requests.flat()).size).toBe(widget.requests.flat().length);
    // The other one can take over.
    press(first.playback.onPlayPause);
    pass(500);
    press(second.playback.onPlayPause);
    pass(300);
    expect(first.props.currentFrame).toBeGreaterThan(currentFrame);
    expect(first.drawn).toEqual(second.drawn);
  });
});

describe("widget frames: moving the playhead by hand", () => {
  it("asks for the newest frame wanted once the last one has come, and shows each that comes", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    for (const index of [10, 15, 20, 25]) {
      press(() => view.playback.onSeek(index));
      pass(10);
    }
    pass(200);
    expect(widget.requests).toEqual([[10], [25]]);
    expect(view.drawn).toEqual([null, 110, 125]);
  });

  it("never shows a frame that was read ahead", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(() => view.playback.onStepForward());
    press(() => view.playback.onSeek(40));
    pass(300);
    expect(widget.requests[0]).toEqual(range(1, 8));
    expect(view.drawn).toEqual([null, 101, 140]);
  });

  it("shows a frame that is here at once", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(() => view.playback.onStepForward());
    pass(100);
    press(() => view.playback.onStepForward());
    expect(view.drawn).toEqual([null, 101, 102]);
  });

  it("asks for nothing when the playhead stays where it is", () => {
    const widget = new FakeWidget();
    const view = display(widget);
    press(() => view.playback.onStepBackward());
    pass(500);
    expect(widget.requests).toEqual([]);
    expect(view.drawn).toEqual([null]);
  });
});

describe("widget frames: without a kernel that answers", () => {
  /** Press Play and let 5 s pass. */
  function play(widget: FakeWidget): View {
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(5000);
    return view;
  }

  it("plays through _frame_data at once when messages cannot be sent", () => {
    const widget = new FakeWidget();
    widget.send = () => {
      throw new Error("no comm");
    };
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(500);
    expect(view.drawn).toEqual([null, ...range(101, 99 + view.drawn.length)]);
    expect(view.drawn.length).toBeGreaterThan(10);
  });

  it("plays through _frame_data after 3 s in a host that drops the messages", () => {
    const widget = new FakeWidget();
    widget.customMessages = false;
    const view = play(widget);
    expect(view.drawn).toEqual([null, ...range(101, 99 + view.drawn.length)]);
    expect(view.drawn.length).toBeGreaterThan(40);
    // The host is asked again, but not for more and more.
    expect(widget.requests).toEqual([range(1, 8), [1]]);
  });

  it("streams again once the kernel answers", () => {
    const widget = new FakeWidget();
    widget.customMessages = false;
    const view = play(widget);
    widget.customMessages = true;
    pass(6000);
    widget.python._frame_data = NO_BYTES;
    pass(1000);
    expect(widget.python._frame_data).toBe(NO_BYTES);
    expect(widget.python._front_end_frame).toBe(widget.python.frame_index);
    expect(view.drawn.length).toBeGreaterThan(100);
  });

  it("moves the timeline of a saved notebook, which has no kernel at all", () => {
    const widget = new FakeWidget();
    widget.customMessages = false;
    widget.save_changes = () => {
      throw new Error("Syncing error: no comm channel defined");
    };
    const view = play(widget);
    expect(view.props.currentFrame).toBeGreaterThan(40);
    expect(view.drawn).toEqual([null]);
    view.remove();
  });

  it("goes past a frame that the kernel cannot read", () => {
    const widget = new FakeWidget();
    widget.unreadable = 5;
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(1000);
    expect(view.drawn.slice(0, 8)).toEqual([null, 101, 102, 103, 104, 106, 107, 108]);
  });

  it("plays an embedded trajectory without asking for anything", () => {
    const frames = range(0, 3).map((i) => frameMessage(i, [500 + i, 0, 0]));
    const widget = new FakeWidget({
      total_frames: 4,
      _trajectory_data: new DataView(trajectoryMessage(frames)),
    });
    widget.save_changes = () => {
      throw new Error("Syncing error: no comm channel defined");
    };
    const view = display(widget);
    press(view.playback.onPlayPause);
    pass(200);
    expect(view.drawn).toEqual([500, 501, 502, 503, 500, 501, 502]);
    expect(widget.requests).toEqual([]);
  });
});

describe("widget frames: what is shown at first", () => {
  it("shows the frame in _frame_data", () => {
    const frame = new DataView(frameMessage(7, [107, 0, 0]).buffer);
    const widget = new FakeWidget({ frame_index: 7, _frame_data: frame });
    const view = display(widget);
    pass(500);
    expect(view.drawn).toEqual([107]);
    expect(widget.requests).toEqual([]);
  });

  it("shows the frame that Python moved to when it comes after the widget", () => {
    const widget = new FakeWidget({ frame_index: 7 });
    const view = display(widget);
    widget.moveTo(7);
    pass(500);
    expect(view.drawn).toEqual([null, 107]);
  });

  it("asks for the frame that the page was reloaded at while it was playing", () => {
    const rested = new DataView(frameMessage(3, [103, 0, 0]).buffer);
    const widget = new FakeWidget({ frame_index: 7, _front_end_frame: 7, _frame_data: rested });
    const view = display(widget);
    pass(500);
    expect(view.drawn).toEqual([103, 107]);
    expect(view.props.currentFrame).toBe(7);
    // Then _frame_data follows, for a notebook saved from now on.
    expect((widget.get("_frame_data") as DataView).getUint32(8, true)).toBe(7);
  });

  it.each([
    ["the frame it had rested at", 3],
    ["the structure itself", 0],
  ])("names %s in a notebook saved while it played, where no kernel has a later one", (_, at) => {
    const rested = at ? new DataView(frameMessage(at, [100 + at, 0, 0]).buffer) : NO_BYTES;
    const widget = new FakeWidget({ frame_index: 7, _front_end_frame: 7, _frame_data: rested });
    widget.customMessages = false;
    widget.save_changes = () => {
      throw new Error("Syncing error: no comm channel defined");
    };
    const view = display(widget);
    pass(5000);
    expect(view.drawn).toEqual([at ? 100 + at : null]);
    expect(view.props.currentFrame).toBe(at);
    // The timeline goes on from there.
    press(view.playback.onStepForward);
    expect(view.props.currentFrame).toBe(at + 1);
  });

  it("shows a pipeline that is set on a displayed widget", () => {
    const widget = new FakeWidget({ _trajectory_epoch: 0, total_frames: 0 });
    const view = display(widget);
    widget.setPipeline(20);
    pass(50);
    press(view.playback.onPlayPause);
    pass(200);
    expect(view.drawn.slice(0, 3)).toEqual([null, 101, 102]);
  });
});
