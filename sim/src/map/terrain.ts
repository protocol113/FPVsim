import { cloneCourse, WORLD_SIZE, type CourseItem } from './course';

export type TerrainProfileId = 'flat' | 'rolling' | 'alpine' | 'dunes' | 'heightmap';
export type TerrainThemeId = 'grass' | 'dry-grass' | 'rock' | 'sand';

export interface TerrainSettings {
  profile: TerrainProfileId;
  theme: TerrainThemeId;
  seed: number;
  amplitudeScale: number;
  /** 129×129 unsigned 8-bit heights, base64url encoded. Present only for heightmap. */
  heightmap?: string;
}

export const HEIGHTMAP_RESOLUTION = 129;
export const HEIGHTMAP_BASE_AMPLITUDE_M = 30;
const HEIGHTMAP_SAMPLE_COUNT = HEIGHTMAP_RESOLUTION * HEIGHTMAP_RESOLUTION;
const HEIGHTMAP_ENCODED_LENGTH = HEIGHTMAP_SAMPLE_COUNT / 3 * 4;

export const TERRAIN_PROFILES: ReadonlyArray<{ id: TerrainProfileId; label: string; amplitudeM: number }> = [
  { id: 'flat', label: 'Flat racing field', amplitudeM: 0 },
  { id: 'rolling', label: 'Rolling meadow', amplitudeM: 9 },
  { id: 'alpine', label: 'Alpine landscape', amplitudeM: 38 },
  { id: 'dunes', label: 'Desert dunes', amplitudeM: 14 },
  { id: 'heightmap', label: 'Imported heightmap', amplitudeM: HEIGHTMAP_BASE_AMPLITUDE_M },
];

export const TERRAIN_THEMES: ReadonlyArray<{ id: TerrainThemeId; label: string }> = [
  { id: 'grass', label: 'Mowed grass' },
  { id: 'dry-grass', label: 'Dry field' },
  { id: 'rock', label: 'Rock and scrub' },
  { id: 'sand', label: 'Sand' },
];

export interface TerrainSurfaceResponse {
  /** Scales the aircraft restitution tuned for the default mowed-grass field. */
  restitutionScale: number;
  /** Scales Coulomb slip friction at the ground contact point. */
  frictionScale: number;
  /** Multiplies travel between deterministic leading-arm roughness catches. */
  snagSpacingScale: number;
  /** Scales grounded rolling/tumbling resistance. */
  angularDecelScale: number;
}

/**
 * Visible surface and contact response are one authored choice. Mowed grass is
 * the pilot-approved baseline; other values are conservative material
 * approximations, not a second terrain document.
 */
export const TERRAIN_SURFACE_RESPONSE: Readonly<Record<TerrainThemeId, TerrainSurfaceResponse>> = {
  grass: { restitutionScale: 1, frictionScale: 1, snagSpacingScale: 1, angularDecelScale: 1 },
  'dry-grass': { restitutionScale: 1.1, frictionScale: 0.85, snagSpacingScale: 1.35, angularDecelScale: 0.8 },
  rock: { restitutionScale: 1.4, frictionScale: 0.7, snagSpacingScale: 3, angularDecelScale: 0.45 },
  sand: { restitutionScale: 0.45, frictionScale: 1.25, snagSpacingScale: 0.85, angularDecelScale: 1.5 },
};

export const DEFAULT_TERRAIN: TerrainSettings = {
  profile: 'flat', theme: 'grass', seed: 7331, amplitudeScale: 1,
};

export function isHeightmapSamples(value: unknown): value is string {
  return typeof value === 'string' && value.length === HEIGHTMAP_ENCODED_LENGTH
    && /^[a-zA-Z0-9_-]+$/.test(value);
}

