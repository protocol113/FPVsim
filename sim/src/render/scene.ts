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
    const assets = buildCourseAssets(this.renderer.capabilities.getMaxAnisotropy());
    scene.add(...assets.objects);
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
