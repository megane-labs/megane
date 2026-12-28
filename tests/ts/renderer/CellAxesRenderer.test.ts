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
