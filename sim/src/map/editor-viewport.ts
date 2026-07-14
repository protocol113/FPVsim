import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import type { CourseItem } from './course';
import { itemQuaternion } from './course-transform';
import type { EditorTransformUpdate } from './editor-state';
import { DEFAULT_TERRAIN, terrainConformedY, TerrainField, type TerrainSettings } from './terrain';

export type EditorTransformMode = 'translate' | 'rotate' | 'scale';

/** World-space pointer sample handed to the snap builder (THREE-free shape). */
export interface BuildPick {
  ray: { origin: [number, number, number]; dir: [number, number, number] };
  ground: { x: number; y: number; z: number } | null;
  /** Raw client pixels, for pointer-noise guards on the editor side. */
  client: [number, number];
}

export interface BuildGhostView {
  start: [number, number, number];
  end: [number, number, number];
  radius: number;
  ok: boolean;
  irl: boolean;
  matched?: boolean;
}

export interface BuildSocketView {
  socketId: string;
  pos: [number, number, number];
  kind: 'end' | 'mid' | 'corner';
}

export interface EditorViewportCallbacks {
  select(index: number, additive: boolean): void;
  /** A derived snap-structure item was clicked in normal mode (route authoring). */
  selectSnap(id: string): void;
  place(x: number, z: number): void;
  transform(updates: readonly EditorTransformUpdate[]): void;
  buildHover(pick: BuildPick): void;
  buildAction(pick: BuildPick, modifiers: { delete: boolean; secondary: boolean }): void;
}