export function encodeHeightmapLuma(rgba: Uint8ClampedArray): string {
  if (rgba.length !== HEIGHTMAP_SAMPLE_COUNT * 4) throw new Error('heightmap must be 129×129 RGBA');
  let binary = '';
  for (let i = 0; i < HEIGHTMAP_SAMPLE_COUNT; i++) {
    const p = i * 4;
    const alpha = rgba[p + 3] / 255;
    const luma = Math.round((rgba[p] * 0.2126 + rgba[p + 1] * 0.7152 + rgba[p + 2] * 0.0722) * alpha);
    binary += String.fromCharCode(luma);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_');
}

export function decodeHeightmapSamples(encoded: string): Uint8Array {
  if (!isHeightmapSamples(encoded)) throw new Error('invalid heightmap samples');
  const binary = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function isTerrainSettings(value: unknown): value is TerrainSettings {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Partial<TerrainSettings>;
  return TERRAIN_PROFILES.some((profile) => profile.id === raw.profile)
    && TERRAIN_THEMES.some((theme) => theme.id === raw.theme)
    && typeof raw.seed === 'number' && Number.isInteger(raw.seed)
    && raw.seed >= -0x80000000 && raw.seed <= 0x7fffffff
    && typeof raw.amplitudeScale === 'number' && Number.isFinite(raw.amplitudeScale)
    && raw.amplitudeScale >= 0.25 && raw.amplitudeScale <= 2
    && (raw.profile === 'heightmap' ? isHeightmapSamples(raw.heightmap) : raw.heightmap === undefined);
}

export function sanitizeTerrainSettings(value: unknown): TerrainSettings {
  const raw = value && typeof value === 'object' ? value as Partial<TerrainSettings> : {};
  const profiles = new Set(TERRAIN_PROFILES.map((profile) => profile.id));
  const themes = new Set(TERRAIN_THEMES.map((theme) => theme.id));
  const requestedProfile = profiles.has(raw.profile as TerrainProfileId) ? raw.profile as TerrainProfileId : 'flat';
  const profile = requestedProfile === 'heightmap' && !isHeightmapSamples(raw.heightmap) ? 'flat' : requestedProfile;
  return {
    profile,
    theme: themes.has(raw.theme as TerrainThemeId) ? raw.theme as TerrainThemeId : 'grass',
    seed: typeof raw.seed === 'number' && Number.isFinite(raw.seed) ? Math.round(raw.seed) | 0 : DEFAULT_TERRAIN.seed,
    amplitudeScale: typeof raw.amplitudeScale === 'number' && Number.isFinite(raw.amplitudeScale)
      ? Math.max(0.25, Math.min(2, raw.amplitudeScale)) : 1,
    ...(profile === 'heightmap' ? { heightmap: raw.heightmap } : {}),
  };
}

function hash2(x: number, z: number, seed: number): number {
  let h = (Math.imul(x | 0, 0x1f123bb5) ^ Math.imul(z | 0, 0x5f356495) ^ seed) >>> 0;
  h ^= h >>> 16; h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x846ca68b) >>> 0; h ^= h >>> 16;
  return (h >>> 0) / 2147483648 - 1;
}

function noise(x: number, z: number, seed: number): number {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sz;
}

function fbm(x: number, z: number, seed: number): number {
  let sum = 0, weight = 0.58, norm = 0;
  for (let octave = 0; octave < 4; octave++) {
    sum += noise(x, z, seed + octave * 977) * weight;
    norm += weight; weight *= 0.5; x *= 2.03; z *= 2.03;
  }
  return sum / norm;
}

export class TerrainField {
  readonly settings: TerrainSettings;
  readonly resolution: number;
  readonly size: number;
  readonly heights: Float32Array;
  readonly spacing: number;
  readonly isFlat: boolean;

  constructor(settings: TerrainSettings, resolution = 129, size = WORLD_SIZE) {
    this.settings = sanitizeTerrainSettings(settings);
    this.isFlat = this.settings.profile === 'flat';
    this.resolution = Math.max(17, Math.min(257, Math.round(resolution)));
    this.size = size;
    this.spacing = size / (this.resolution - 1);
    this.heights = new Float32Array(this.resolution * this.resolution);
    const amplitude = (TERRAIN_PROFILES.find((profile) => profile.id === this.settings.profile)?.amplitudeM ?? 0)
      * this.settings.amplitudeScale;
    const imported = this.settings.profile === 'heightmap'
      ? decodeHeightmapSamples(this.settings.heightmap!) : null;
    for (let iz = 0; iz < this.resolution; iz++) {
      const z = -size / 2 + iz * this.spacing;
      for (let ix = 0; ix < this.resolution; ix++) {
        const x = -size / 2 + ix * this.spacing;
        let h = 0;
        if (imported) {
          const sourceX = ix / (this.resolution - 1) * (HEIGHTMAP_RESOLUTION - 1);
          const sourceZ = iz / (this.resolution - 1) * (HEIGHTMAP_RESOLUTION - 1);
          const x0 = Math.min(Math.floor(sourceX), HEIGHTMAP_RESOLUTION - 2);
          const z0 = Math.min(Math.floor(sourceZ), HEIGHTMAP_RESOLUTION - 2);
          const tx = sourceX - x0, tz = sourceZ - z0;
          const index = z0 * HEIGHTMAP_RESOLUTION + x0;
          const a = imported[index], b = imported[index + 1];
          const c = imported[index + HEIGHTMAP_RESOLUTION], d = imported[index + HEIGHTMAP_RESOLUTION + 1];
          h = amplitude * ((a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * tz) / 255;
        } else if (this.settings.profile === 'rolling') {
          h = amplitude * (0.78 * fbm(x / 190, z / 190, this.settings.seed)
            + 0.22 * fbm(x / 70, z / 70, this.settings.seed ^ 0x35a1));
        } else if (this.settings.profile === 'alpine') {
          const broad = fbm(x / 260, z / 260, this.settings.seed);
          const ridge = 1 - Math.abs(fbm(x / 150, z / 150, this.settings.seed ^ 0x71c3));
          h = amplitude * (0.58 * broad + 0.42 * (ridge * ridge - 0.45));
        } else if (this.settings.profile === 'dunes') {
          const warped = fbm(x / 210, z / 210, this.settings.seed) * 42;
          h = amplitude * (0.55 * Math.sin((x * 0.72 + z * 0.34 + warped) / 42)
            + 0.45 * fbm(x / 155, z / 155, this.settings.seed ^ 0x29d7));
        }
        this.heights[iz * this.resolution + ix] = h;
      }
    }
  }

  heightAtWorld(x: number, z: number): number {
    if (this.isFlat) return 0;
    const gx = Math.max(0, Math.min(this.resolution - 1, (x + this.size / 2) / this.spacing));
    const gz = Math.max(0, Math.min(this.resolution - 1, (z + this.size / 2) / this.spacing));
    const x0 = Math.min(Math.floor(gx), this.resolution - 2);
    const z0 = Math.min(Math.floor(gz), this.resolution - 2);
    const tx = gx - x0, tz = gz - z0;
    const i = z0 * this.resolution + x0;
    const a = this.heights[i], b = this.heights[i + 1];
    const c = this.heights[i + this.resolution], d = this.heights[i + this.resolution + 1];
    return (a + (b - a) * tx) + ((c + (d - c) * tx) - (a + (b - a) * tx)) * tz;
  }

  gradientAtWorld(x: number, z: number): [number, number] {
    if (this.isFlat) return [0, 0];
    const d = this.spacing;
    return [
      (this.heightAtWorld(x + d, z) - this.heightAtWorld(x - d, z)) / (2 * d),
      (this.heightAtWorld(x, z + d) - this.heightAtWorld(x, z - d)) / (2 * d),
    ];
  }
}

export function conformCourseToTerrain(course: readonly CourseItem[], terrain: TerrainField): CourseItem[] {
  const conformed = cloneCourse(course);
  for (const item of conformed) item.position[1] = terrainConformedY(item.position, terrain);
  return conformed;
}

/** Authored Y is clearance above local terrain, shared by editor/render/physics. */
export function terrainConformedY(position: ArrayLike<number>, terrain: TerrainField): number {
  return position[1] + terrain.heightAtWorld(position[0], position[2]);
}
