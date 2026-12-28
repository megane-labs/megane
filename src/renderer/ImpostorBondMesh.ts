/**
 * Billboard impostor cylinder renderer for bonds.
 *
 * Each bond is a screen-aligned quad stretched between two atom positions.
 * Fragment shader applies cylinder-like shading.
 * Supports bond orders: single, double, triple, aromatic (dashed).
 * Single instanced draw call for all bonds.
 *
 * GPU-optimized: atom positions are uploaded as a DataTexture and bond
 * topology (atom indices + offsets) is stored as static instance attributes.
 * Per-frame update is O(nAtoms) texture copy instead of O(nVisualBonds) vector math.
 */

import * as THREE from "three";
import type { Snapshot } from "../types";
import { type ColorContext, getAtomColorForScheme } from "../colorSchemes";
import {
  getColor,
  getRadius,
  BALL_STICK_ATOM_SCALE,
  BOND_RADIUS,
  BOND_DOUBLE,
  BOND_TRIPLE,
  BOND_AROMATIC,
  DOUBLE_BOND_OFFSET,
  DOUBLE_BOND_RADIUS,
  TRIPLE_BOND_OFFSET,
  TRIPLE_BOND_RADIUS,
  AROMATIC_BOND_RADIUS,
  AROMATIC_DASH_RADIUS,
} from "../constants";
import { bondVertexShader, bondFragmentShader } from "./shaders";
import {
  COLOR_STRIDE,
  MIN_INSTANCE_CAPACITY,
  markInstancesDirty,
  nextInstanceCapacity,
  resetInstanceLimit,
  resizeTypedArray,
  writeColor,
} from "./instanceCapacity";

const TEX_MAX_WIDTH = 4096;

/** Element colors as they are stored per instance: the four bytes of an RGBA8 color in one number. */
const ELEMENT_COLORS = (() => {
  const bytes = new Uint8ClampedArray(256 * COLOR_STRIDE);
  for (let z = 0; z < 256; z++) writeColor(bytes, z, ...getColor(z));
  return new Uint32Array(bytes.buffer);
})();

export class ImpostorBondMesh {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private bondMaterial: THREE.RawShaderMaterial;

  // Topology buffers (set at loadSnapshot, static per snapshot)
  private atomABuf: Float32Array;
  private atomBBuf: Float32Array;
  private offsetXBuf: Float32Array;
  private offsetYBuf: Float32Array;
  // Two endpoint colors per visual instance: A = atomA side, B = atomB side.
  // The bond fragment shader splits the cylinder at its midpoint so each half
  // takes its endpoint atom's color. RGBA8 (alpha unused), like the atom mesh.
  private colorABuf: Uint8ClampedArray;
  private colorBBuf: Uint8ClampedArray;
  private radiusBuf: Float32Array;
  // CPU-only mirror of the per-order default radius for each visual instance.
  // Lets setUniformRadius(null) restore licorice → ball-and-stick without
  // re-walking bond topology.
  private baseRadiusBuf: Float32Array;
  private dashedBuf: Float32Array;
  private opacityBuf: Float32Array; // per-visual-instance opacity override
  private logicalBondIdx: Float32Array; // CPU-only: maps visual instance → logical bond index
  // When non-null, every visual bond renders at this fixed radius (licorice
  // mode); when null, radii fall back to the per-order defaults.
  private uniformRadius: number | null = null;
  // Per-atom hide flags (1 = hidden). A bond with a hidden endpoint renders at
  // radius 0 (the shader discards a degenerate cylinder) so atoms drawn as
  // lines by a per-atom representation don't also show cylinder bonds.
  private hiddenAtomMask: Uint8Array | null = null;

  // Persistent InstancedBufferAttribute references. Recreated only when the
  // backing typed arrays are reallocated by resize(); otherwise we just flip
  // needsUpdate to re-upload, so the old GL buffer is reused (and not leaked).
  private atomAAttr!: THREE.InstancedBufferAttribute;
  private atomBAttr!: THREE.InstancedBufferAttribute;
  private offsetXAttr!: THREE.InstancedBufferAttribute;
  private offsetYAttr!: THREE.InstancedBufferAttribute;
  private colorAAttr!: THREE.InstancedBufferAttribute;
  private colorBAttr!: THREE.InstancedBufferAttribute;
  private radiusAttr!: THREE.InstancedBufferAttribute;
  private dashedAttr!: THREE.InstancedBufferAttribute;
  private opacityAttr!: THREE.InstancedBufferAttribute;

