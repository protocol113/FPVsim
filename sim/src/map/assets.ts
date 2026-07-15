/**
 * Procedural race-field assets for the course in course.ts.
 *
 * Everything is generated at runtime — canvas textures + three.js primitives,
 * zero network fetches (the app is cross-origin-isolated). Visual geometry is
 * built directly FROM each item's collider specs so what the pilot sees is
 * exactly what the physics worker makes solid; the only non-colliding
 * decorations are gate-number face decals contained inside the top-bar
 * silhouette, flag cloth (course.ts explicitly marks fabric non-colliding),
 * and flat ground paint.
 *
 * Draw-call budget: everything static shares ONE 2048² texture atlas and is
 * merged into a single mesh. Total scene = ground + static atlas mesh +
 * animated flag-cloth mesh = 3 draw calls for the whole map (~4k triangles).
 * The flag cloth is the single animated group: a MeshLambertMaterial with a
 * tiny onBeforeCompile vertex-wave (time uniform bumped in onBeforeRender).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { COURSE, BoxSpec, CylinderSpec, CourseItem } from './course';
import { itemQuaternion } from './course-transform';
import { VELOCIDRONE_MESHES, type VelocidroneMeshSpec } from './velocidrone-meshes';
import { DEFAULT_TERRAIN, TerrainField, type TerrainThemeId } from './terrain';
import {
  DEFAULT_WIND, sanitizeWindSettings, windTravelYawThree, type WindSettings,
} from '../physics/wind';

export interface CourseAssets {
  /** add all of these to the scene */
  objects: THREE.Object3D[];
  dispose(): void;
}

// ---------------------------------------------------------------------------
// deterministic RNG for texture noise (visual only)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// canvas texture helpers
// ---------------------------------------------------------------------------

