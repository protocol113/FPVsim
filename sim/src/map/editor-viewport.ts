import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import type { CourseItem } from './course';

export type EditorTransformMode = 'translate' | 'rotate' | 'scale';

export interface EditorViewportCallbacks {
  select(index: number, additive: boolean): void;
  place(x: number, z: number): void;
  transform(index: number, x: number, z: number, yaw: number, scale: number): void;
}

/** Three.js authoring viewport. Preview geometry is built from collider specs. */
export class TrackEditorViewport {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(55, 1, 0.05, 2500);
  private readonly orbit: OrbitControls;
  private readonly transform: TransformControls;
  private readonly content = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly itemGroups: THREE.Group[] = [];
  private placing = false;
  private activeIndex = -1;
  private transformStartSize = 1;
  private gizmoDragging = false;
  private frame = 0;
  private active = false;
  private resizeObserver: ResizeObserver;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly callbacks: EditorViewportCallbacks) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x10251b, 1);
    this.scene.add(this.content);
    this.scene.add(new THREE.HemisphereLight(0xddeeff, 0x31452f, 2.2));
    const grid = new THREE.GridHelper(1200, 120, 0x58796a, 0x294738);
    grid.position.y = 0.002;
    this.scene.add(grid);
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(1200, 1200),
      new THREE.MeshBasicMaterial({ color: 0x173b25, side: THREE.DoubleSide }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.01;
    this.scene.add(floor);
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
    this.scene.add(this.transform.getHelper());
    canvas.addEventListener('pointerdown', (event) => this.pointerDown(event));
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
  setPlacing(value: boolean): void { this.placing = value; }
  setMode(mode: EditorTransformMode): void { this.transform.setMode(mode); }
  setSnap(increment: number): void {
    this.transform.setTranslationSnap(increment || null);
    this.transform.setRotationSnap(increment ? THREE.MathUtils.degToRad(5) : null);
    this.transform.setScaleSnap(increment || null);
  }

  sync(course: readonly CourseItem[], selected: ReadonlySet<number>, primary: number): void {
    this.transform.detach();
    for (const child of [...this.content.children]) {
      child.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) return;
        node.geometry.dispose();
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        materials.forEach((material) => material.dispose());
      });
      this.content.remove(child);
    }
    this.itemGroups.length = 0;
    course.forEach((item, index) => {
      const group = new THREE.Group();
      group.position.set(item.position[0], item.position[1], item.position[2]);
      group.rotation.y = item.yaw;
      group.userData.index = index;
      const color = selected.has(index) ? 0xfff36b
        : item.type === 'gate' ? 0xff7133 : item.type === 'flag' ? 0xf3f4f5
          : item.type === 'wall' ? 0x42a5d9 : item.type === 'hurdle' ? 0x9ed85d : 0xd8a85c;
      for (const spec of item.colliders) {
        const geometry = spec.kind === 'box'
          ? new THREE.BoxGeometry(...spec.size)
          : new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 14);
        const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color }));
        mesh.position.set(...spec.center);
        mesh.userData.index = index;
        group.add(mesh);
      }
      this.content.add(group);
      this.itemGroups[index] = group;
    });
    this.activeIndex = primary;
    if (primary >= 0 && this.itemGroups[primary]) {
      this.transformStartSize = course[primary].size;
      this.transform.attach(this.itemGroups[primary]);
    }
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
    this.orbit.target.copy(center).setY(0);
    this.camera.position.set(center.x + radius, radius * 0.9, center.z + radius);
    this.orbit.update();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.orbit.dispose();
    this.transform.dispose();
    this.renderer.dispose();
  }

  private pointerDown(event: PointerEvent): void {
    if (this.gizmoDragging || event.button !== 0) return;
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    if (this.placing) {
      const point = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.ground, point)) this.callbacks.place(point.x, point.z);
      return;
    }
    const hits = this.raycaster.intersectObjects(this.content.children, true);
    const index = hits.length ? Number(hits[0].object.userData.index) : -1;
    this.callbacks.select(Number.isFinite(index) ? index : -1, event.shiftKey);
  }

  private commitTransform(): void {
    if (this.activeIndex < 0) return;
    const group = this.itemGroups[this.activeIndex];
    if (!group) return;
    const uniformScale = Math.max(0.05, (group.scale.x + group.scale.y + group.scale.z) / 3);
    this.callbacks.transform(this.activeIndex, group.position.x, group.position.z, group.rotation.y, this.transformStartSize * uniformScale);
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