  // Position DataTexture (updated per frame)
  private positionTex: THREE.DataTexture;
  private positionTexData: Float32Array;
  private positionTexWidth: number = 1;
  private positionTexHeight: number = 1;
  private nAtoms: number = 0;
  /**
   * Per-atom sphere radius the atom impostor is currently drawing, mirrored so
   * it survives a topology rebuild. Rides in the alpha channel of the position
   * texture (RGB = position) so the bond shader can trim each stick at the
   * ball's surface without a second texture fetch. Zero means "no ball here",
   * which disables the trim for that endpoint.
   */
  private atomRadii: Float32Array = new Float32Array(0);
  private nAtomRadii: number = 0;

  private capacity: number;

  /**
   * `initialCapacity` (visual bond instances) is only a starting size: the
   * buffers grow and shrink with the loaded topology (see `instanceCapacity.ts`).
   */
  constructor(initialCapacity: number = MIN_INSTANCE_CAPACITY) {
    this.capacity = initialCapacity;

    // Quad: 2 triangles, XY in [-1, 1]
    this.geo = new THREE.InstancedBufferGeometry();
    const verts = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
    const uvs = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
    this.geo.setAttribute("position", new THREE.BufferAttribute(verts, 3));
    this.geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    this.geo.setIndex(new THREE.BufferAttribute(indices, 1));
    this.geo.instanceCount = 0;

    // Instance buffers
    this.atomABuf = new Float32Array(initialCapacity);
    this.atomBBuf = new Float32Array(initialCapacity);
    this.offsetXBuf = new Float32Array(initialCapacity);
    this.offsetYBuf = new Float32Array(initialCapacity);
    this.colorABuf = new Uint8ClampedArray(initialCapacity * COLOR_STRIDE);
    this.colorBBuf = new Uint8ClampedArray(initialCapacity * COLOR_STRIDE);
    this.radiusBuf = new Float32Array(initialCapacity);
    this.baseRadiusBuf = new Float32Array(initialCapacity);
    this.dashedBuf = new Float32Array(initialCapacity);
    this.opacityBuf = new Float32Array(initialCapacity).fill(1.0);
    this.logicalBondIdx = new Float32Array(initialCapacity);

    // Initial DataTexture (1x1 placeholder)
    this.positionTexData = new Float32Array(4);
    this.positionTex = new THREE.DataTexture(
      this.positionTexData,
      1,
      1,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.positionTex.minFilter = THREE.NearestFilter;
    this.positionTex.magFilter = THREE.NearestFilter;
    this.positionTex.generateMipmaps = false;
    this.positionTex.needsUpdate = true;

    // Register initial attributes
    this.registerAttributes();

    this.bondMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: bondVertexShader,
      fragmentShader: bondFragmentShader,
      uniforms: {
        uOpacity: { value: 1.0 },
        uBondScaleMultiplier: { value: 1.0 },
        // Global multiplier on the per-atom trim radii in the position
        // texture's alpha channel; 0 disables the junction trim entirely.
        uAtomRadiusScale: { value: 1.0 },
        uPositionTex: { value: this.positionTex },
        uPositionTexWidth: { value: 1 },
        uUsePerBondOverrides: { value: 0 },
        // Publication-render pass (see STUDIO_PASS_GLSL in shaders.ts).
        uPass: { value: 0 },
        // Set by the WebXR session (see xr/XRSessionController.ts).
        uExactImpostor: { value: 0 },
        uXRPixel: { value: 0 },
        uXRNear: { value: new THREE.Vector2() },
        uXRFog: { value: new THREE.Vector3() },
        uXRFogColor: { value: new THREE.Vector3() },
      },
      depthWrite: true,
      depthTest: true,
    });