function makeTexture(
  w: number,
  h: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
  aniso: number,
  repeat = false,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d canvas unavailable');
  draw(ctx);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = aniso;
  if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** scatter small translucent specks/streaks for a fabric / organic feel */
function speckle(
  ctx: CanvasRenderingContext2D,
  rand: () => number,
  x: number,
  y: number,
  w: number,
  h: number,
  n: number,
  colors: string[],
  alpha: number,
  maxW: number,
  maxH: number,
): void {
  for (let i = 0; i < n; i++) {
    ctx.globalAlpha = alpha * (0.4 + 0.6 * rand());
    ctx.fillStyle = colors[(rand() * colors.length) | 0];
    ctx.fillRect(x + rand() * w, y + rand() * h, 1 + rand() * maxW, 1 + rand() * maxH);
  }
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------------------
// atlas layout — one 2048² sheet for every static prop
// ---------------------------------------------------------------------------

const ATLAS = 2048;

interface Cell {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/** pixel rect → UV cell, inset to keep mip bleed inside the painted region */
function cell(x: number, y: number, w: number, h: number, inset = 8): Cell {
  return {
    u0: (x + inset) / ATLAS,
    v0: 1 - (y + h - inset) / ATLAS, // canvas y-down → uv v-up (flipY texture)
    u1: (x + w - inset) / ATLAS,
    v1: 1 - (y + inset) / ATLAS,
  };
}

const CELLS = {
  tube: cell(0, 0, 2048, 192, 10), // gate frame strip: orange fabric, white ends
  gray: cell(0, 192, 256, 256), // brushed metal (legs, poles)
  white: cell(256, 192, 256, 256), // white fabric
  orange: cell(512, 192, 256, 256), // plain orange fabric
  tower: cell(768, 192, 256, 256), // arch tower hazard stripes
  banner: cell(1024, 192, 1024, 256), // checkered START/FINISH banner
  pylon: cell(0, 448, 512, 1024), // inflatable pylon wrap (v = height)
  crate: cell(512, 448, 512, 512), // wooden crate face
  pad: cell(1024, 448, 512, 512), // launch pad mat
  num: (i: number) => cell(((i - 1) % 10) * 204, 1472, 204, 200), // gate numbers 1..10
};

function drawAtlas(ctx: CanvasRenderingContext2D): void {
  const rand = mulberry32(1337);
  ctx.fillStyle = '#e8622a';
  ctx.fillRect(0, 0, ATLAS, ATLAS); // bleed-safe base

  // --- gate tube strip (0,0,2048,192): shaded orange with white end segments
  {
    const grad = ctx.createLinearGradient(0, 0, 0, 192);
    grad.addColorStop(0, '#a83a10');
    grad.addColorStop(0.28, '#ff6a24');
    grad.addColorStop(0.5, '#ff9250');
    grad.addColorStop(0.72, '#ff6a24');
    grad.addColorStop(1, '#a83a10');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 2048, 192);
    const wg = ctx.createLinearGradient(0, 0, 0, 192);
    wg.addColorStop(0, '#aab0b6');
    wg.addColorStop(0.28, '#f2f4f6');
    wg.addColorStop(0.5, '#ffffff');
    wg.addColorStop(0.72, '#f2f4f6');
    wg.addColorStop(1, '#aab0b6');
    ctx.fillStyle = wg;
    ctx.fillRect(0, 0, 288, 192); // white end segments (MultiGP corner look)
    ctx.fillRect(2048 - 288, 0, 288, 192);
    ctx.fillStyle = 'rgba(20,20,25,0.55)'; // seam lines between segments
    ctx.fillRect(286, 0, 5, 192);
    ctx.fillRect(2048 - 291, 0, 5, 192);
    speckle(ctx, rand, 0, 0, 2048, 192, 700, ['#000000', '#ffffff'], 0.05, 40, 2); // fabric weave streaks
    ctx.globalAlpha = 0.14; // stitched hems along the tube
    ctx.fillStyle = '#20140c';
    ctx.fillRect(0, 26, 2048, 3);
    ctx.fillRect(0, 163, 2048, 3);
    ctx.globalAlpha = 1;
  }

  // --- brushed gray (legs / flag poles)
  {
    const g = ctx.createLinearGradient(0, 192, 0, 448);
    g.addColorStop(0, '#8d949b');
    g.addColorStop(0.5, '#b7bec5');
    g.addColorStop(1, '#6f767d');
    ctx.fillStyle = g;
    ctx.fillRect(0, 192, 256, 256);
    speckle(ctx, rand, 0, 192, 256, 256, 250, ['#ffffff', '#3a3f44'], 0.08, 2, 30);
  }

  // --- white fabric
  ctx.fillStyle = '#eef0f2';
  ctx.fillRect(256, 192, 256, 256);
  speckle(ctx, rand, 256, 192, 256, 256, 220, ['#c8ccd0', '#ffffff'], 0.25, 6, 2);

  // --- plain orange fabric
  ctx.fillStyle = '#f95c1c';
  ctx.fillRect(512, 192, 256, 256);
  speckle(ctx, rand, 512, 192, 256, 256, 220, ['#c23f0c', '#ff8a4e'], 0.3, 6, 2);

  // --- arch tower: white with orange hazard diagonals
  {
    ctx.save();
    ctx.beginPath();
    ctx.rect(768, 192, 256, 256);
    ctx.clip();
    ctx.fillStyle = '#f2f3f4';
    ctx.fillRect(768, 192, 256, 256);
    ctx.fillStyle = '#f95c1c';
    for (let i = -4; i < 8; i++) {
      ctx.beginPath();
      ctx.moveTo(768 + i * 64, 192);
      ctx.lineTo(768 + i * 64 + 40, 192);
      ctx.lineTo(768 + i * 64 + 40 + 256, 448);
      ctx.lineTo(768 + i * 64 + 256, 448);
      ctx.fill();
    }
    speckle(ctx, rand, 768, 192, 256, 256, 200, ['#000000', '#ffffff'], 0.06, 5, 2);
    ctx.restore();
  }

  // --- checkered START/FINISH banner (1024,192,1024,256)
  {
    ctx.fillStyle = '#f6f6f6';
    ctx.fillRect(1024, 192, 1024, 256);
    const sq = 32;
    ctx.fillStyle = '#141418';
    for (let row = 0; row < 2; row++) {
      for (let x = 0; x < 32; x++) {
        if ((x + row) % 2 === 0) ctx.fillRect(1024 + x * sq, 192 + row * sq, sq, sq); // top strip
        if ((x + row) % 2 === 1) ctx.fillRect(1024 + x * sq, 448 - (2 - row) * sq, sq, sq); // bottom strip
      }
    }
    ctx.fillStyle = '#17181c';
    ctx.font = '900 104px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('START · FINISH', 1536, 322);
    ctx.fillStyle = '#f95c1c';
    ctx.fillRect(1024, 262, 1024, 6);
    ctx.fillRect(1024, 374, 1024, 6);
  }

  // --- inflatable pylon wrap (0,448,512,1024); canvas top = pylon top
  {
    const y0 = 448;
    const g = ctx.createLinearGradient(0, y0, 0, y0 + 1024);
    g.addColorStop(0, '#ff7a36');
    g.addColorStop(0.85, '#f2540f');
    g.addColorStop(1, '#a63c08');
    ctx.fillStyle = g;
    ctx.fillRect(0, y0, 512, 1024);
    ctx.fillStyle = '#f4f5f6'; // sponsor bands
    ctx.fillRect(0, y0 + 110, 512, 150);
    ctx.fillRect(0, y0 + 640, 512, 70);
    ctx.fillStyle = '#22262b';
    ctx.font = '900 92px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('RACE', 256, y0 + 187);
    ctx.globalAlpha = 0.1; // inflatable seams
    ctx.fillStyle = '#401505';
    for (let i = 1; i < 8; i++) ctx.fillRect(i * 64 - 2, y0, 4, 1024);
    ctx.globalAlpha = 1;
    speckle(ctx, rand, 0, y0, 512, 1024, 500, ['#000000', '#ffffff'], 0.05, 4, 8);
  }

  // --- wooden crate (512,448,512,512)
  {
    const x0 = 512;
    const y0 = 448;
    ctx.fillStyle = '#96733f';
    ctx.fillRect(x0, y0, 512, 512);
    const tints = ['#a07b45', '#8d6b3a', '#a5824c', '#916f3d'];
    for (let p = 0; p < 4; p++) {
      ctx.fillStyle = tints[p];
      ctx.fillRect(x0, y0 + p * 128 + 4, 512, 120); // planks with dark gaps
      speckle(ctx, rand, x0, y0 + p * 128 + 4, 512, 120, 140, ['#6e5227', '#c09b60'], 0.35, 70, 2);
    }
    ctx.fillStyle = '#b28a50'; // edge frame boards
    ctx.fillRect(x0, y0, 56, 512);
    ctx.fillRect(x0 + 456, y0, 56, 512);
    ctx.fillRect(x0, y0, 512, 56);
    ctx.fillRect(x0, y0 + 456, 512, 56);
    ctx.strokeStyle = 'rgba(40,28,10,0.5)';
    ctx.lineWidth = 6;
    ctx.strokeRect(x0 + 3, y0 + 3, 506, 506);
    ctx.strokeRect(x0 + 56, y0 + 56, 400, 400);
    ctx.fillStyle = '#4a3a1c'; // corner bolts
    for (const bx of [28, 484]) for (const by of [28, 484]) {
      ctx.beginPath();
      ctx.arc(x0 + bx, y0 + by, 9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = '#3d2e12';
    ctx.font = '700 90px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('FPV', x0 + 256, y0 + 256);
    ctx.globalAlpha = 1;
  }

  // --- launch pad mat (1024,448,512,512)
  {
    const x0 = 1024;
    const y0 = 448;
    ctx.fillStyle = '#2c3136';
    ctx.fillRect(x0, y0, 512, 512);
    ctx.strokeStyle = '#f95c1c';
    ctx.lineWidth = 22;
    ctx.beginPath();
    ctx.arc(x0 + 256, y0 + 256, 190, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = '#eef0f2';
    ctx.lineWidth = 10;
    ctx.strokeRect(x0 + 14, y0 + 14, 484, 484);
    ctx.fillStyle = '#eef0f2';
    ctx.font = '900 200px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('H', x0 + 256, y0 + 264);
    speckle(ctx, rand, x0, y0, 512, 512, 300, ['#000000', '#565d64'], 0.15, 4, 4);
  }

  // --- gate number tags 1..10 (row at y=1472, 204px cells)
  for (let i = 1; i <= 10; i++) {
    const x0 = (i - 1) * 204;
    const y0 = 1472;
    ctx.fillStyle = '#f6f7f8';
    ctx.fillRect(x0, y0, 204, 200);
    ctx.strokeStyle = '#f95c1c';
    ctx.lineWidth = 16;
    ctx.strokeRect(x0 + 10, y0 + 10, 184, 180);
    ctx.fillStyle = '#17181c';
    ctx.font = '900 120px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(i), x0 + 102, y0 + 106);
  }
}

// ---------------------------------------------------------------------------
// standalone textures (ground, flag cloth)
// ---------------------------------------------------------------------------

/** 512px tile covering GRASS_TILE_M metres: mowed stripes + low-contrast noise */
const GRASS_TILE_M = 8;

function drawGrass(ctx: CanvasRenderingContext2D): void {
  const rand = mulberry32(4242);
  ctx.fillStyle = '#4a713a';
  ctx.fillRect(0, 0, 512, 512);
  for (let s = 0; s < 4; s++) {
    // mowed stripes, 2 m each — subtle so motion reads without strobing
    ctx.fillStyle = s % 2 === 0 ? 'rgba(235,245,215,0.055)' : 'rgba(0,25,5,0.06)';
    ctx.fillRect(s * 128, 0, 128, 512);
  }
  for (let i = 0; i < 70; i++) {
    // organic patchiness
    ctx.globalAlpha = 0.04 + rand() * 0.05;
    ctx.fillStyle = ['#3f6a33', '#557f3f', '#5d8a3a', '#456f31'][(rand() * 4) | 0];
    ctx.beginPath();
    ctx.ellipse(rand() * 512, rand() * 512, 15 + rand() * 60, 10 + rand() * 40, rand() * 3.14, 0, 6.3);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  speckle(ctx, mulberry32(9001), 0, 0, 512, 512, 2600, ['#7da45c', '#2f5527', '#68924b'], 0.12, 2, 3);
}

function drawTerrainSurface(ctx: CanvasRenderingContext2D, theme: TerrainThemeId): void {
  if (theme === 'grass') { drawGrass(ctx); return; }
  const palette = theme === 'dry-grass'
    ? ['#8d804a', '#766d3e', '#a09355', '#5f6138']
    : theme === 'rock'
      ? ['#676a61', '#555b54', '#77786d', '#444b47']
      : ['#c9a66b', '#b68e55', '#dbbd7c', '#9f7845'];
  const rand = mulberry32(theme === 'rock' ? 8128 : theme === 'sand' ? 31337 : 6161);
  ctx.fillStyle = palette[0]; ctx.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 110; i++) {
    ctx.globalAlpha = 0.035 + rand() * 0.08;
    ctx.fillStyle = palette[1 + ((rand() * (palette.length - 1)) | 0)];
    ctx.beginPath();
    ctx.ellipse(rand() * 512, rand() * 512, 8 + rand() * 55, 4 + rand() * 28, rand() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  speckle(ctx, rand, 0, 0, 512, 512, theme === 'rock' ? 1800 : 900, palette, 0.14, 2, 3);
}

function terrainGeometry(terrain: TerrainField): THREE.BufferGeometry {
  const n = terrain.resolution;
  const positions = new Float32Array(n * n * 3);
  const uvs = new Float32Array(n * n * 2);
  const indices = new Uint32Array((n - 1) * (n - 1) * 6);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const vertex = z * n + x;
    positions[vertex * 3] = -terrain.size / 2 + x * terrain.spacing;
    positions[vertex * 3 + 1] = terrain.heights[vertex];
    positions[vertex * 3 + 2] = -terrain.size / 2 + z * terrain.spacing;
    uvs[vertex * 2] = x / (n - 1) * (terrain.size / GRASS_TILE_M);
    uvs[vertex * 2 + 1] = z / (n - 1) * (terrain.size / GRASS_TILE_M);
  }
  let at = 0;
  for (let z = 0; z < n - 1; z++) for (let x = 0; x < n - 1; x++) {
    const a = z * n + x, b = a + 1, c = a + n, d = c + 1;
    indices.set([a, c, b, b, c, d], at); at += 6;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  return geometry;
}

function drawFlagCloth(ctx: CanvasRenderingContext2D): void {
  // 256×160 checkered race flag
  const sq = 32;
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 5; y++) {
      ctx.fillStyle = (x + y) % 2 === 0 ? '#f5f5f5' : '#1a1a20';
      ctx.fillRect(x * sq, y * sq, sq, sq);
    }
  speckle(ctx, mulberry32(7), 0, 0, 256, 160, 260, ['#000000', '#ffffff'], 0.07, 12, 2);
  ctx.fillStyle = 'rgba(0,0,0,0.25)'; // pole-side hem
  ctx.fillRect(0, 0, 7, 160);
}

// ---------------------------------------------------------------------------
// UV remapping into atlas cells
// ---------------------------------------------------------------------------

function applyCell(
  uv: THREE.BufferAttribute,
  start: number,
  count: number,
  c: Cell,
  transpose = false,
  mirrorU = false,
): void {
  for (let i = start; i < start + count; i++) {
    let u = uv.getX(i);
    let v = uv.getY(i);
    if (transpose) {
      const t = u;
      u = v;
      v = t;
    }
    if (mirrorU) u = 1 - u;
    uv.setXY(i, c.u0 + u * (c.u1 - c.u0), c.v0 + v * (c.v1 - c.v0));
  }
}

function mapUVs<G extends THREE.BufferGeometry>(geom: G, c: Cell, transpose = false, mirrorU = false): G {
  const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
  applyCell(uv, 0, uv.count, c, transpose, mirrorU);
  return geom;
}

/**
 * Map a 1-segment BoxGeometry (24 verts, faces px,nx,py,ny,pz,nz) so the
 * `side` cell's u-axis runs along the box's long axis; end caps get `end`.
 * Optional per-face override for special faces (e.g. banner front/back).
 */
function mapBoxUVs(
  geom: THREE.BoxGeometry,
  longAxis: 'x' | 'y' | 'z',
  side: Cell,
  end: Cell,
  faceOverride?: Partial<Record<number, Cell>>,
): THREE.BoxGeometry {
  const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
  const endFaces = { x: [0, 1], y: [2, 3], z: [4, 5] }[longAxis];
  // faces whose default UV puts the long axis on v → transpose into the strip
  const vAligned = { x: [] as number[], y: [0, 1, 4, 5], z: [2, 3] }[longAxis];
  for (let f = 0; f < 6; f++) {
    const override = faceOverride?.[f];
    const isEnd = endFaces.includes(f);
    applyCell(uv, f * 4, 4, override ?? (isEnd ? end : side), !override && !isEnd && vAligned.includes(f));
  }
  return geom;
}

// ---------------------------------------------------------------------------
// course geometry — built from the collider specs so visuals == physics
// ---------------------------------------------------------------------------

function itemMatrix(item: CourseItem): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...item.position),
    new THREE.Quaternion(...itemQuaternion(item)),
    new THREE.Vector3(1, 1, 1),
  );
}

/**
 * Visual transform for a VelociDrone GLB. Gate exports face opposite the
 * course item's authored forward axis, so turn the MODEL around locally while
 * leaving the item pose, aperture, and colliders authoritative for racing.
 */
export function velocidroneVisualMatrix(item: CourseItem, spec: VelocidroneMeshSpec): THREE.Matrix4 {
  const local = itemMatrix(item);
  if ((item.type === 'gate' || item.type === 'arch') && spec.aperture) {
    local.multiply(new THREE.Matrix4().makeRotationY(Math.PI));
  }
  if (spec.rotateX) local.multiply(new THREE.Matrix4().makeRotationX(spec.rotateX));
  if (item.meshScale && item.meshScale !== 1) {
    local.multiply(new THREE.Matrix4().makeScale(item.meshScale, item.meshScale, item.meshScale));
  }
  return local;
}

function pushBox(list: THREE.BufferGeometry[], spec: BoxSpec, m: THREE.Matrix4, build: (g: THREE.BoxGeometry) => void): void {
  const g = new THREE.BoxGeometry(spec.size[0], spec.size[1], spec.size[2]);
  build(g);
  g.translate(spec.center[0], spec.center[1], spec.center[2]);
  g.applyMatrix4(m);
  list.push(g);
}

// ---------------------------------------------------------------------------
// real VelociDrone assets — GLB templates cached for the app's lifetime and
// cloned per placement; instance clones share geometry/materials, so dispose()
// must never destroy them (see userData.sharedAsset below).
// ---------------------------------------------------------------------------

/** Unity prefab helper nodes baked into the exports; not part of the visual. */
const VELO_HELPER_NODE = /^(TriggerGate|Point light|resetPosition|origin|Reference|Indicator|GateIndicator3D|FlagIndicator3D|56FlagCollider)$/;

const veloTemplates = new Map<string, Promise<THREE.Group | null>>();

function loadVeloTemplate(file: string): Promise<THREE.Group | null> {
  let template = veloTemplates.get(file);
  if (!template) {
    template = new GLTFLoader().loadAsync(`/velo/${file}`).then((gltf) => {
      const scene = gltf.scene;
      const doomed: THREE.Object3D[] = [];
      scene.traverse((node) => {
        if (VELO_HELPER_NODE.test(node.name) || (node as THREE.Light).isLight) doomed.push(node);
      });
      for (const node of doomed) node.removeFromParent();
      scene.traverse((node) => {
        node.userData.sharedAsset = true;
        // Unity-exported PBR materials render black under our light-only
        // scene (metalness with no environment). Re-wrap the baked textures
        // in the same Lambert model everything else uses.
        if (node instanceof THREE.Mesh) {
          const materials = Array.isArray(node.material) ? node.material : [node.material];
          node.material = ((): THREE.Material | THREE.Material[] => {
            const converted = materials.map((material) => {
              const source = material as THREE.MeshStandardMaterial;
              const lambert = new THREE.MeshLambertMaterial({
                map: source.map ?? null,
                color: source.color?.clone() ?? new THREE.Color(0xffffff),
                transparent: source.transparent ?? false,
                opacity: source.opacity ?? 1,
                alphaTest: source.alphaTest || (source.transparent ? 0 : 0.5),
                side: THREE.DoubleSide,
              });
              return lambert;
            });
            return Array.isArray(node.material) ? converted : converted[0];
          })();
        }
      });
      return scene;
    }).catch((error) => {
      console.warn(`[velo] failed to load ${file}:`, error);
      return null;
    });
    veloTemplates.set(file, template);
  }
  return template;
}

export function buildCourseAssets(
  maxAnisotropy: number,
  course: readonly CourseItem[] = COURSE,
  terrain = new TerrainField(DEFAULT_TERRAIN),
  windInput: WindSettings = DEFAULT_WIND,
): CourseAssets {
  const aniso = Math.max(1, Math.min(8, maxAnisotropy));
  const wind = sanitizeWindSettings(windInput);

  const atlasTex = makeTexture(ATLAS, ATLAS, drawAtlas, aniso);
  const grassTex = makeTexture(512, 512, (ctx) => drawTerrainSurface(ctx, terrain.settings.theme), aniso, true);
  grassTex.repeat.set(1, 1);
  const flagTex = makeTexture(256, 160, drawFlagCloth, Math.min(4, aniso));

  const staticGeos: THREE.BufferGeometry[] = [];
  const flagGeos: THREE.BufferGeometry[] = [];
  const veloGroup = new THREE.Group();
  let disposed = false;
  let gateNo = 0;

  for (const item of course) {
    // Phantom checkpoints (invisible VelociDrone direction triggers) are not
    // drawn during flight — the editor shows their direction panel instead.
    if (item.phantom) {
      if (item.type === 'gate' || item.type === 'arch') gateNo++;
      continue;
    }
    const m = itemMatrix(item);

    // Real VelociDrone asset: the GLB is the visual (loaded async into
    // veloGroup); the item's measured primitive colliders remain physics.
    const veloSpec = item.mesh ? VELOCIDRONE_MESHES[item.mesh] : undefined;
    if (veloSpec) {
      if (item.type === 'gate' || item.type === 'arch') gateNo++;
      // Visual-only local fixes align the exported GLB under the authoritative
      // item pose. Physics colliders and race apertures never consume them.
      const local = velocidroneVisualMatrix(item, veloSpec);
      void loadVeloTemplate(veloSpec.file).then((template) => {
        if (!template || disposed) return;
        const instance = template.clone(true);
        instance.applyMatrix4(local);
        veloGroup.add(instance);
      });
      continue;
    }

    // Snap-built PVC structures: derived items whose colliders ARE the visual
    // truth (visuals==physics at the collider level). Pipes render as white
    // PVC cylinders, fitting hubs as gray blocks, fabric panels in orange gate
    // cloth — all merged into the one static atlas draw call.
    if (item.id?.startsWith('snap_')) {
      const fabric = item.id.startsWith('snap_fab_');
      const fitting = item.id.startsWith('snap_fit_');
      for (const c of item.colliders) {
        if (c.kind === 'cylinder') {
          const g = mapUVs(new THREE.CylinderGeometry(c.radius, c.radius, c.height, 10), CELLS.white);
          g.translate(c.center[0], c.center[1], c.center[2]);
          g.applyMatrix4(m);
          staticGeos.push(g);
        } else {
          pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, 'x',
            fabric ? CELLS.orange : fitting ? CELLS.gray : CELLS.white,
            fabric ? CELLS.orange : fitting ? CELLS.gray : CELLS.white));
        }
      }
      continue;
    }

    switch (item.type) {
      case 'gate': {
        gateNo++;
        let topBar: BoxSpec | null = null;
        for (const c of item.colliders) {
          if (c.kind === 'box') {
            const horizontal = c.size[0] >= c.size[1];
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, horizontal ? 'x' : 'y', CELLS.tube, CELLS.orange));
            if (horizontal && (!topBar || c.center[1] > topBar.center[1])) topBar = c;
          } else {
            const g = mapUVs(new THREE.CylinderGeometry(c.radius, c.radius, c.height, 10), CELLS.gray);
            g.translate(c.center[0], c.center[1], c.center[2]);
            g.applyMatrix4(m);
            staticGeos.push(g);
          }
        }
        // Numbering is a face decal wholly inside the solid top-bar silhouette:
        // clipping the visible card therefore always clips the bar collider.
        if (topBar) {
          const tagW = Math.min(0.42, topBar.size[0] * 0.8);
          const tagH = topBar.size[1] * 0.92;
          const front = mapUVs(new THREE.PlaneGeometry(tagW, tagH), CELLS.num(gateNo));
          front.translate(0, topBar.center[1], topBar.center[2] + topBar.size[2] / 2 + 0.001);
          front.applyMatrix4(m);
          const back = mapUVs(new THREE.PlaneGeometry(tagW, tagH), CELLS.num(gateNo), false, true);
          back.rotateY(Math.PI);
          back.translate(0, topBar.center[1], topBar.center[2] - topBar.size[2] / 2 - 0.001);
          back.applyMatrix4(m);
          staticGeos.push(front, back);
        }
        break;
      }

      case 'flag': {
        for (const spec of item.colliders) {
          if (spec.kind === 'box') {
            pushBox(staticGeos, spec, m, (g) => mapBoxUVs(g, 'y', CELLS.gray, CELLS.gray));
          } else {
            const pole = mapUVs(new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 8), CELLS.gray);
            pole.translate(spec.center[0], spec.center[1], spec.center[2]);
            pole.applyMatrix4(m);
            staticGeos.push(pole);
          }
        }
        const c = item.colliders.find((spec): spec is CylinderSpec => spec.kind === 'cylinder');
        if (!c) break;
        // waving cloth (explicitly non-colliding per course.ts); u=0 at pole
        const clothW = 1.35;
        const clothH = 0.95;
        const poleTop = c.center[1] + c.height / 2;
        const cloth = new THREE.PlaneGeometry(clothW, clothH, 12, 5);
        cloth.translate(clothW / 2 + c.radius, poleTop - clothH / 2 - 0.03, 0);
        const windYaw = wind.enabled && wind.speedMs > 0.05
          ? windTravelYawThree(wind.directionDeg) : item.yaw;
        cloth.applyMatrix4(item.rotation
          ? itemMatrix(item)
          : new THREE.Matrix4().makeRotationY(windYaw).setPosition(...item.position));
        flagGeos.push(cloth);
        break;
      }

      case 'pylon': {
        for (const spec of item.colliders) {
          if (spec.kind === 'box') {
            pushBox(staticGeos, spec, m, (g) => mapBoxUVs(g, 'y', CELLS.pylon, CELLS.orange));
          } else {
            // Keep the rendered silhouette identical to the Rapier cylinder.
            const body = mapUVs(new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 20), CELLS.pylon);
            body.translate(spec.center[0], spec.center[1], spec.center[2]);
            body.applyMatrix4(m);
            staticGeos.push(body);
          }
        }
        break;
      }

      case 'box': {
        for (const c of item.colliders) {
          if (c.kind !== 'box') continue;
          pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, 'x', CELLS.crate, CELLS.crate));
        }
        break;
      }

      case 'wall': {
        for (const c of item.colliders) {
          if (c.kind !== 'box') continue;
          if (item.assetId === 'double-frame') {
            const horizontal = c.size[0] >= c.size[1];
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, horizontal ? 'x' : 'y', CELLS.tube, CELLS.orange));
          } else if (item.assetId === 'tunnel') {
            const horizontal = c.size[0] >= c.size[1];
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, horizontal ? 'x' : 'y', CELLS.white, CELLS.orange));
          } else if (item.assetId === 'split-s-tower') {
            const horizontal = c.size[0] > c.size[1] * 2;
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, horizontal ? 'x' : 'y', CELLS.tower, CELLS.white));
          } else {
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, 'x', CELLS.banner, CELLS.white));
          }
        }
        break;
      }

      case 'hurdle':
      case 'arch': {
        for (const c of item.colliders) {
          if (c.kind !== 'box') continue;
          const isBeam = c.size[0] > c.size[1] * 2;
          if (isBeam) {
            // checkered banner on front/back (+z/−z faces), white elsewhere
            pushBox(staticGeos, c, m, (g) =>
              mapBoxUVs(g, 'x', CELLS.white, CELLS.white, { 4: CELLS.banner, 5: CELLS.banner }),
            );
          } else {
            pushBox(staticGeos, c, m, (g) => mapBoxUVs(g, 'y', CELLS.tower, CELLS.white));
          }
        }
        break;
      }
    }
  }

  // launch pad mat (flat paint, no collider needed)
  const padGeo = mapUVs(new THREE.PlaneGeometry(3, 3), CELLS.pad);
  padGeo.rotateX(-Math.PI / 2);
  padGeo.translate(0, terrain.heightAtWorld(0, 0) + 0.03, 0);
  staticGeos.push(padGeo);

  // ---- merge: ONE static mesh, ONE animated flag mesh, ONE ground plane ----

  const staticMerged = mergeGeometries(staticGeos, false);
  if (!staticMerged) throw new Error('course geometry merge failed');
  for (const g of staticGeos) g.dispose();
  const staticMesh = new THREE.Mesh(staticMerged, new THREE.MeshLambertMaterial({ map: atlasTex }));
  staticMesh.frustumCulled = false; // spans the whole course; always visible

  const flagsMerged = flagGeos.length ? mergeGeometries(flagGeos, false) : null;
  for (const g of flagGeos) g.dispose();
  const timeU = { value: 0 };
  const strengthU = { value: wind.enabled ? Math.max(0.12, Math.min(1.8, wind.speedMs / 7)) : 0.08 };
  const rateU = { value: wind.enabled ? 0.55 + Math.min(2, wind.speedMs / 8) : 0.25 };
  const flagMat = new THREE.MeshLambertMaterial({ map: flagTex, side: THREE.DoubleSide });
  flagMat.onBeforeCompile = (shader) => {
    shader.uniforms.uFlagTime = timeU;
    shader.uniforms.uFlagStrength = strengthU;
    shader.uniforms.uFlagRate = rateU;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uFlagTime;\nuniform float uFlagStrength;\nuniform float uFlagRate;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        {
          // cheap cloth wave: two travelling sines along the flag, amplitude
          // pinned to 0 at the pole (uv.x = 0). position is world-baked, so
          // each flag gets a different phase for free.
          float e = uv.x;
          float ph = position.x * 0.6 + position.z * 0.6;
          float w = sin(6.5 * e - 6.0 * uFlagTime * uFlagRate + ph)
                  + 0.45 * sin(11.0 * e - 9.5 * uFlagTime * uFlagRate + ph * 1.7 + position.y * 3.0);
          transformed += objectNormal * (w * e * 0.11 * uFlagStrength);
          transformed.y -= e * e * mix(0.14, 0.035, min(uFlagStrength, 1.0))
            * (0.6 + 0.4 * sin(2.0 * uFlagTime * uFlagRate + ph));
        }`,
      );
  };
  const flagsMesh = flagsMerged ? new THREE.Mesh(flagsMerged, flagMat) : null;
  if (flagsMesh) {
    flagsMesh.frustumCulled = false;
    flagsMesh.onBeforeRender = () => {
      timeU.value = performance.now() / 1000;
    };
  } else {
    flagMat.dispose();
    flagTex.dispose();
  }

  const ground = new THREE.Mesh(
    terrainGeometry(terrain),
    // Push ground fragments slightly back in the depth buffer so surfaces that
    // sit exactly at ground level (VelociDrone floor slabs/carpets, the launch
    // pad, painted decals) win the depth test instead of z-fighting the
    // terrain. Render-only; colliders and terrain height are unchanged. The
    // factor term matters most at the grazing angles an FPV camera sees.
    new THREE.MeshLambertMaterial({ map: grassTex, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 }),
  );

  const objects: THREE.Object3D[] = flagsMesh
    ? [ground, staticMesh, flagsMesh, veloGroup] : [ground, staticMesh, veloGroup];
  return {
    objects,
    dispose: () => {
      disposed = true;
      for (const object of objects) {
        object.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) return;
          // GLB instances share the cached template's geometry/materials;
          // destroying them would break every later rebuild.
          if (child.userData.sharedAsset) return;
          child.geometry.dispose();
          const materials = Array.isArray(child.material) ? child.material : [child.material];
          for (const material of materials) {
            (material as THREE.MeshBasicMaterial).map?.dispose();
            material.dispose();
          }
        });
      }
    },
  };
}
