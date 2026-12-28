/**
 * The cell axes are drawn with three.js's sprites and arrows, which share
 * their geometry among all viewers of a page. A shared geometry lists every
 * WebGLRenderer that has drawn it until it is disposed, and with the renderer
 * the page keeps its WebGL context: about 25 MB for each closed viewer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { CellAxesRenderer } from "@/renderer/CellAxesRenderer";
import { stubCanvas2D } from "./xr/fakeCanvas";

/** What the axes of `renderer` are drawn with. */
function drawn(renderer: CellAxesRenderer): THREE.Object3D[] {
  const objects: THREE.Object3D[] = [];
  (renderer as unknown as { arrowGroup: THREE.Group }).arrowGroup.traverse((o) => objects.push(o));
  return objects;
}

function geometries(renderer: CellAxesRenderer): Set<THREE.BufferGeometry> {
  return new Set(
    drawn(renderer)
      .filter(
        (o) => o instanceof THREE.Sprite || o instanceof THREE.Mesh || o instanceof THREE.Line,
      )
      .map((o) => (o as THREE.Sprite | THREE.Mesh | THREE.Line).geometry),
  );
}

describe("CellAxesRenderer", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names the axes x/y/z in an orthogonal cell and a/b/c in any other", () => {
    const canvases = stubCanvas2D();
    const names = () => canvases.splice(0).flatMap((canvas) => canvas.texts);
    const axes = new CellAxesRenderer();
    axes.loadBox(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]));
    expect(names()).toEqual(["x", "y", "z"]);
    axes.loadBox(new Float32Array([10, 0, 0, 5, 9, 0, 0, 0, 10]));
    expect(names()).toEqual(["a", "b", "c"]);
    axes.dispose();
  });

  it("turns the arrows it has when a frame brings another cell", () => {
    const canvases = stubCanvas2D();
    const axes = new CellAxesRenderer();
    axes.loadBox(new Float32Array([10, 0, 0, 5, 9, 0, 0, 0, 10]));
    const before = drawn(axes);
    const disposed = vi.fn();
    for (const o of before) {
      if (o instanceof THREE.Sprite || o instanceof THREE.Mesh || o instanceof THREE.Line) {
        (o.material as THREE.Material).addEventListener("dispose", disposed);
      }
    }
    axes.loadBox(new Float32Array([0, 11, 0, 9, -5, 0, 0, 0, -12]));
    expect(drawn(axes)).toEqual(before);
    expect(drawn(axes).every((o, i) => o === before[i])).toBe(true);
    expect(disposed).not.toHaveBeenCalled();
    expect(canvases).toHaveLength(3);

    // Just as if it had been drawn for that cell alone.
    const fresh = new CellAxesRenderer();
    fresh.loadBox(new Float32Array([0, 11, 0, 9, -5, 0, 0, 0, -12]));
    const placed = (renderer: CellAxesRenderer) =>
      drawn(renderer).map((o) => {
        o.updateMatrix();
        return o.matrix.toArray();
      });
    expect(placed(axes)).toEqual(placed(fresh));
    const label = drawn(axes).filter((o) => o instanceof THREE.Sprite)[1];
    expect(label.position.length()).toBeCloseTo(1.25);
    expect(label.position.x).toBeCloseTo((1.25 * 9) / Math.hypot(9, 5));
    axes.dispose();
    fresh.dispose();
  });

  it("disposes every geometry it drew with, the ones all viewers share as well", () => {
    stubCanvas2D();
    const axes = new CellAxesRenderer();
    axes.loadBox(new Float32Array([10, 0, 0, 0, 10, 0, 0, 0, 10]));
    const all = geometries(axes);
    // Sprites, arrow shafts and arrow heads.
    expect(all.size).toBe(3);
    const released = new Set<THREE.BufferGeometry>();
    const release = (event: { target: THREE.BufferGeometry }) => released.add(event.target);
    for (const geometry of all) geometry.addEventListener("dispose", release);
    axes.dispose();
    expect(released).toEqual(all);
    expect(drawn(axes)).toHaveLength(1);
    for (const geometry of all) geometry.removeEventListener("dispose", release);
  });
});
