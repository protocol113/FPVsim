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

    // ground
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(1200, 1200, 1, 1),
      new THREE.MeshLambertMaterial({ color: 0x51733f }),
    );
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    const grid = new THREE.GridHelper(1200, 120, 0x415e32, 0x415e32);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.LineBasicMaterial).opacity = 0.35;
    scene.add(grid);

    // merged static props: gate ring course + pylons + boxes
    const gateMat = new THREE.MeshLambertMaterial({ color: 0xff5a1f });
    const pylonMat = new THREE.MeshLambertMaterial({ color: 0x2277dd });
    const boxMat = new THREE.MeshLambertMaterial({ color: 0x8a8f96 });

    const gateGeo = new THREE.TorusGeometry(2.4, 0.14, 10, 28);
    const course: Array<[number, number, number, number]> = [
      // x(three) z(three) height yawDeg  (a lazy figure-8-ish loop)
      [0, -25, 3, 0],
      [18, -55, 4, -30],
      [40, -80, 6, -60],
      [65, -60, 5, -110],
      [70, -25, 3, -160],
      [45, 0, 5, 160],
      [20, 20, 7, 120],
      [-10, 30, 4, 75],
      [-35, 10, 3, 30],
      [-30, -15, 5, 10],
    ];
    for (const [x, z, h, yawDeg] of course) {
      const gate = new THREE.Mesh(gateGeo, gateMat);
      gate.position.set(x, h, z);
      gate.rotation.y = (yawDeg * Math.PI) / 180;
      scene.add(gate);
      // legs
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, h, 6), gateMat);
      leg.position.set(x, h / 2, z);
      scene.add(leg);
    }

    // pylons + boxes scattered for depth/speed perception
    const rng = (seed: number) => () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const rand = rng(42);
    for (let i = 0; i < 40; i++) {
      const x = (rand() - 0.5) * 500;
      const z = (rand() - 0.5) * 500;
      if (Math.abs(x) < 90 && Math.abs(z) < 90) continue;
      if (rand() > 0.5) {
        const hgt = 4 + rand() * 14;
        const pylon = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.7, hgt, 8), pylonMat);
        pylon.position.set(x, hgt / 2, z);
        this.scene.add(pylon);
      } else {
        const sz = 2 + rand() * 6;
        const box = new THREE.Mesh(new THREE.BoxGeometry(sz, sz, sz), boxMat);
        box.position.set(x, sz / 2, z);
        this.scene.add(box);
      }
    }

    // launch pad
    const pad = new THREE.Mesh(
      new THREE.CircleGeometry(1.5, 24),
      new THREE.MeshLambertMaterial({ color: 0x333a41 }),
    );
    pad.rotation.x = -Math.PI / 2;
    pad.position.y = 0.01;
    scene.add(pad);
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
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
