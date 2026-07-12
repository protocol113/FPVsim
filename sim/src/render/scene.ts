/**
 * Three.js rendering: static gate map + FPV camera driven from the pose SAB.
 *
 * Coordinate change NED → three.js (right-handed, Y up):
 *   three.x = ned.E, three.y = -ned.D (up), three.z = -ned.N
 * (Basis change T: x̂_ned→(0,0,-1), ŷ_ned→(1,0,0), ẑ_ned→(0,-1,0); T is a
 * proper rotation so quaternions transform by conjugation, implemented via
 * matrix round-trip below.)
 */
import * as THREE from 'three';
import { buildCourseAssets } from '../map/assets';

export interface RenderSettings {
  fovDeg: number; // vertical FOV
  cameraTiltDeg: number; // uptilt
  resolutionScale: number;
}

export const defaultRenderSettings: RenderSettings = {
  fovDeg: 100,
  cameraTiltDeg: 25,
  resolutionScale: 0.8,
};

export class SimRenderer {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  settings: RenderSettings;
  private quadPos = new THREE.Vector3();
  private quadQuat = new THREE.Quaternion();
  private tiltQuat = new THREE.Quaternion();
  private nedMatrix = new THREE.Matrix4();
  private threeMatrix = new THREE.Matrix4();
  /** Solid local grass blades fill the near field when the camera is at launch height. */
  private nearGrass: THREE.Mesh;
  // T: columns are the three.js images of the NED basis vectors
  private T = new THREE.Matrix4().set(0, 1, 0, 0, 0, 0, -1, 0, -1, 0, 0, 0, 0, 0, 0, 1);
  private Tinv = this.T.clone().transpose();

  constructor(container: HTMLElement, settings: RenderSettings) {
    this.settings = settings;
    // desynchronized: Chrome's low-latency canvas path — skips 1-2 frames of
    // compositor queueing. Ignored where unsupported.
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      // @ts-expect-error three passes unknown attributes through to getContext
      desynchronized: true,
    });
    this.renderer.setSize(innerWidth, innerHeight);
    this.applyResolutionScale();
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x87b5d8);
    this.scene.fog = new THREE.Fog(0x9fc3dd, 200, 900);

    this.camera = new THREE.PerspectiveCamera(settings.fovDeg, innerWidth / innerHeight, 0.05, 1000);

    this.buildMap();
    this.nearGrass = this.buildNearGrass();
    this.scene.add(this.nearGrass);

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
      this.applyResolutionScale();
    });
  }

  applyResolutionScale(): void {
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * this.settings.resolutionScale);
  }

  applySettings(): void {
    this.camera.fov = this.settings.fovDeg;
    this.camera.updateProjectionMatrix();
    this.applyResolutionScale();
  }

  private buildMap(): void {
    const scene = this.scene;
    scene.add(new THREE.HemisphereLight(0xd8ecff, 0x3e4d33, 1.25));
    const assets = buildCourseAssets(this.renderer.capabilities.getMaxAnisotropy());
    scene.add(...assets.objects);
  }

  /**
   * A flat plane has no visible area when the highly-uptilted camera's bottom
   * ray is above the horizon. Real 8–16 cm grass rises around a camera only
   * 5 cm off the ground, so build a deterministic collar of solid crossed
   * blades. One small draw call, no transparency/overdraw, hidden airborne.
   */
  private buildNearGrass(): THREE.Mesh {
    const positions: number[] = [];
    const colors: number[] = [];
    const color = new THREE.Color();
    const bladeCount = 220;
    const pushTri = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      cx: number, cy: number, cz: number,
      shade: number,
    ): void => {
      positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      color.setHSL(0.27, 0.38, shade);
      for (let i = 0; i < 3; i++) colors.push(color.r, color.g, color.b);
    };
    for (let i = 0; i < bladeCount; i++) {
      // Low-discrepancy polar placement avoids clumps without Math.random.
      const u = (i + 0.5) / bladeCount;
      const angle = i * 2.399963229728653;
      const radius = 0.07 + Math.sqrt(u) * 1.15;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const h = 0.075 + 0.095 * (0.5 + 0.5 * Math.sin(i * 12.9898));
      const w = 0.012 + 0.014 * (0.5 + 0.5 * Math.sin(i * 7.13));
      const shade = 0.24 + 0.09 * (0.5 + 0.5 * Math.sin(i * 5.37));
      const dx = Math.cos(angle + 0.7) * w;
      const dz = Math.sin(angle + 0.7) * w;
      // Two crossed solid triangles per tuft read as grass from any heading.
      pushTri(x - dx, 0, z - dz, x + dx, 0, z + dz, x, h, z, shade);
      pushTri(x - dz, 0, z + dx, x + dz, 0, z - dx, x, h * 0.92, z, shade * 0.92);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.computeVertexNormals();
    const material = new THREE.MeshLambertMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    return mesh;
  }

  /** Update FPV camera from a NED pose (pos NED metres, quat body→NED wxyz). */
  setPoseNED(pos: ArrayLike<number>, quat: ArrayLike<number>): void {
    this.quadPos.set(pos[1], -pos[2], -pos[0]);

    // rotation matrix in NED, conjugated into three coords: M3 = T M T⁻¹
    this.quadQuat.set(quat[1], quat[2], quat[3], quat[0]); // three uses xyzw
    this.nedMatrix.makeRotationFromQuaternion(this.quadQuat);
    this.threeMatrix.multiplyMatrices(this.T, this.nedMatrix).multiply(this.Tinv);
    this.quadQuat.setFromRotationMatrix(this.threeMatrix);

    // camera uptilt about body pitch axis
    this.tiltQuat.setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      (this.settings.cameraTiltDeg * Math.PI) / 180,
    );

    this.camera.position.copy(this.quadPos);
    this.camera.quaternion.copy(this.quadQuat).multiply(this.tiltQuat);
    this.nearGrass.position.set(this.quadPos.x, 0, this.quadPos.z);
    this.nearGrass.visible = this.quadPos.y < 0.32;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