/** Three.js authoring viewport. Preview geometry is built from collider specs. */
export class TrackEditorViewport {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(55, 1, 0.05, 2500);
  private readonly orbit: OrbitControls;
  private readonly transform: TransformControls;
  private readonly content = new THREE.Group();
  private readonly dropPreview = new THREE.Group();
  private readonly buildContent = new THREE.Group();
  private readonly buildSockets = new THREE.Group();
  private readonly buildGhost: THREE.Mesh;
  private readonly socketMeshes = new Map<string, THREE.Mesh>();
  private faceHighlight: THREE.Mesh | null = null;
  private buildMode = false;
  private lastHoverX = -Infinity;
  private lastHoverY = -Infinity;
  private savedView: { target: THREE.Vector3; position: THREE.Vector3 } | null = null;
  private readonly selectionPivot = new THREE.Group();
  private dropPreviewShapeKey = '';
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly grid: THREE.GridHelper;
  private readonly terrainMesh: THREE.Mesh;
  private terrain = new TerrainField(DEFAULT_TERRAIN);
  private readonly itemGroups: THREE.Group[] = [];
  private placing = false;
  private transformMode: EditorTransformMode = 'translate';
  private activeIndices: number[] = [];
  private readonly transformStartSizes = new Map<number, number>();
  private gizmoDragging = false;
  private frame = 0;
  private active = false;
  private resizeObserver: ResizeObserver;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: EditorViewportCallbacks,
    terrainSettings: TerrainSettings = DEFAULT_TERRAIN,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x10251b, 1);
    this.scene.add(this.content);
    this.scene.add(this.dropPreview);
    this.scene.add(this.buildContent);
    this.scene.add(this.buildSockets);
    this.buildGhost = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 1, 12),
      new THREE.MeshBasicMaterial({ color: 0x6cecff, transparent: true, opacity: 0.55, depthWrite: false }),
    );
    this.buildGhost.visible = false;
    this.scene.add(this.buildGhost);
    this.scene.add(new THREE.HemisphereLight(0xddeeff, 0x31452f, 2.2));
    this.grid = new THREE.GridHelper(1200, 120, 0x58796a, 0x294738);
    this.grid.position.y = 0.012;
    this.scene.add(this.grid);
    this.terrainMesh = new THREE.Mesh();
    this.terrainMesh.receiveShadow = false;
    this.scene.add(this.terrainMesh);
    this.setTerrain(terrainSettings);
    this.camera.position.set(110, 125, 120);
    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.maxPolarAngle = Math.PI / 2 - 0.02;
    this.orbit.target.set(60, 0, -25);
    this.transform = new TransformControls(this.camera, canvas);
    this.transform.setSpace('world');
    this.transform.setTranslationSnap(0.1);
    this.transform.setRotationSnap(THREE.MathUtils.degToRad(5));
    this.transform.addEventListener('dragging-changed', (event) => {
      this.gizmoDragging = Boolean(event.value);
      this.orbit.enabled = !this.gizmoDragging;
    });
    this.transform.addEventListener('mouseUp', () => this.commitTransform());
    this.transform.addEventListener('objectChange', () => {
      if (this.transformMode !== 'scale' || !this.transform.object) return;
      const scale = this.transform.object.scale;
      scale.setScalar(Math.max(0.05, (scale.x + scale.y + scale.z) / 3));
    });
    this.scene.add(this.transform.getHelper());
    canvas.addEventListener('pointerdown', (event) => this.pointerDown(event));
    canvas.addEventListener('pointermove', (event) => {
      if (!this.buildMode || this.gizmoDragging) return;
      // Ignore sub-3px jitter so keyboard aiming isn't stolen back by noise.
      if (Math.hypot(event.clientX - this.lastHoverX, event.clientY - this.lastHoverY) < 3) return;
      this.lastHoverX = event.clientX;
      this.lastHoverY = event.clientY;
      this.callbacks.buildHover(this.buildPick(event));
    });
    canvas.addEventListener('contextmenu', (event) => {
      if (!this.buildMode) return;
      event.preventDefault();
      this.callbacks.buildAction(this.buildPick(event), { delete: false, secondary: true });
    });
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
  }

  setActive(value: boolean): void {
    if (value === this.active) return;
    this.active = value;
    if (value) { this.resize(); this.animate(); }
    else { cancelAnimationFrame(this.frame); this.frame = 0; }
  }
  setPlacing(value: boolean): void {
    this.placing = value;
    this.transform.enabled = !value;
    if (value) this.transform.detach();
  }
  setMode(mode: EditorTransformMode): void { this.transformMode = mode; this.transform.setMode(mode); }

  setBuildMode(on: boolean): void {
    this.buildMode = on;
    if (on) {
      this.transform.detach();
      this.transform.enabled = false;
      this.placing = false;
      // Build view: remember the track-scale camera so leaving build mode
      // puts the author right back where they were.
      this.savedView = {
        target: this.orbit.target.clone(),
        position: this.camera.position.clone(),
      };
    } else {
      this.transform.enabled = true;
      this.updateBuildGhost(null);
      this.renderBuildSockets([]);
      this.updateFaceHighlight(null, false);
      if (this.savedView) {
        this.orbit.target.copy(this.savedView.target);
        this.camera.position.copy(this.savedView.position);
        this.orbit.update();
        this.savedView = null;
      }
    }
  }

  /**
   * Close-in build framing: orbit target moves onto the structure so a drag
   * (or Q/E) spins AROUND the piece; the camera keeps its current viewing
   * direction and dollies to a working distance scaled by the piece size.
   */
  focusBuild(center: readonly [number, number, number], radius: number): void {
    const target = new THREE.Vector3(...center);
    const direction = this.camera.position.clone().sub(this.orbit.target);
    if (direction.lengthSq() < 1e-6) direction.set(1, 0.8, 1);
    direction.normalize();
    const distance = Math.min(14, Math.max(2.5, radius * 2.6));
    this.orbit.target.copy(target);
    this.camera.position.copy(target.clone().add(direction.multiplyScalar(distance)));
    // keep the camera meaningfully above the deck so the piece reads in 3D
    this.camera.position.y = Math.max(this.camera.position.y, target.y + distance * 0.35);
    this.orbit.update();
  }

  /** Spin the camera about the orbit target's vertical axis (Q/E keys). */
  spinAboutTarget(deltaRad: number): void {
    const offset = this.camera.position.clone().sub(this.orbit.target);
    const sin = Math.sin(deltaRad), cos = Math.cos(deltaRad);
    const x = offset.x * cos - offset.z * sin;
    const z = offset.x * sin + offset.z * cos;
    offset.x = x; offset.z = z;
    this.camera.position.copy(this.orbit.target.clone().add(offset));
    this.orbit.update();
  }

  /** Rebuild the derived-structure preview (cylinders/hubs from colliders). */
  renderBuildItems(items: readonly CourseItem[]): void {
    for (const child of [...this.buildContent.children]) {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (Array.isArray(child.material) ? child.material : [child.material]).forEach((m) => m.dispose());
      }
      this.buildContent.remove(child);
    }
    for (const item of items) {
      const group = new THREE.Group();
      group.position.set(item.position[0], terrainConformedY(item.position, this.terrain), item.position[2]);
      group.quaternion.set(...itemQuaternion(item));
      group.userData.snapId = item.id;
      const color = item.id?.startsWith('snap_fab_') ? 0xe8622a // fabric = gate orange
        : item.id?.startsWith('snap_fit_') ? 0x9aa7b0 : 0xe8e4da; // fittings darker than pipe white
      if (item.phantom && item.aperture) {
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(item.aperture.width, item.aperture.height, 0.01),
          new THREE.MeshBasicMaterial({
            color: 0x56e37b, transparent: true, opacity: 0.34,
            depthTest: false, depthWrite: false,
          }),
        );
        mesh.position.set(...item.aperture.center);
        mesh.renderOrder = 2;
        mesh.userData.snapId = item.id;
        group.add(mesh);
      } else {
        for (const spec of item.colliders) {
          const geometry = spec.kind === 'box'
            ? new THREE.BoxGeometry(...spec.size)
            : new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 10);
          const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ color }));
          mesh.position.set(...spec.center);
          mesh.userData.snapId = item.id;
          group.add(mesh);
        }
      }
      this.buildContent.add(group);
    }
  }

  /** Open-socket markers (rebuild on structure change, recolor on hover). */
  renderBuildSockets(sockets: readonly BuildSocketView[]): void {
    for (const child of [...this.buildSockets.children]) {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (Array.isArray(child.material) ? child.material : [child.material]).forEach((m) => m.dispose());
      }
      this.buildSockets.remove(child);
    }
    this.socketMeshes.clear();
    for (const socket of sockets) {
      const base = socket.kind === 'end' ? 0xffc65c : socket.kind === 'corner' ? 0x6cecff : 0x8fb7d1;
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(socket.kind === 'end' ? 0.06 : socket.kind === 'corner' ? 0.075 : 0.045, 10, 8),
        new THREE.MeshBasicMaterial({ color: base, depthWrite: false, transparent: true, opacity: 0.85 }),
      );
      mesh.position.set(...socket.pos);
      mesh.renderOrder = 5;
      mesh.userData.baseColor = base;
      this.buildSockets.add(mesh);
      this.socketMeshes.set(socket.socketId, mesh);
    }
  }

  /** Recolor/scale hovered + anchored markers without rebuilding geometry. */
  highlightSockets(ids: readonly string[]): void {
    for (const [id, mesh] of this.socketMeshes) {
      const on = ids.includes(id);
      (mesh.material as THREE.MeshBasicMaterial).color.setHex(on ? 0x35d84a : mesh.userData.baseColor as number);
      mesh.scale.setScalar(on ? 1.6 : 1);
    }
  }

  /** Translucent fill over the frame cycle under the pointer (F = fabric). */
  updateFaceHighlight(polygon: readonly [number, number, number][] | null, hasFabric: boolean): void {
    if (this.faceHighlight) {
      this.faceHighlight.geometry.dispose();
      (this.faceHighlight.material as THREE.Material).dispose();
      this.scene.remove(this.faceHighlight);
      this.faceHighlight = null;
    }
    if (!polygon || polygon.length < 3) return;
    const centroid = polygon.reduce<[number, number, number]>(
      (acc, p) => [acc[0] + p[0] / polygon.length, acc[1] + p[1] / polygon.length, acc[2] + p[2] / polygon.length],
      [0, 0, 0]);
    const positions: number[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i], b = polygon[(i + 1) % polygon.length];
      positions.push(...centroid, ...a, ...b);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.faceHighlight = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      color: hasFabric ? 0xe8433a : 0x6cecff, transparent: true, opacity: 0.22,
      side: THREE.DoubleSide, depthWrite: false,
    }));
    this.faceHighlight.renderOrder = 4;
    this.scene.add(this.faceHighlight);
  }

  /** Translucent commit preview: green = matched length, cyan = fitting, amber = free angle. */
  updateBuildGhost(ghost: BuildGhostView | null): void {
    if (!ghost) { this.buildGhost.visible = false; return; }
    const start = new THREE.Vector3(...ghost.start);
    const end = new THREE.Vector3(...ghost.end);
    const dir = end.clone().sub(start);
    const length = Math.max(0.01, dir.length());
    this.buildGhost.position.copy(start.clone().add(end).multiplyScalar(0.5));
    this.buildGhost.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    this.buildGhost.scale.set(Math.max(0.012, ghost.radius) * 2.2, length, Math.max(0.012, ghost.radius) * 2.2);
    (this.buildGhost.material as THREE.MeshBasicMaterial).color.setHex(
      !ghost.ok ? 0xe8433a : ghost.matched ? 0x56e37b : ghost.irl ? 0x6cecff : 0xffc65c,
    );
    this.buildGhost.visible = true;
  }

  private buildPick(event: PointerEvent | MouseEvent): BuildPick {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const { origin, direction } = this.raycaster.ray;
    const hit = this.raycaster.intersectObject(this.terrainMesh, false)[0];
    return {
      ray: { origin: [origin.x, origin.y, origin.z], dir: [direction.x, direction.y, direction.z] },
      ground: hit ? { x: hit.point.x, y: hit.point.y, z: hit.point.z } : null,
      client: [event.clientX, event.clientY],
    };
  }
  setTerrain(settings: TerrainSettings): void {
    this.terrain = new TerrainField(settings);
    this.terrainMesh.geometry?.dispose();
    const oldMaterials = this.terrainMesh.material
      ? (Array.isArray(this.terrainMesh.material) ? this.terrainMesh.material : [this.terrainMesh.material]) : [];
    oldMaterials.forEach((material) => material.dispose());
    const segments = this.terrain.resolution - 1;
    const geometry = new THREE.PlaneGeometry(this.terrain.size, this.terrain.size, segments, segments);
    geometry.rotateX(-Math.PI / 2);
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < position.count; i++) {
      position.setY(i, this.terrain.heightAtWorld(position.getX(i), position.getZ(i)) - 0.01);
    }
    position.needsUpdate = true;
    geometry.computeVertexNormals();
    const color = { grass: 0x244c30, 'dry-grass': 0x665c32, rock: 0x41484c, sand: 0x776642 }[settings.theme];
    this.terrainMesh.geometry = geometry;
    // Push the editor ground back in depth so floor-level slabs/decals win the
    // depth test instead of z-fighting it (mirrors the flight renderer).
    this.terrainMesh.material = new THREE.MeshLambertMaterial({
      color, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2,
    });
    this.grid.visible = this.terrain.isFlat;
  }
  setSnap(increment: number): void {
    this.transform.setTranslationSnap(increment || null);
    this.transform.setRotationSnap(increment ? THREE.MathUtils.degToRad(5) : null);
    this.transform.setScaleSnap(increment || null);
  }

  groundPointAtClient(clientX: number, clientY: number): { x: number; z: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0
      || clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
    this.pointer.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.terrainMesh, false)[0];
    return hit ? { x: hit.point.x, z: hit.point.z } : null;
  }

  /** Translucent preview is built from the exact serialized collider primitives. */
  previewPlacement(item: CourseItem): void {
    const shapeKey = JSON.stringify(item.colliders);
    if (shapeKey !== this.dropPreviewShapeKey) {
      this.clearDropPreview();
      this.dropPreviewShapeKey = shapeKey;
      for (const spec of item.colliders) {
        const geometry = spec.kind === 'box'
          ? new THREE.BoxGeometry(...spec.size)
          : new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 14);
        const material = new THREE.MeshBasicMaterial({
          color: 0x6cecff, transparent: true, opacity: 0.48, depthWrite: false,
        });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.set(...spec.center);
        this.dropPreview.add(mesh);
      }
    }
    this.dropPreview.position.set(
      item.position[0], terrainConformedY(item.position, this.terrain), item.position[2],
    );
    this.dropPreview.quaternion.set(...itemQuaternion(item));
    this.dropPreview.visible = true;
  }

  clearDropPreview(): void {
    for (const child of [...this.dropPreview.children]) {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.forEach((material) => material.dispose());
      }
      this.dropPreview.remove(child);
    }
    this.dropPreview.visible = false;
    this.dropPreviewShapeKey = '';
    this.dropPreview.position.set(0, 0, 0);
    this.dropPreview.quaternion.identity();
  }

  sync(
    course: readonly CourseItem[], selected: ReadonlySet<number>, primary: number,
    routeOrder: ReadonlyMap<string, number> = new Map(),
  ): void {
    this.transform.detach();
    for (const child of [...this.content.children]) {
      child.traverse((node) => {
        if (!(node instanceof THREE.Mesh) && !(node instanceof THREE.Sprite) && !(node instanceof THREE.Line)) return;
        if (node instanceof THREE.Mesh || node instanceof THREE.Line) node.geometry.dispose();
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        materials.forEach((material) => {
          if (material instanceof THREE.SpriteMaterial) material.map?.dispose();
          material.dispose();
        });
      });
      this.content.remove(child);
    }
    this.selectionPivot.clear();
    this.selectionPivot.position.set(0, 0, 0);
    this.selectionPivot.quaternion.identity();
    this.selectionPivot.scale.set(1, 1, 1);
    this.itemGroups.length = 0;
    course.forEach((item, index) => {
      const group = new THREE.Group();
      group.position.set(item.position[0], terrainConformedY(item.position, this.terrain), item.position[2]);
      group.quaternion.set(...itemQuaternion(item));
      group.userData.index = index;
      const routeIndex = item.id ? routeOrder.get(item.id) : undefined;
      const color = selected.has(index) ? 0xfff36b
        : routeIndex === 0 ? 0x49e6ff : routeIndex !== undefined ? 0xff9f43
        : item.type === 'gate' ? 0xff7133 : item.type === 'flag' ? 0xf3f4f5
          : item.type === 'wall' ? 0x42a5d9 : item.type === 'hurdle' ? 0x9ed85d : 0xd8a85c;
      if (item.phantom) {
        // Invisible VelociDrone direction checkpoint: pipe frame + a green
        // (entry) / red (exit) translucent panel. Editor-only; flight never
        // draws or collides it. Local forward is -Z, so the pilot approaches
        // from +Z (green) and exits toward -Z (red).
        const ap = item.aperture ?? { width: item.size, height: item.size, center: [0, item.size / 2, 0] as const };
        const [cx, cy] = ap.center;
        const w = ap.width, h = ap.height, t = 0.08;
        const frameColor = selected.has(index) ? 0xfff36b : 0x9fb6c6;
        for (const [ex, ey, sw, sh] of [
          [cx, cy + h / 2, w + t, t], [cx, cy - h / 2, w + t, t],
          [cx - w / 2, cy, t, h + t], [cx + w / 2, cy, t, h + t],
        ] as const) {
          const bar = new THREE.Mesh(new THREE.BoxGeometry(sw, sh, t), new THREE.MeshBasicMaterial({ color: frameColor }));
          bar.position.set(ex, ey, 0);
          bar.userData.index = index;
          group.add(bar);
        }
        const panel = (faceColor: number, faceSide: THREE.Side): THREE.Mesh => {
          const mesh = new THREE.Mesh(
            new THREE.PlaneGeometry(w, h),
            new THREE.MeshBasicMaterial({ color: faceColor, transparent: true, opacity: 0.26, side: faceSide, depthWrite: false }),
          );
          mesh.position.set(cx, cy, 0);
          mesh.userData.index = index;
          return mesh;
        };
        group.add(panel(0x35d84a, THREE.FrontSide)); // green faces the entry (+Z)
        group.add(panel(0xe8433a, THREE.BackSide)); // red faces the exit (-Z)
      } else {
        for (const spec of item.colliders) {
          const geometry = spec.kind === 'box'
            ? new THREE.BoxGeometry(...spec.size)
            : new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 14);
          const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color }));
          mesh.position.set(...spec.center);
          mesh.userData.index = index;
          group.add(mesh);
        }
      }
      // Editor-only hit target: pilots naturally click the opening, not an
      // 11 cm frame tube. Transparent aperture geometry participates in
      // raycasting but never renders or enters the shared collider document.
      if (item.type === 'gate' || item.type === 'arch') {
        const vertical = item.colliders
          .filter((collider) => collider.kind === 'box' && collider.center[0] !== 0)
          .sort((a, b) => (b.kind === 'box' ? b.size[1] : 0) - (a.kind === 'box' ? a.size[1] : 0))[0];
        const height = item.type === 'gate' ? item.size : vertical?.kind === 'box' ? vertical.size[1] : item.size * 0.72;
        const centerY = item.type === 'gate' && vertical ? vertical.center[1] : height / 2;
        const pick = new THREE.Mesh(
          new THREE.PlaneGeometry(item.size, height),
          new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }),
        );
        pick.position.y = centerY;
        pick.userData.index = index;
        group.add(pick);
      }
      if (routeIndex !== undefined) group.add(this.routeMarker(routeIndex, item));
      this.content.add(group);
      this.itemGroups[index] = group;
    });
    this.activeIndices = [...selected].filter((index) => Boolean(this.itemGroups[index]));
    this.transformStartSizes.clear();
    for (const index of this.activeIndices) this.transformStartSizes.set(index, course[index].size);
    if (this.activeIndices.length > 1) {
      const center = new THREE.Vector3();
      for (const index of this.activeIndices) center.add(this.itemGroups[index].position);
      center.multiplyScalar(1 / this.activeIndices.length);
      this.selectionPivot.position.copy(center);
      this.content.add(this.selectionPivot);
      this.content.updateMatrixWorld(true);
      for (const index of this.activeIndices) this.selectionPivot.attach(this.itemGroups[index]);
      this.transform.attach(this.selectionPivot);
    } else if (primary >= 0 && this.itemGroups[primary]) {
      this.activeIndices = [primary];
      this.transformStartSizes.set(primary, course[primary].size);
      this.transform.attach(this.itemGroups[primary]);
    }
  }

  private routeMarker(order: number, item: CourseItem): THREE.Group {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 96;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = order === 0 ? '#168ba0' : '#b85a12';
    ctx.beginPath(); ctx.arc(48, 48, 38, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 5; ctx.strokeStyle = '#ffffff'; ctx.stroke();
    ctx.fillStyle = '#ffffff'; ctx.font = 'bold 44px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(order === 0 ? 'S' : String(order), 48, 50);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
    const top = item.colliders.reduce((height, collider) => collider.kind === 'box'
      ? Math.max(height, collider.center[1] + collider.size[1] / 2)
      : Math.max(height, collider.center[1] + collider.height / 2), 1);
    sprite.position.set(0, top + 0.8, 0);
    sprite.scale.set(1.4, 1.4, 1.4);
    sprite.renderOrder = 10;
    const marker = new THREE.Group();
    marker.add(sprite);
    // Objects rotate with their authored yaw, so local -Z is the exact
    // forward direction enforced by the worker checkpoint plane.
    marker.add(new THREE.ArrowHelper(
      new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0.22, 0.9),
      Math.max(1.8, Math.min(item.size * 0.65, 4)), order === 0 ? 0x49e6ff : 0xff9f43, 0.55, 0.32,
    ));
    return marker;
  }

  fit(course: readonly CourseItem[]): void {
    if (!course.length) {
      this.orbit.target.set(0, 0, 0);
      this.camera.position.set(35, 45, 35);
      return;
    }
    const box = new THREE.Box3();
    this.itemGroups.forEach((group) => box.expandByObject(group));
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.x, size.z, 20) * 0.62;
    this.orbit.target.copy(center);
    this.camera.position.set(center.x + radius, center.y + radius * 0.9, center.z + radius);
    this.orbit.update();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.orbit.dispose();
    this.transform.dispose();
    this.clearDropPreview();
    this.renderBuildItems([]);
    this.renderBuildSockets([]);
    this.buildGhost.geometry.dispose();
    (this.buildGhost.material as THREE.Material).dispose();
    this.terrainMesh.geometry.dispose();
    const materials = Array.isArray(this.terrainMesh.material) ? this.terrainMesh.material : [this.terrainMesh.material];
    materials.forEach((material) => material.dispose());
    this.renderer.dispose();
  }

  private pointerDown(event: PointerEvent): void {
    if (this.gizmoDragging || event.button !== 0) return;
    if (this.buildMode) {
      this.callbacks.buildAction(this.buildPick(event), { delete: event.shiftKey, secondary: false });
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    if (this.placing) {
      const hit = this.raycaster.intersectObject(this.terrainMesh, false)[0];
      if (hit) this.callbacks.place(hit.point.x, hit.point.z);
      return;
    }
    const hits = this.raycaster.intersectObjects([...this.content.children, ...this.buildContent.children], true);
    const snapId = hits.length ? hits[0].object.userData.snapId as string | undefined : undefined;
    if (snapId) { this.callbacks.selectSnap(snapId); return; }
    const index = hits.length ? Number(hits[0].object.userData.index) : -1;
    this.callbacks.select(Number.isFinite(index) ? index : -1, event.shiftKey);
  }

  private commitTransform(): void {
    if (this.activeIndices.length === 0) return;
    const updates: EditorTransformUpdate[] = [];
    for (const index of this.activeIndices) {
      const group = this.itemGroups[index];
      const startSize = this.transformStartSizes.get(index);
      if (!group || startSize === undefined) continue;
      const position = group.getWorldPosition(new THREE.Vector3());
      const rotation = group.getWorldQuaternion(new THREE.Quaternion()).normalize();
      const scale = group.getWorldScale(new THREE.Vector3());
      const uniformScale = Math.max(0.05, (scale.x + scale.y + scale.z) / 3);
      updates.push({
        index,
        position: [
          position.x,
          position.y - this.terrain.heightAtWorld(position.x, position.z),
          position.z,
        ],
        rotation: [rotation.x, rotation.y, rotation.z, rotation.w],
        size: startSize * uniformScale,
      });
    }
    if (updates.length > 0) this.callbacks.transform(updates);
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private animate = (): void => {
    if (!this.active) return;
    this.frame = requestAnimationFrame(this.animate);
    this.orbit.update();
    this.renderer.render(this.scene, this.camera);
  };
}
