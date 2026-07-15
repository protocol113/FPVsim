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
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildCourseAssets, type CourseAssets } from '../map/assets';
import { COURSE, type CourseItem } from '../map/course';
import { tallGrassGlsl } from '../map/grass';
import {
  conformCourseToTerrain, DEFAULT_TERRAIN, TerrainField, type TerrainSettings,
} from '../map/terrain';
import { raceTargetMarkerSpec } from '../race/target-marker';
import { LENS_PROFILES, type LensProfileId } from './lensProfiles';
import { DEFAULT_WIND, sanitizeWindSettings, type WindSettings } from '../physics/wind';
import type { AircraftProfileId } from '../physics/aircraft-components';
import { DEFAULT_RESOLUTION_SCALE, effectivePixelRatio } from './render-quality';

export interface RenderSettings {
  fovDeg: number; // vertical FOV
  cameraTiltDeg: number; // uptilt
  resolutionScale: number;
  fisheyeStrength: number;
  lensProfile: LensProfileId;
  autoQuality: boolean;
  /** Betaflight OSD overlay (drawn by the real osd.c in the FC). */
  osdEnabled: boolean;
}

export const defaultRenderSettings: RenderSettings = {
  fovDeg: 100,
  cameraTiltDeg: 25,
  resolutionScale: DEFAULT_RESOLUTION_SCALE,
  fisheyeStrength: 1,
  lensProfile: 'foxeer-cl1213-8mp',
  autoQuality: true,
  osdEnabled: true,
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
  private lensOverlay: HTMLDivElement;
  private lensCrackGroups: SVGGraphicsElement[] = [];
  private postTarget!: THREE.WebGLRenderTarget;
  private postMaterial!: THREE.ShaderMaterial;
  private osdTexture: THREE.CanvasTexture | null = null;
  private postScene = new THREE.Scene();
  private postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private courseAssets!: CourseAssets;
  private sourceCourse: CourseItem[] = COURSE;
  private terrain = new TerrainField(DEFAULT_TERRAIN);
  private wind: WindSettings = { ...DEFAULT_WIND };
  private nedMatrix = new THREE.Matrix4();
  private threeMatrix = new THREE.Matrix4();
  /** Solid world-anchored wrapping grass fills the near field at launch height. */
  private nearGrass: THREE.Mesh;
  private nearGrassCamera = { value: new THREE.Vector2() };
  private nearGrassAltitude = { value: 0 };
  private remotePilots = new Map<string, THREE.Mesh>();
  private raceTargetMarker = new THREE.Group();
  private raceTargetKey = '';
  private effectiveResolutionScale: number;
  // T: columns are the three.js images of the NED basis vectors
  private T = new THREE.Matrix4().set(0, 1, 0, 0, 0, 0, -1, 0, -1, 0, 0, 0, 0, 0, 0, 1);
  private Tinv = this.T.clone().transpose();

  constructor(container: HTMLElement, settings: RenderSettings) {
    this.settings = settings;
    this.effectiveResolutionScale = settings.resolutionScale;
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
    this.lensOverlay = document.createElement('div');
    this.lensOverlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:6;opacity:0;';
    this.lensOverlay.innerHTML = `
      <svg viewBox="0 0 1000 600" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true" style="position:absolute;inset:0;filter:blur(.55px) drop-shadow(0 0 2px rgba(255,255,255,.22))">
        <defs><radialGradient id="crack-glass"><stop stop-color="rgba(220,250,255,.13)"/><stop offset=".65" stop-color="rgba(120,210,255,.035)"/><stop offset="1" stop-color="rgba(255,110,205,0)"/></radialGradient></defs>
        <g fill="none" stroke="rgba(238,248,255,.78)" stroke-width="1.35">
          <g data-crack-pattern="0"><ellipse rx="145" ry="110" fill="url(#crack-glass)" stroke="none"/><path d="M0 0L-28-42-18-93-64-136M0 0L46-28 113-22 171-67M0 0L21 47 9 112 58 153M0 0L-58 25-126 16-181 55M-28-42L-91-59M21 47L86 79"/><circle r="14"/><circle r="39" stroke-opacity=".45"/></g>
          <g data-crack-pattern="1"><ellipse rx="150" ry="105" fill="url(#crack-glass)" stroke="none"/><path d="M0 0L12-51-22-101 4-160M0 0L61 12 109-17 186 4M0 0L-44 48-32 96-107 143M12-51L75-81 109-128M61 12L96 67 159 91M-44 48L-112 40-170 78"/><path d="M-22-101L-67-123M-32 96L22 139"/><circle r="9"/></g>
          <g data-crack-pattern="2"><ellipse rx="160" ry="95" fill="url(#crack-glass)" stroke="none"/><path d="M0 0L-69-19-132-5-198-37M0 0L-58 43-119 55-176 111M0 0L9-62-22-111 8-172M0 0L62 36 125 24 190 63M-69-19L-96-72M-58 43L-65 98M62 36L87 92"/><path d="M-132-5L-160 28M125 24L159-9"/><circle r="12"/><ellipse rx="57" ry="41" stroke-opacity=".42"/></g>
          <g data-crack-pattern="3"><ellipse rx="135" ry="120" fill="url(#crack-glass)" stroke="none"/><path d="M0 0L-37-50-24-111-79-165M0 0L54-35 121-29 177-91M0 0L51 50 73 118 139 151M0 0L-49 43-111 59-164 119"/><path d="M-37-50Q9-88 54-35M54-35Q86 6 51 50M51 50Q0 87-49 43M-49 43Q-78-5-37-50M-24-111Q62-132 121-29M73 118Q-31 143-111 59" stroke-opacity=".56"/><circle r="7"/><circle r="24"/></g>
        </g>
      </svg>`;
    this.lensCrackGroups = Array.from(
      this.lensOverlay.querySelectorAll<SVGGraphicsElement>('[data-crack-pattern]'),
    );
    container.appendChild(this.lensOverlay);
    this.buildLensPass();

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x87b5d8);
    this.scene.fog = new THREE.Fog(0x9fc3dd, 200, 900);

    this.camera = new THREE.PerspectiveCamera(settings.fovDeg, innerWidth / innerHeight, 0.05, 1000);

    this.buildMap();
    this.raceTargetMarker.visible = false;
    this.scene.add(this.raceTargetMarker);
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
    // Supersample smaller/standard-DPI displays, but never let a large Retina
    // viewport exceed the 4K pixel budget used by the lens and MSAA passes.
    this.renderer.setPixelRatio(effectivePixelRatio(
      innerWidth, innerHeight, devicePixelRatio, this.effectiveResolutionScale,
    ));
    if (this.postTarget) this.resizePostTarget();
  }

  resolutionDescription(): string {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    const effective = Math.round(this.effectiveResolutionScale * 100);
    const requested = Math.round(this.settings.resolutionScale * 100);
    return `${this.settings.autoQuality ? `AUTO ${effective}/${requested}%` : `${requested}%`} · ${size.x}×${size.y}`;
  }

  setAdaptiveResolutionScale(scale: number): void {
    const next = Math.max(0.5, Math.min(this.settings.resolutionScale, scale));
    if (Math.abs(next - this.effectiveResolutionScale) < 0.001) return;
    this.effectiveResolutionScale = next;
    this.applyResolutionScale();
  }

  applySettings(): void {
    this.effectiveResolutionScale = Math.min(this.effectiveResolutionScale, this.settings.resolutionScale);
    this.camera.fov = this.settings.fovDeg;
    this.camera.updateProjectionMatrix();
    this.applyResolutionScale();
    if (this.postMaterial) this.applyLensProfile();
  }

  private buildLensPass(): void {
    this.postTarget = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    // Rendering through an offscreen target bypasses the default framebuffer's
    // antialiasing. WebGL2 multisample resolve restores geometric edge quality
    // before the nonlinear lens warp samples the image.
    this.postTarget.samples = 4;
    this.postMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tScene: { value: this.postTarget.texture },
        uIntrinsics: { value: new THREE.Vector4() },
        uDistortion: { value: new THREE.Vector4() },
        uStretch: { value: 1 },
        uStrength: { value: 1 },
        uTanHalfFov: { value: 1 },
        uAspect: { value: innerWidth / innerHeight },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uCrack: { value: 0 },
        uCrackCenter: { value: new THREE.Vector2(0.5, 0.5) },
        uCrackPattern: { value: 0 },
        uDefocus: { value: 0 },
        uSignalQuality: { value: 1 },
        uSignalTime: { value: 0 },
        tOsd: { value: null },
        uOsdOn: { value: 0 },
      },
      vertexShader: `varying vec2 vUv;
        void main(){vUv=position.xy*.5+.5;gl_Position=vec4(position.xy,0.,1.);}`,
      fragmentShader: `precision highp float;
        varying vec2 vUv;
        uniform sampler2D tScene;
        uniform vec4 uIntrinsics,uDistortion;
        uniform float uStretch,uStrength,uTanHalfFov,uAspect,uCrack,uCrackPattern,uDefocus,uSignalQuality,uSignalTime,uOsdOn;
        uniform vec2 uTexel,uCrackCenter;
        uniform sampler2D tOsd;
        float seg(vec2 p,vec2 a,vec2 b){vec2 pa=p-a,ba=b-a;float h=clamp(dot(pa,ba)/dot(ba,ba),0.,1.);return length(pa-ba*h);}
        vec3 sceneSample(vec2 uv){
          if(uDefocus<.001)return texture2D(tScene,uv).rgb;
          vec2 d=uTexel*(.7+3.5*uDefocus);
          return texture2D(tScene,uv).rgb*.36+(texture2D(tScene,uv+vec2(d.x,0.)).rgb+texture2D(tScene,uv-vec2(d.x,0.)).rgb+texture2D(tScene,uv+vec2(0.,d.y)).rgb+texture2D(tScene,uv-vec2(0.,d.y)).rgb)*.16;
        }
        void main(){
          vec2 sensorUv=vec2((vUv.x-.5)/uStretch+.5,vUv.y);
          vec2 dxy=(sensorUv-uIntrinsics.zw)/uIntrinsics.xy;
          float td=length(dxy),theta=td;
          for(int i=0;i<3;i++){float t2=theta*theta,t4=t2*t2,t6=t4*t2,t8=t4*t4;float f=theta*(1.+uDistortion.x*t2+uDistortion.y*t4+uDistortion.z*t6+uDistortion.w*t8)-td;float df=1.+3.*uDistortion.x*t2+5.*uDistortion.y*t4+7.*uDistortion.z*t6+9.*uDistortion.w*t8;theta-=f/max(abs(df),.08);}
          float scale=td>.00001?tan(clamp(theta,0.,1.5))/td:1.;vec2 pin=dxy*scale;
          vec2 lensUv=vec2(.5+.5*pin.x/(uTanHalfFov*uAspect),.5+.5*pin.y/uTanHalfFov);
          vec2 uv=mix(vUv,lensUv,uStrength);
          vec2 center=uCrackCenter,cp=vUv-center;cp.x*=uAspect;float radius=length(cp);
          float pattern=floor(uCrackPattern+.5);
          float spokeCount=pattern<.5?6.:(pattern<1.5?5.:(pattern<2.5?7.:4.));
          float angle=atan(cp.y,cp.x)+(pattern*.53);
          float spokeDistance=radius*abs(sin(angle*spokeCount*.5));
          float ringDistance=abs(radius-(pattern>2.5?.085:.055));
          float edge=(1.-smoothstep(.0015,.0065,spokeDistance))*(1.-smoothstep(.025,.23,radius));
          edge=max(edge,(1.-smoothstep(.0015,.0055,ringDistance))*(pattern>.5?1.:.38));
          float glass=(1.-smoothstep(.11,.235,radius))*uCrack;
          // Broken lens facets redirect rays in piecewise-constant directions;
          // unlike the old tiny sinusoidal line offset, scenery visibly jumps
          // and magnifies across each shard boundary.
          float sectorWidth=6.2831853/spokeCount;
          float sector=floor((angle+3.14159265)/sectorWidth);
          float facetAngle=sector*sectorWidth+.31+pattern*.19;
          vec2 facetDir=vec2(cos(facetAngle),sin(facetAngle));
          float facetMag=(5.+7.*mod(sector,2.))*uCrack;
          uv=center+(uv-center)*(1.-(.024+.008*mod(pattern,2.))*glass);
          uv+=facetDir*uTexel*facetMag*glass;
          uv=clamp(uv,uTexel,vec2(1.)-uTexel);
          vec3 finalColor;
          if((edge+glass)*uCrack>.01){vec2 ca=facetDir*uTexel*(1.5+5.*uCrack);finalColor.r=sceneSample(uv+ca).r;finalColor.g=sceneSample(uv).g;finalColor.b=sceneSample(uv-ca).b;}
          else finalColor=sceneSample(uv);
          // Betaflight OSD: mixed onto the camera image after the lens (the
          // FC overlays clean video), before analog-link degradation (the
          // OSD rides the same VTX signal, so noise/bursts hit it too).
          if(uOsdOn>.5){
            vec4 osd=texture2D(tOsd,vUv);
            finalColor=mix(finalColor,osd.rgb,osd.a);
          }
          // Optional analog link damage stays in this existing full-screen
          // pass. The uniform branch is exactly bypassed for a clean link.
          if(uSignalQuality<.999){
            float loss=1.-uSignalQuality;
            float severe=loss*loss;
            float line=sin(vUv.y*620.+uSignalTime*31.)*.5+.5;
            float burstWave=sin(vUv.y*43.-uSignalTime*8.)
              +.55*sin(vUv.y*17.+uSignalTime*3.1+1.7)
              +.25*sin(vUv.y*91.-uSignalTime*13.3+.4);
            float burst=smoothstep(1.02,1.55,burstWave)*severe;
            vec2 tearUv=clamp(uv+vec2((line-.5)*uTexel.x*38.*loss*loss,0.),uTexel,vec2(1.)-uTexel);
            finalColor=mix(finalColor,sceneSample(tearUv),loss*.15+severe*.25+burst*.18);
            float noise=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233))+uSignalTime*91.7)*43758.5453)-.5;
            float gray=dot(finalColor,vec3(.299,.587,.114));
            finalColor=mix(finalColor,vec3(gray),loss*.32);
            finalColor+=noise*(.025*loss+.30*loss*severe);
            finalColor*=1.-burst*(.10+.38*loss);
          }
          gl_FragColor=vec4(finalColor,1.);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.postMaterial));
    this.applyLensProfile();
    this.resizePostTarget();
  }

  private applyLensProfile(): void {
    const profile = LENS_PROFILES[this.settings.lensProfile] ?? LENS_PROFILES['foxeer-cl1213-8mp'];
    this.postMaterial.uniforms.uIntrinsics.value.fromArray(profile.intrinsics);
    this.postMaterial.uniforms.uDistortion.value.fromArray(profile.distortion);
    this.postMaterial.uniforms.uStretch.value = profile.horizontalStretch;
    this.postMaterial.uniforms.uStrength.value = this.settings.fisheyeStrength;
    this.postMaterial.uniforms.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(this.settings.fovDeg * 0.5));
    this.postMaterial.uniforms.uAspect.value = innerWidth / innerHeight;
  }

  private resizePostTarget(): void {
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.postTarget.setSize(Math.max(1, size.x), Math.max(1, size.y));
    this.postMaterial.uniforms.uTexel.value.set(1 / Math.max(1, size.x), 1 / Math.max(1, size.y));
  }

  /** Persistent optical damage; blur affects the camera canvas, never the HUD. */
  setCameraDamage(
    crackSeverity: number,
    defocus: number,
    crackUvX = 0.5,
    crackUvY = 0.5,
    crackPattern = 0,
  ): void {
    const crack = Math.max(0, Math.min(1, crackSeverity));
    const focus = Math.max(0, Math.min(1, defocus));
    const x = Number.isFinite(crackUvX) ? Math.max(0.08, Math.min(0.92, crackUvX)) : 0.5;
    const y = Number.isFinite(crackUvY) ? Math.max(0.08, Math.min(0.92, crackUvY)) : 0.5;
    const pattern = Math.abs(Math.round(crackPattern)) % Math.max(1, this.lensCrackGroups.length);
    this.lensOverlay.style.opacity = crack > 0 ? String(0.08 + 0.2 * crack) : '0';
    this.lensCrackGroups.forEach((group, index) => {
      group.style.display = index === pattern ? '' : 'none';
      group.setAttribute(
        'transform',
        `translate(${x * 1000} ${(1 - y) * 600}) rotate(${pattern * 17 - 23}) scale(${0.76 + 0.34 * crack})`,
      );
    });
    this.postMaterial.uniforms.uCrack.value = crack;
    this.postMaterial.uniforms.uCrackCenter.value.set(x, y);
    this.postMaterial.uniforms.uCrackPattern.value = pattern;
    this.postMaterial.uniforms.uDefocus.value = focus;
  }

  setVideoSignal(quality: number, timeS: number): void {
    this.postMaterial.uniforms.uSignalQuality.value = Math.max(0, Math.min(1, quality));
    this.postMaterial.uniforms.uSignalTime.value = timeS;
  }

  /** Attach the Betaflight OSD overlay canvas (render/osd.ts draws it). */
  setOsdCanvas(canvas: HTMLCanvasElement): void {
    this.osdTexture?.dispose();
    this.osdTexture = new THREE.CanvasTexture(canvas);
    this.osdTexture.generateMipmaps = false;
    this.osdTexture.minFilter = THREE.LinearFilter;
    this.osdTexture.magFilter = THREE.LinearFilter;
    this.postMaterial.uniforms.tOsd.value = this.osdTexture;
    this.postMaterial.uniforms.uOsdOn.value = 1;
  }

  /** Call after the OSD canvas repainted so the GPU re-uploads it. */
  osdCanvasUpdated(): void {
    if (this.osdTexture) this.osdTexture.needsUpdate = true;
  }

  setOsdEnabled(on: boolean): void {
    this.postMaterial.uniforms.uOsdOn.value = on && this.osdTexture ? 1 : 0;
  }

  /** Configure FPV camera mount in body-NED coordinates [forward,right,down]. */
  setCameraOffsetBody(offset: ArrayLike<number>): void {
    // Body NED → body three.js: (x,y,z) → (y,-z,-x).
    this.cameraOffsetBody.set(offset[1], -offset[2], -offset[0]);
  }

  private buildMap(): void {
    const scene = this.scene;
    scene.add(new THREE.HemisphereLight(0xd8ecff, 0x3e4d33, 1.25));
    this.courseAssets = buildCourseAssets(
      this.renderer.capabilities.getMaxAnisotropy(),
      conformCourseToTerrain(this.sourceCourse, this.terrain), this.terrain, this.wind,
    );
    scene.add(...this.courseAssets.objects);
  }

  /** Atomically replace visual course geometry after an editor Apply action. */
  setCourse(course: readonly CourseItem[]): void {
    this.sourceCourse = course.map((item) => ({ ...item })) as CourseItem[];
    this.raceTargetKey = '';
    this.rebuildCourseAssets();
  }

  /** Highlight the next authored aperture; presentation only, never physics. */
  setRaceTarget(checkpointId: string | null, index: number, total: number): void {
    const key = checkpointId ? `${checkpointId}:${index}:${total}` : '';
    if (key === this.raceTargetKey) return;
    this.raceTargetKey = key;
    for (const child of [...this.raceTargetMarker.children]) {
      child.traverse((node) => {
        if (!(node instanceof THREE.Mesh || node instanceof THREE.Line)) return;
        node.geometry.dispose();
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        materials.forEach((material) => material.dispose());
      });
      this.raceTargetMarker.remove(child);
    }
    const spec = raceTargetMarkerSpec(
      conformCourseToTerrain(this.sourceCourse, this.terrain), checkpointId,
    );
    if (!spec) { this.raceTargetMarker.visible = false; return; }

    this.raceTargetMarker.position.set(...spec.position);
    this.raceTargetMarker.quaternion.set(...spec.rotation);
    const center = new THREE.Group();
    center.position.set(...spec.center);
    const margin = Math.min(0.5, Math.max(0.18, Math.min(spec.width, spec.height) * 0.12));
    const hw = spec.width / 2 + margin, hh = spec.height / 2 + margin;
    const outline = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-hw, -hh, -0.04), new THREE.Vector3(hw, -hh, -0.04),
        new THREE.Vector3(hw, hh, -0.04), new THREE.Vector3(-hw, hh, -0.04),
      ]),
      new THREE.LineBasicMaterial({ color: 0x39f6ff, transparent: true, opacity: 0.95, depthTest: false }),
    );
    outline.renderOrder = 30;
    center.add(outline);
    const arrow = new THREE.Mesh(
      new THREE.ConeGeometry(Math.min(0.32, spec.width * 0.14), 0.7, 12),
      new THREE.MeshBasicMaterial({ color: 0xffb12b, depthTest: false, depthWrite: false }),
    );
    arrow.rotation.z = Math.PI;
    arrow.position.y = hh + 0.55;
    arrow.renderOrder = 31;
    center.add(arrow);
    this.raceTargetMarker.add(center);
    this.raceTargetMarker.visible = true;
  }

  setTerrain(settings: TerrainSettings): void {
    this.terrain = new TerrainField(settings);
    this.raceTargetKey = '';
    const desert = this.terrain.settings.theme === 'sand';
    const alpine = this.terrain.settings.profile === 'alpine';
    this.scene.background = new THREE.Color(desert ? 0xaec8d2 : alpine ? 0x91b8d5 : 0x87b5d8);
    this.scene.fog = new THREE.Fog(desert ? 0xb7b29b : alpine ? 0x9eb9ca : 0x9fc3dd, 200, 900);
    this.rebuildCourseAssets();
  }

  setWind(settings: WindSettings): void {
    this.wind = sanitizeWindSettings(settings);
    this.rebuildCourseAssets();
  }

  private rebuildCourseAssets(): void {
    for (const object of this.courseAssets.objects) this.scene.remove(object);
    this.courseAssets.dispose();
    const conformed = conformCourseToTerrain(this.sourceCourse, this.terrain);
    this.courseAssets = buildCourseAssets(
      this.renderer.capabilities.getMaxAnisotropy(), conformed, this.terrain, this.wind,
    );
    this.scene.add(...this.courseAssets.objects);
  }

  /**
   * A flat plane has no visible area when the highly-uptilted camera's bottom
   * ray is above the horizon. Real 8–16 cm grass rises around a camera only
   * 5 cm off the ground, so build deterministic solid crossed blades. Three
   * wrapped LOD tiles preserve world-relative optic flow while density,
   * height, and contrast dissolve into the textured horizon. One draw call.
   */
  private buildNearGrass(): THREE.Mesh {
    const positions: number[] = [];
    const colors: number[] = [];
    const centers: number[] = [];
    const tileSizes: number[] = [];
    const lods: number[] = [];
    const color = new THREE.Color();
    const pushTri = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      cx: number, cy: number, cz: number,
      shade: number,
      tileSize: number,
      lod: number,
    ): void => {
      positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
      const centerX = (ax + bx + cx) / 3;
      const centerZ = (az + bz + cz) / 3;
      for (let i = 0; i < 3; i++) {
        centers.push(centerX, centerZ);
        tileSizes.push(tileSize);
        lods.push(lod);
      }
      color.setHSL(0.27, 0.38, shade);
      for (let i = 0; i < 3; i++) colors.push(color.r, color.g, color.b);
    };
    const addTier = (count: number, tileSize: number, lod: number, h0: number, hRange: number, w0: number, wRange: number): void => {
      for (let i = 0; i < count; i++) {
        const seed = i + lod * 1777;
        // Low-discrepancy square tile. Shader wrapping keeps each blade fixed
        // in world space until it recycles beyond its tier's far boundary.
        const x = (((seed * 0.61803398875) % 1) - 0.5) * tileSize;
        const z = (((seed * 0.41421356237) % 1) - 0.5) * tileSize;
        const angle = seed * 2.399963229728653;
        const h = h0 + hRange * (0.5 + 0.5 * Math.sin(seed * 12.9898));
        const w = w0 + wRange * (0.5 + 0.5 * Math.sin(seed * 7.13));
        const shade = 0.24 + 0.09 * (0.5 + 0.5 * Math.sin(seed * 5.37));
        const dx = Math.cos(angle + 0.7) * w;
        const dz = Math.sin(angle + 0.7) * w;
        pushTri(x - dx, 0, z - dz, x + dx, 0, z + dz, x, h, z, shade, tileSize, lod);
        pushTri(x - dz, 0, z + dx, x + dz, 0, z - dx, x, h * 0.92, z, shade * 0.92, tileSize, lod);
      }
    };
    addTier(520, 2.6, 0, 0.060, 0.060, 0.004, 0.006); // dense lens/ground-contact detail
    addTier(900, 30, 1, 0.065, 0.065, 0.007, 0.009); // reduced-density mid field
    addTier(1100, 140, 2, 0.070, 0.070, 0.012, 0.016); // sparse far silhouettes
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setAttribute('bladeCenter', new THREE.Float32BufferAttribute(centers, 2));
    geometry.setAttribute('grassTileSize', new THREE.Float32BufferAttribute(tileSizes, 1));
    geometry.setAttribute('grassLod', new THREE.Float32BufferAttribute(lods, 1));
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
          '#include <common>\nattribute vec2 bladeCenter;\nattribute float grassTileSize;\nattribute float grassLod;\nuniform vec2 uGrassCamera;\nuniform float uGrassAltitude;\nvarying float vGrassDistance;',
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vec2 grassShift = floor((uGrassCamera - bladeCenter) / grassTileSize + 0.5) * grassTileSize;
          transformed.xz += grassShift;
          vec2 grassWorldCenter = bladeCenter + grassShift;
          vGrassDistance = distance(grassWorldCenter, uGrassCamera);
          float grassLensClearance = smoothstep(0.20, 0.42, vGrassDistance);
          float nearRange = 1.0 - smoothstep(1.05, 1.40, vGrassDistance);
          float midRange = smoothstep(0.9, 2.2, vGrassDistance) * (1.0 - smoothstep(18.0, 24.0, vGrassDistance));
          float farRange = smoothstep(15.0, 28.0, vGrassDistance) * (1.0 - smoothstep(90.0, 120.0, vGrassDistance));
          float rangeFade = grassLod < 0.5 ? nearRange : (grassLod < 1.5 ? midRange : farRange);
          float nearAltitudeFade = 1.0 - smoothstep(0.65, 1.20, uGrassAltitude);
          float altitudeFade = grassLod < 0.5 ? nearAltitudeFade : 1.0;
          float grassPatchHeight = ${tallGrassGlsl('grassWorldCenter')};
          float grassHeightScale = max(1.0, grassPatchHeight / 0.10);
          transformed.y *= grassLensClearance * altitudeFade * rangeFade * grassHeightScale;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vGrassDistance;')
        .replace(
          'vec4 diffuseColor = vec4( diffuse, opacity );',
          `vec4 diffuseColor = vec4(diffuse, opacity);
          // Distance-density/blur approximation: progressively remove blade
          // contrast into the mip-filtered ground color before the far fade.
          float grassBlur = smoothstep(22.0, 115.0, vGrassDistance);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.255, 0.390, 0.205), grassBlur * 0.88);`,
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
    const terrainHeight = this.terrain.heightAtWorld(this.cameraPos.x, this.cameraPos.z);
    this.nearGrassAltitude.value = this.cameraPos.y - terrainHeight;
    this.nearGrass.visible = this.terrain.settings.profile === 'flat'
      && (this.terrain.settings.theme === 'grass' || this.terrain.settings.theme === 'dry-grass')
      && this.cameraPos.y - terrainHeight < 100;
  }

  /** Presentation-only remote aircraft. Never participates in local collision/physics. */
  setRemotePilotPose(
    id: string, pos: ArrayLike<number>, quat: ArrayLike<number>,
    aircraft: AircraftProfileId, stale = false, opacity = 0.9,
  ): void {
    let mesh = this.remotePilots.get(id);
    if (!mesh) {
      mesh = this.buildRemoteAircraft(id, aircraft);
      this.remotePilots.set(id, mesh);
      this.scene.add(mesh);
    }
    mesh.position.set(pos[1], -pos[2], -pos[0]);
    const nedQuat = new THREE.Quaternion(quat[1], quat[2], quat[3], quat[0]);
    const nedMatrix = new THREE.Matrix4().makeRotationFromQuaternion(nedQuat);
    const threeMatrix = new THREE.Matrix4().multiplyMatrices(this.T, nedMatrix).multiply(this.Tinv);
    mesh.quaternion.setFromRotationMatrix(threeMatrix);
    const material = mesh.material as THREE.MeshBasicMaterial;
    material.opacity = stale ? Math.min(0.35, opacity) : opacity;
    material.depthWrite = opacity >= 0.5;
  }

  removeRemotePilot(id: string): void {
    const mesh = this.remotePilots.get(id);
    if (!mesh) return;
    this.scene.remove(mesh);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    this.remotePilots.delete(id);
  }

  private buildRemoteAircraft(
    id: string, aircraft: AircraftProfileId,
  ): THREE.Mesh {
    const span = aircraft === 'aer-elite-11' ? 0.58 : aircraft === 'multigp-pro-7' ? 0.39 : 0.23;
    const thickness = span * 0.055;
    const geometries: THREE.BufferGeometry[] = [];
    for (const yaw of [Math.PI / 4, -Math.PI / 4]) {
      const arm = new THREE.BoxGeometry(span, thickness, thickness);
      arm.rotateY(yaw);
      geometries.push(arm);
    }
    geometries.push(new THREE.BoxGeometry(span * 0.24, thickness * 2.5, span * 0.32));
    const motorRadius = span * 0.055;
    const motorOffset = span * 0.355;
    for (const x of [-motorOffset, motorOffset]) for (const z of [-motorOffset, motorOffset]) {
      const motor = new THREE.CylinderGeometry(motorRadius, motorRadius, thickness * 1.7, 8);
      motor.translate(x, 0, z);
      geometries.push(motor);
      const prop = new THREE.CylinderGeometry(span * 0.18, span * 0.18, thickness * 0.08, 16);
      prop.translate(x, thickness, z);
      geometries.push(prop);
    }
    const geometry = mergeGeometries(geometries, false)!;
    for (const part of geometries) part.dispose();
    let hash = 0;
    for (const char of id) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
    const color = new THREE.Color().setHSL(((hash >>> 0) % 360) / 360, 0.82, 0.58);
    const material = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: true });
    return new THREE.Mesh(geometry, material);
  }

  render(): void {
    this.renderer.setRenderTarget(this.postTarget);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.postScene, this.postCamera);
  }
}
