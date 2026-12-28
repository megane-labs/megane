/**
 * Cell axes indicator renderer.
 * Draws colored arrows (a/b/c or x/y/z) in a small inset viewport
 * that rotates in sync with the main camera.
 * Supports drag-to-reposition.
 */

import * as THREE from "three";

const INSET_MARGIN = 8;
const AXIS_COLORS = [0xdd3333, 0x33aa33, 0x3366dd];
const ORTHO_EPS = 1e-4;

export class CellAxesRenderer {
  private axesScene: THREE.Scene;
  private axesCamera: THREE.PerspectiveCamera;
  private arrowGroup: THREE.Group;
  /** The three axes and their names, in the order of the cell vectors. */
  private axes: { arrow: THREE.ArrowHelper; label: THREE.Sprite }[] = [];
  /** What `axes` are named. */
  private names = "";
  private visible = true;

  /** Inset position in CSS pixels (bottom-left corner of the inset). */
  private posX = INSET_MARGIN;
  private posY = INSET_MARGIN;
  /** Last computed inset size (CSS pixels), cached for hit-testing. */
  private lastInsetSize = 60;

  constructor() {
    this.axesScene = new THREE.Scene();

    this.axesCamera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    this.axesCamera.position.set(0, 0, 3);

    const ambient = new THREE.AmbientLight(0xffffff, 0.6);
    this.axesScene.add(ambient);

    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(2, 2, 2);
    this.axesScene.add(dirLight);

    this.arrowGroup = new THREE.Group();
    this.axesScene.add(this.arrowGroup);
  }

  /**
   * Update from the 3x3 cell matrix (row-major Float32Array of length 9). Comes
   * with every frame of a trajectory that has a cell per frame, so the arrows
   * are turned, not made again.
   */
  loadBox(box: Float32Array): void {
    const va = new THREE.Vector3(box[0], box[1], box[2]);
    const vb = new THREE.Vector3(box[3], box[4], box[5]);
    const vc = new THREE.Vector3(box[6], box[7], box[8]);

    // Determine orthogonality
    const lenA = va.length();
    const lenB = vb.length();
    const lenC = vc.length();
    const isOrthogonal =
      Math.abs(va.dot(vb)) < ORTHO_EPS * lenA * lenB &&
      Math.abs(va.dot(vc)) < ORTHO_EPS * lenA * lenC &&
      Math.abs(vb.dot(vc)) < ORTHO_EPS * lenB * lenC;

    const names = isOrthogonal ? "xyz" : "abc";
    if (names !== this.names) this.buildAxes(names);
    for (const [i, direction] of [va, vb, vc].entries()) {
      const { arrow, label } = this.axes[i];
      arrow.setDirection(direction.normalize());
      label.position.copy(direction).multiplyScalar(1.25);
    }
  }

  private buildAxes(names: string): void {
    this.clearAxes();
    const origin = new THREE.Vector3(0, 0, 0);
    const up = new THREE.Vector3(0, 1, 0);
    this.axes = AXIS_COLORS.map((color, i) => {
      const arrow = new THREE.ArrowHelper(up, origin, 1.0, color, 0.25, 0.1);
      const label = this.makeTextSprite(names[i], color);
      label.scale.set(0.3, 0.3, 1);
      this.arrowGroup.add(arrow, label);
      return { arrow, label };
    });
    this.names = names;
  }

  private makeTextSprite(text: string, color: number): THREE.Sprite {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true }));
    }

    ctx.clearRect(0, 0, size, size);

    const c = new THREE.Color(color);
    ctx.fillStyle = `rgb(${(c.r * 255) | 0},${(c.g * 255) | 0},${(c.b * 255) | 0})`;
    ctx.font = "bold 48px Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, size / 2, size / 2);

    const texture = new THREE.CanvasTexture(canvas);
    const material = new THREE.SpriteMaterial({
      map: texture,
      depthTest: false,
      transparent: true,
    });
    return new THREE.Sprite(material);
  }

  // ── Hit-testing & drag ──────────────────────────────────────

  /**
   * Test whether a CSS-pixel coordinate (origin = top-left of container)
   * lies inside the axes inset.
   */
  hitTest(cssX: number, cssY: number, containerHeight: number): boolean {
    if (!this.visible || this.arrowGroup.children.length === 0) return false;
    // Convert CSS y (top-down) to bottom-up for comparison
    const bottomY = containerHeight - cssY;
    return (
      cssX >= this.posX &&
      cssX <= this.posX + this.lastInsetSize &&
      bottomY >= this.posY &&
      bottomY <= this.posY + this.lastInsetSize
    );
  }

  /**
   * Move the inset by a delta (CSS pixels), clamped to container bounds.
   */
  moveBy(dx: number, dy: number, containerWidth: number, containerHeight: number): void {
    // dx/dy are in screen coords (right = +x, down = +y)
    // posX/posY are in WebGL coords (right = +x, up = +y)
    this.posX += dx;
    this.posY -= dy; // invert Y
    this.clampPosition(containerWidth, containerHeight);
  }

  private clampPosition(containerWidth: number, containerHeight: number): void {
    const s = this.lastInsetSize;
    const margin = 4;
    this.posX = Math.max(margin, Math.min(containerWidth - s - margin, this.posX));
    this.posY = Math.max(margin, Math.min(containerHeight - s - margin, this.posY));
  }

  // ── Rendering ───────────────────────────────────────────────

  /**
   * Render the axes inset.
   * Must be called AFTER the main scene render.
   */
  render(
    renderer: THREE.WebGLRenderer,
    mainCamera: THREE.Camera,
    containerWidth: number,
    containerHeight: number,
  ): void {
    if (!this.visible || this.arrowGroup.children.length === 0) return;

    // Sync camera rotation with main camera
    this.axesCamera.quaternion.copy(mainCamera.quaternion);
    this.axesCamera.position.set(0, 0, 3).applyQuaternion(mainCamera.quaternion);

    // Compute responsive inset size
    const minDim = Math.min(containerWidth, containerHeight);
    const insetSize = Math.max(60, Math.min(140, Math.round(minDim * 0.12)));
    this.lastInsetSize = insetSize;
    this.clampPosition(containerWidth, containerHeight);

    // Three.js setViewport/setScissor expect CSS pixels — they multiply
    // by the renderer's internal pixelRatio automatically.
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setViewport(this.posX, this.posY, insetSize, insetSize);
    renderer.setScissor(this.posX, this.posY, insetSize, insetSize);
    renderer.setScissorTest(true);
    renderer.clearDepth();
    renderer.render(this.axesScene, this.axesCamera);

    // Restore full viewport (CSS pixels)
    renderer.autoClear = prevAutoClear;
    renderer.setViewport(0, 0, containerWidth, containerHeight);
    renderer.setScissorTest(false);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  isVisible(): boolean {
    return this.visible;
  }

  private disposeObject(obj: THREE.Object3D): void {
    obj.traverse((child) => {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        child.geometry?.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          (child.material as THREE.Material)?.dispose();
        }
      }
      if (child instanceof THREE.Sprite) {
        // three.js has one geometry for all sprites, and it keeps every
        // WebGLRenderer that drew one alive until the geometry is disposed. A
        // viewer that still shows it uploads its four corners again.
        child.geometry.dispose();
        child.material.map?.dispose();
        child.material.dispose();
      }
    });
  }

  private clearAxes(): void {
    while (this.arrowGroup.children.length > 0) {
      const child = this.arrowGroup.children[0];
      this.arrowGroup.remove(child);
      this.disposeObject(child);
    }
    this.axes = [];
    this.names = "";
  }

  dispose(): void {
    this.clearAxes();
  }
}