    this.mesh = new THREE.Mesh(this.geo, this.bondMaterial);
    this.mesh.frustumCulled = false;
  }

  loadSnapshot(snapshot: Snapshot, colorCtx?: ColorContext): void {
    this.loadBonds(snapshot);
    const { elements } = snapshot;
    if (!colorCtx) {
      this.paint((atom) => ELEMENT_COLORS[elements[atom] ?? 0]);
      return;
    }
    const bytes = new Uint8ClampedArray(COLOR_STRIDE);
    const packed = new Uint32Array(bytes.buffer);
    this.paint((atom) => {
      writeColor(bytes, 0, ...getAtomColorForScheme(atom, snapshot, colorCtx));
      return packed[0];
    });
  }

  /**
   * Load the bonds of `snapshot` and the positions they are drawn at, leaving
   * their colors to the caller (`recomputeColorsFromAtomBuffer`).
   *
   * Distance bonds are loaded for every frame of a trajectory, and most of them
   * are the same from one frame to the next, so this writes and uploads only
   * what differs from the bonds loaded before.
   */
  loadBonds(snapshot: Snapshot): void {
    const { nAtoms, nBonds, positions, elements, bonds, bondOrders } = snapshot;
    this.nAtoms = nAtoms;
    this.fitPositionTexture(nAtoms);
    this.copyPositionsToTexData(positions);
    this.seedAtomRadii(elements);
    this.positionTex.needsUpdate = true;

    // Count total visual instances
    let totalInstances = nBonds;
    for (let i = 0; bondOrders && i < nBonds; i++) {
      const order = bondOrders[i];
      if (order === BOND_DOUBLE || order === BOND_AROMATIC) totalInstances += 1;
      else if (order === BOND_TRIPLE) totalInstances += 2;
    }

    // Fit the buffers to the topology: grow when it does not fit, shrink when
    // a much smaller structure replaces a large one.
    const capacity = nextInstanceCapacity(this.capacity, totalInstances);
    if (capacity !== null) this.resize(capacity);

    // Existing GL buffers are re-uploaded in place. Recreating the
    // InstancedBufferAttributes here would orphan the previous GL buffers
    // (Three.js only frees them on the attribute's own dispose event), and
    // when bondSource="distance" this runs every frame — that path exhausted
    // GPU memory and triggered WebGL context loss.
    if (bondOrders) this.writeBondsByOrder(bonds, bondOrders, nBonds);
    else this.writeSingleBonds(bonds, nBonds);
    this.geo.instanceCount = totalInstances;

    // Reset per-bond override mode when loading new bonds
    this.bondMaterial.uniforms.uUsePerBondOverrides.value = 0;
    // Re-apply a persistent hide mask onto the freshly built topology.
    this._compositeRadius();
  }

  /** Fill the instance buffers with one plain cylinder per bond. */
  private writeSingleBonds(bonds: Uint32Array, nBonds: number): void {
    const { atomABuf, atomBBuf, offsetXBuf, offsetYBuf, baseRadiusBuf, dashedBuf } = this;
    const { opacityBuf, logicalBondIdx } = this;
    const radius = Math.fround(BOND_RADIUS);
    let newAtoms = false;
    let newStyle = false;
    for (let i = 0; i < nBonds; i++) {
      const a = bonds[i * 2];
      const b = bonds[i * 2 + 1];
      if (atomABuf[i] !== a || atomBBuf[i] !== b) {
        atomABuf[i] = a;
        atomBBuf[i] = b;
        newAtoms = true;
      }
      if (
        offsetXBuf[i] !== 0 ||
        offsetYBuf[i] !== 0 ||
        dashedBuf[i] !== 0 ||
        opacityBuf[i] !== 1 ||
        baseRadiusBuf[i] !== radius
      ) {
        offsetXBuf[i] = 0;
        offsetYBuf[i] = 0;
        dashedBuf[i] = 0;
        opacityBuf[i] = 1;
        baseRadiusBuf[i] = radius;
        newStyle = true;
      }
      logicalBondIdx[i] = i;
    }
    if (newAtoms) {
      markInstancesDirty(this.atomAAttr, nBonds);
      markInstancesDirty(this.atomBAttr, nBonds);
    }
    if (newStyle) this.markStyleDirty(nBonds);
  }

  /** Fill the instance buffers with the cylinders each bond's order calls for. */
  private writeBondsByOrder(bonds: Uint32Array, bondOrders: Uint8Array, nBonds: number): void {
    let idx = 0;
    for (let i = 0; i < nBonds; i++) {
      const ai = bonds[i * 2];
      const bi = bonds[i * 2 + 1];
      const add = (offsetX: number, offsetY: number, radius: number, dashed: number): void => {
        this.atomABuf[idx] = ai;
        this.atomBBuf[idx] = bi;
        this.offsetXBuf[idx] = offsetX;
        this.offsetYBuf[idx] = offsetY;
        this.baseRadiusBuf[idx] = radius;
        this.dashedBuf[idx] = dashed;
        this.opacityBuf[idx] = 1.0;
        this.logicalBondIdx[idx] = i;
        idx++;
      };
      const order = bondOrders[i];
      if (order === BOND_DOUBLE) {
        add(-DOUBLE_BOND_OFFSET, 0, DOUBLE_BOND_RADIUS, 0);
        add(DOUBLE_BOND_OFFSET, 0, DOUBLE_BOND_RADIUS, 0);
      } else if (order === BOND_TRIPLE) {
        for (const angle of [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3]) {
          const offsetX = Math.cos(angle) * TRIPLE_BOND_OFFSET;
          const offsetY = Math.sin(angle) * TRIPLE_BOND_OFFSET;
          add(offsetX, offsetY, TRIPLE_BOND_RADIUS, 0);
        }
      } else if (order === BOND_AROMATIC) {
        // A solid stick and a dashed one beside it
        add(0, 0, AROMATIC_BOND_RADIUS, 0);
        add(DOUBLE_BOND_OFFSET, 0, AROMATIC_DASH_RADIUS, 1);
      } else {
        add(0, 0, BOND_RADIUS, 0);
      }
    }
    markInstancesDirty(this.atomAAttr, idx);
    markInstancesDirty(this.atomBAttr, idx);
    this.markStyleDirty(idx);
  }

  updatePositions(positions: Float32Array, _bonds: Uint32Array, _nBonds: number): void {
    this.copyPositionsToTexData(positions);
    this.positionTex.needsUpdate = true;
  }

  /**
   * Recompute per-instance bond colors from a caller-supplied per-atom RGBA8
   * buffer (`ImpostorAtomMesh.getColorBuffer`, length === `nAtoms * 4`): every
   * cylinder of a bond takes its two atoms' colors, one on each half.
   *
   * Used after `ImpostorAtomMesh.applyColorOverrides` has updated atom colors
   * — this propagates the updated palette to bonds without re-uploading the
   * topology buffers — and after `loadBonds`.
   */
  recomputeColorsFromAtomBuffer(
    atomColors: Uint8ClampedArray,
    snapshot: Snapshot,
    ghostSources: ArrayLike<number> | null = null,
  ): void {
    const { elements } = snapshot;
    // The atom color buffer only covers real atoms. PBC half-bonds reference
    // ghost atoms appended past that range (index >= nRealAtoms); reading them
    // from `atomColors` yields undefined → black. A ghost is a periodic copy of
    // a real atom, so it takes that atom's current color when `ghostSources`
    // names it (entry k is the source of ghost nRealAtoms + k): a recolored
    // atom recolors the far half of every bond stub that reaches its copy.
    // Without a source, the ghost's element color (from the extended `elements`
    // array the add_bond executor appends it to) keeps the stub from going black.
    const nRealAtoms = atomColors.length / COLOR_STRIDE;
    const colors = new Uint32Array(atomColors.buffer, atomColors.byteOffset, nRealAtoms);
    this.paint((atom) => {
      const source = atom < nRealAtoms ? atom : ghostSources?.[atom - nRealAtoms];
      return source !== undefined && source < nRealAtoms
        ? colors[source]
        : ELEMENT_COLORS[elements[atom] ?? 0];
    });
  }

  /** Give both halves of every visual bond the color of the atom at that end. */
  private paint(colorOf: (atom: number) => number): void {
    const { atomABuf, atomBBuf } = this;
    const count = this.geo.instanceCount;
    // One number per RGBA8 color instead of a byte at a time.
    const colorsA = new Uint32Array(this.colorABuf.buffer);
    const colorsB = new Uint32Array(this.colorBBuf.buffer);
    let changed = false;
    for (let v = 0; v < count; v++) {
      const a = colorOf(atomABuf[v]);
      const b = colorOf(atomBBuf[v]);
      if (colorsA[v] !== a || colorsB[v] !== b) {
        colorsA[v] = a;
        colorsB[v] = b;
        changed = true;
      }
    }
    if (!changed) return;
    markInstancesDirty(this.colorAAttr, count);
    markInstancesDirty(this.colorBAttr, count);
  }

  /**
   * Render every visual bond at a single fixed radius (licorice mode), or
   * revert to the per-order defaults when `radius` is null. Only the radius
   * buffer is rewritten — topology and colors are untouched.
   */
  setUniformRadius(radius: number | null, _snapshot?: Snapshot): void {
    this.uniformRadius = radius;
    this._compositeRadius();
  }

  /**
   * Hide every bond with at least one endpoint atom flagged in `mask`
   * (`mask[i] === 1`); `null` shows all bonds. Persists across topology
   * rebuilds and licorice radius changes.
   */
  setHiddenMask(mask: Uint8Array | null): void {
    this.hiddenAtomMask = mask ? new Uint8Array(mask) : null;
    this._compositeRadius();
  }

  /** Write the effective radius buffer, zeroing bonds with a hidden endpoint. */
  private _compositeRadius(): void {
    const { atomABuf, atomBBuf, baseRadiusBuf, radiusBuf, hiddenAtomMask: mask } = this;
    const count = this.geo.instanceCount;
    const uniform = this.uniformRadius === null ? null : Math.fround(this.uniformRadius);
    let changed = false;
    for (let v = 0; v < count; v++) {
      const hidden = mask !== null && (mask[atomABuf[v]] === 1 || mask[atomBBuf[v]] === 1);
      const radius = hidden ? 0 : (uniform ?? baseRadiusBuf[v]);
      if (radiusBuf[v] !== radius) {
        radiusBuf[v] = radius;
        changed = true;
      }
    }
    if (changed) markInstancesDirty(this.radiusAttr, count);
  }

  /**
   * Give the position texture room for `nAtoms` texels. It is kept while they
   * fit: the ghost atoms of cell-crossing bonds come and go from frame to frame.
   */
  private fitPositionTexture(nAtoms: number): void {
    const texels = nextInstanceCapacity(this.positionTexWidth * this.positionTexHeight, nAtoms, 1);
    if (texels === null) return;
    this.positionTexWidth = Math.min(texels, TEX_MAX_WIDTH);
    this.positionTexHeight = Math.ceil(texels / this.positionTexWidth);
    this.positionTexData = new Float32Array(this.positionTexWidth * this.positionTexHeight * 4);

    this.positionTex.dispose();
    this.positionTex = new THREE.DataTexture(
      this.positionTexData,
      this.positionTexWidth,
      this.positionTexHeight,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.positionTex.minFilter = THREE.NearestFilter;
    this.positionTex.magFilter = THREE.NearestFilter;
    this.positionTex.generateMipmaps = false;
    this.bondMaterial.uniforms.uPositionTex.value = this.positionTex;
    this.bondMaterial.uniforms.uPositionTexWidth.value = this.positionTexWidth;
  }

  private copyPositionsToTexData(positions: Float32Array): void {
    const data = this.positionTexData;
    // A caller with only the real atoms' positions leaves the texels of the
    // ghost endpoints past them as they were, rather than writing NaN there.
    const n = Math.min(this.nAtoms, Math.floor(positions.length / 3));
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      data[i4] = positions[i3];
      data[i4 + 1] = positions[i3 + 1];
      data[i4 + 2] = positions[i3 + 2];
      // data[i4 + 3] is the atom's sphere radius, written by seedAtomRadii /
      // setAtomRadii — never clobber it here, this runs every frame while
      // radii only change when the atoms are restyled.
    }
  }

  /**
   * Fill the radius channel on a topology rebuild: the real atoms get whatever
   * the atom impostor has on screen (`setAtomRadii`), the atoms past them —
   * PBC ghosts, which a separate boundary renderer draws — their default
   * ball-and-stick radius.
   */
  private seedAtomRadii(elements: Uint8Array): void {
    const data = this.positionTexData;
    this.writeAtomRadiiToTexData();
    for (let i = Math.min(this.nAtoms, this.nAtomRadii); i < this.nAtoms; i++) {
      data[i * 4 + 3] = getRadius(elements[i]) * BALL_STICK_ATOM_SCALE;
    }
  }

  /**
   * Mirror the atom impostor's per-atom radii (base radius × per-atom scale
   * override, zeroed for invisible atoms) so the bond shader can trim each
   * stick where it enters a ball. Called by the owning layer whenever the atom
   * renderer restyles; the values are cached and re-applied after every
   * topology rebuild.
   */
  setAtomRadii(radii: Float32Array): void {
    const n = radii.length;
    if (this.atomRadii.length < n) this.atomRadii = new Float32Array(n);
    this.atomRadii.set(radii);
    this.nAtomRadii = n;
    if (this.writeAtomRadiiToTexData()) {
      this.positionTex.needsUpdate = true;
    }
  }

  /**
   * Global multiplier the shader applies to those radii, matching the atom
   * impostor's own scale uniform. 0 means the atoms draw nothing, which turns
   * the trim off so sticks stay whole. O(1), so the atom mesh's O(1) scale /
   * opacity updates stay O(1) here too.
   */
  setAtomRadiusScale(scale: number): void {
    this.bondMaterial.uniforms.uAtomRadiusScale.value = scale;
  }

  /** Copy the mirrored radii into the texture's alpha channel. */
  private writeAtomRadiiToTexData(): boolean {
    const limit = Math.min(this.nAtoms, this.nAtomRadii);
    if (limit === 0) return false;
    const data = this.positionTexData;
    for (let i = 0; i < limit; i++) {
      data[i * 4 + 3] = this.atomRadii[i];
    }
    return true;
  }

  /**
   * (Re)allocate all instance attributes and register them with the
   * geometry. Disposes any previously-held attributes first so their GL
   * buffers are released — this is the only path that should churn GPU
   * memory, and it only runs at construction and when resize() reallocates
   * the typed arrays.
   */
  private registerAttributes(): void {
    this.disposeAttributes();

    this.atomAAttr = new THREE.InstancedBufferAttribute(this.atomABuf, 1);
    this.atomBAttr = new THREE.InstancedBufferAttribute(this.atomBBuf, 1);
    this.offsetXAttr = new THREE.InstancedBufferAttribute(this.offsetXBuf, 1);
    this.offsetYAttr = new THREE.InstancedBufferAttribute(this.offsetYBuf, 1);
    this.colorAAttr = new THREE.InstancedBufferAttribute(this.colorABuf, COLOR_STRIDE, true);
    this.colorBAttr = new THREE.InstancedBufferAttribute(this.colorBBuf, COLOR_STRIDE, true);
    this.radiusAttr = new THREE.InstancedBufferAttribute(this.radiusBuf, 1);
    this.dashedAttr = new THREE.InstancedBufferAttribute(this.dashedBuf, 1);
    this.opacityAttr = new THREE.InstancedBufferAttribute(this.opacityBuf, 1);

    this.geo.setAttribute("instanceAtomA", this.atomAAttr);
    this.geo.setAttribute("instanceAtomB", this.atomBAttr);
    this.geo.setAttribute("instanceOffsetX", this.offsetXAttr);
    this.geo.setAttribute("instanceOffsetY", this.offsetYAttr);
    this.geo.setAttribute("instanceColorA", this.colorAAttr);
    this.geo.setAttribute("instanceColorB", this.colorBAttr);
    this.geo.setAttribute("instanceRadius", this.radiusAttr);
    this.geo.setAttribute("instanceDashed", this.dashedAttr);
    this.geo.setAttribute("instanceBondOpacity", this.opacityAttr);
  }

  private disposeAttributes(): void {
    // Three.js' WebGLAttributes registers a `dispose` listener on each
    // BufferAttribute and frees the GL buffer when the event fires.
    // BufferAttribute extends EventDispatcher at runtime but @types/three
    // 0.183 omits it, so we cast to a minimal disposable shape. Without
    // this, swapping attributes via setAttribute leaks the previous GL
    // buffers — fatal under per-frame VDW bond recalculation.
    type Disposable = {
      dispose?: () => void;
      dispatchEvent?: (e: { type: string }) => void;
    };
    const dispose = (a: THREE.InstancedBufferAttribute | undefined) => {
      if (!a) return;
      const d = a as unknown as Disposable;
      if (typeof d.dispose === "function") d.dispose();
      else d.dispatchEvent?.({ type: "dispose" });
    };
    dispose(this.atomAAttr);
    dispose(this.atomBAttr);
    dispose(this.offsetXAttr);
    dispose(this.offsetYAttr);
    dispose(this.colorAAttr);
    dispose(this.colorBAttr);
    dispose(this.radiusAttr);
    dispose(this.dashedAttr);
    dispose(this.opacityAttr);
  }

  /** Re-upload how the first `count` instances are drawn, apart from atoms, color and radius. */
  private markStyleDirty(count: number): void {
    markInstancesDirty(this.offsetXAttr, count);
    markInstancesDirty(this.offsetYAttr, count);
    markInstancesDirty(this.dashedAttr, count);
    markInstancesDirty(this.opacityAttr, count);
  }

  /** Reallocate every instance buffer to `capacity` visual bonds, keeping the data that fits. */
  private resize(capacity: number): void {
    resetInstanceLimit(this.geo);
    this.capacity = capacity;

    this.atomABuf = resizeTypedArray(this.atomABuf, capacity);
    this.atomBBuf = resizeTypedArray(this.atomBBuf, capacity);
    this.offsetXBuf = resizeTypedArray(this.offsetXBuf, capacity);
    this.offsetYBuf = resizeTypedArray(this.offsetYBuf, capacity);
    this.colorABuf = resizeTypedArray(this.colorABuf, capacity * COLOR_STRIDE);
    this.colorBBuf = resizeTypedArray(this.colorBBuf, capacity * COLOR_STRIDE);
    this.radiusBuf = resizeTypedArray(this.radiusBuf, capacity);
    this.baseRadiusBuf = resizeTypedArray(this.baseRadiusBuf, capacity);
    this.dashedBuf = resizeTypedArray(this.dashedBuf, capacity);
    this.opacityBuf = resizeTypedArray(this.opacityBuf, capacity, 1.0);
    this.logicalBondIdx = resizeTypedArray(this.logicalBondIdx, capacity);

    this.registerAttributes();
  }

  /** Set global bond opacity. */
  setOpacity(opacity: number): void {
    this.bondMaterial.uniforms.uOpacity.value = opacity;
    this.bondMaterial.transparent = opacity < 1;
    this.bondMaterial.depthWrite = opacity >= 1;
    this.bondMaterial.needsUpdate = true;
  }

  /**
   * Apply per-bond opacity overrides (one value per logical bond).
   * Maps logical bond opacities to visual instances and activates per-bond mode.
   */
  setBondOpacityOverrides(logicalOpacities: Float32Array): void {
    const count = this.geo.instanceCount;
    for (let v = 0; v < count; v++) {
      const li = this.logicalBondIdx[v];
      this.opacityBuf[v] = logicalOpacities[li] ?? 1.0;
    }
    markInstancesDirty(this.opacityAttr, count);
    this.bondMaterial.uniforms.uUsePerBondOverrides.value = 1;
    this.bondMaterial.transparent = true;
    this.bondMaterial.depthWrite = false;
    this.bondMaterial.needsUpdate = true;
  }

  /** Clear per-bond opacity overrides, reverting to global opacity mode. */
  clearBondOpacityOverrides(): void {
    const count = this.geo.instanceCount;
    this.opacityBuf.fill(1.0, 0, count);
    markInstancesDirty(this.opacityAttr, count);
    this.bondMaterial.uniforms.uUsePerBondOverrides.value = 0;
    this.bondMaterial.needsUpdate = true;
  }

  /** Set bond radius scale multiplier (O(1) via shader uniform). */
  setScale(scale: number, _snapshot?: Snapshot): void {
    this.bondMaterial.uniforms.uBondScaleMultiplier.value = scale;
  }

  dispose(): void {
    this.geo.dispose();
    this.bondMaterial.dispose();
    this.positionTex.dispose();
  }
}
