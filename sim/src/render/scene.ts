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
import { tallGrassGlsl } from '../map/grass';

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
  private cameraOffsetBody = new THREE.Vector3();
  private cameraOffsetWorld = new THREE.Vector3();
  private cameraPos = new THREE.Vector3();
  private tiltQuat = new THREE.Quaternion();
  private nedMatrix = new THREE.Matrix4();
  private threeMatrix = new THREE.Matrix4();
  /** Solid world-anchored wrapping grass fills the near field at launch height. */
  private nearGrass: THREE.Mesh;
  private nearGrassCamera = { value: new THREE.Vector2() };
  private nearGrassAltitude = { value: 0 };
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

  /** Configure FPV camera mount in body-NED coordinates [forward,right,down]. */
  setCameraOffsetBody(offset: ArrayLike<number>): void {
    // Body NED → body three.js: (x,y,z) → (y,-z,-x).
    this.cameraOffsetBody.set(offset[1], -offset[2], -offset[0]);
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
   * blades. They wrap only at the far edge, so world-relative motion remains
   * visible. One small draw call, no transparency/overdraw, hidden airborne.
   */
  private buildNearGrass(): THREE.Mesh {
    const positions: number[] = [];
    const colors: number[] = [];
    const centers: number[] = [];
    const color = new THREE.Color();
    const bladeCount = 520;
    const tileSize = 2.6;
    const pushTri = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      cx: number, cy: number, cz: number,
      shade: number,
    ): void => {
      positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      const centerX = (ax + bx + cx) / 3;
      const centerZ = (az + bz + cz) / 3;
      for (let i = 0; i < 3; i++) centers.push(centerX, centerZ);
      color.setHSL(0.27, 0.38, shade);
      for (let i = 0; i < 3; i++) colors.push(color.r, color.g, color.b);
    };
    for (let i = 0; i < bladeCount; i++) {
      // Low-discrepancy square tile. The vertex shader wraps each whole blade
      // at the far edge, leaving it fixed in world space near the camera.
      const x = (((i * 0.61803398875) % 1) - 0.5) * tileSize;
      const z = (((i * 0.41421356237) % 1) - 0.5) * tileSize;
      const angle = i * 2.399963229728653;
      const h = 0.060 + 0.060 * (0.5 + 0.5 * Math.sin(i * 12.9898));
      const w = 0.004 + 0.006 * (0.5 + 0.5 * Math.sin(i * 7.13));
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
    geometry.setAttribute('bladeCenter', new THREE.Float32BufferAttribute(centers, 2));
    geometry.computeVertexNormals();
    const material = new THREE.MeshLambertMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uGrassCamera = this.nearGrassCamera;
      shader.uniforms.uGrassAltitude = this.nearGrassAltitude;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nattribute vec2 bladeCenter;\nuniform vec2 uGrassCamera;\nuniform float uGrassAltitude;',
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vec2 grassShift = floor((uGrassCamera - bladeCenter) / ${tileSize.toFixed(1)} + 0.5) * ${tileSize.toFixed(1)};
          transformed.xz += grassShift;
          vec2 grassWorldCenter = bladeCenter + grassShift;
          float grassLensClearance = smoothstep(0.20, 0.42, distance(grassWorldCenter, uGrassCamera));
          float grassAltitudeFade = 1.0 - smoothstep(0.65, 1.20, uGrassAltitude);
          float grassPatchHeight = ${tallGrassGlsl('grassWorldCenter')};
          float grassHeightScale = max(1.0, grassPatchHeight / 0.10);
          transformed.y *= grassLensClearance * grassAltitudeFade * grassHeightScale;`,
        );
    };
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

    this.cameraOffsetWorld.copy(this.cameraOffsetBody).applyQuaternion(this.quadQuat);
    this.cameraPos.copy(this.quadPos).add(this.cameraOffsetWorld);
    this.camera.position.copy(this.cameraPos);
    this.camera.quaternion.copy(this.quadQuat).multiply(this.tiltQuat);
    this.nearGrassCamera.value.set(this.cameraPos.x, this.cameraPos.z);
    this.nearGrassAltitude.value = this.cameraPos.y;
    this.nearGrass.visible = this.cameraPos.y < 1.25;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }
}
