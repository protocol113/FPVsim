import {
  COURSE_ASSET_CATALOG, cloneCourse, type ColliderSpec, type CourseAssetId, type CourseItem,
} from './course';
import { compileStructures } from './snap/compile';
import { isSnapStructureJSON, type SnapStructureJSON } from './snap/serialize';
import { DEFAULT_TERRAIN, isTerrainSettings, type TerrainSettings } from './terrain';

export const TRACK_PACKAGE_VERSION = 8 as const;
export const MAX_TRACK_OBJECTS = 500;
export const MAX_TRACK_NAME_LENGTH = 80;
export const MAX_TRACK_STRUCTURES = 40;
/** Combined pipe budget across all snap structures (physics collider count). */
export const MAX_STRUCTURE_PIPES = 800;

export interface RaceStartGrid {
  slots: number;
  spacingM: number;
  setbackM: number;
}

export interface AuthoredRace {
  laps: number;
  /** First entry is the start/finish arch; the rest are ordered gates. */
  checkpointIds: string[];
  startGrid: RaceStartGrid;
}

export interface TrackPackage {
  format: 'fpvsim-track';
  version: typeof TRACK_PACKAGE_VERSION;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  course: CourseItem[];
  race: AuthoredRace | null;
  /** Landscape is part of the authored/shared track, not recipient preference. */
  terrain: TerrainSettings;
  /**
   * Snap-built PVC structures (v8+). The GRAPH is the serialized truth;
   * colliders/fittings re-derive at load via snap/compile. Absent or empty ⇒
   * none, so every pre-v8 track loads unchanged.
   */
  structures?: SnapStructureJSON[];
}

const OBJECT_ID = /^[a-zA-Z0-9_-]{6,80}$/;

export function newCourseObjectId(): string {
  return `obj_${crypto.randomUUID().replaceAll('-', '')}`;
}

/** Deep-clone a course and ensure identities are present and unique. */
export function identifyCourse(course: readonly CourseItem[]): CourseItem[] {
  const identified = cloneCourse(course);
  const seen = new Set<string>();
  for (const item of identified) {
    if (!item.id || !OBJECT_ID.test(item.id) || seen.has(item.id)) item.id = newCourseObjectId();
    seen.add(item.id);
  }
  return identified;
}

/** IDs for the conservative first-arch/first-circuit legacy route. */
export function inferRaceCheckpointIds(course: readonly CourseItem[]): string[] {
  const start = course.findIndex((item) => item.type === 'arch' && item.id);
  if (start < 0) return [];
  const ids = [course[start].id!];
  for (let i = start + 1; i < course.length; i++) {
    if (course[i].type === 'arch') break;
    if (course[i].type === 'gate' && course[i].id) ids.push(course[i].id!);
  }
  return ids.length >= 2 ? ids : [];
}

const ITEM_TYPES = new Set<CourseItem['type']>(['gate', 'flag', 'pylon', 'box', 'arch', 'wall', 'hurdle']);
const ASSET_IDS = new Set<CourseAssetId>(COURSE_ASSET_CATALOG.map(({ id }) => id));
const finite = (value: unknown, limit = 2_000): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;

function validVector(value: unknown, length: number, positive = false): value is number[] {
  return Array.isArray(value) && value.length === length
    && value.every((entry) => finite(entry) && (!positive || entry > 0.005));
}

function validRotation(value: unknown): value is [number, number, number, number] {
  return validVector(value, 4) && Math.abs(Math.hypot(...value) - 1) <= 0.01;
}

const MESH_NAME = /^[A-Za-z0-9 _-]{1,64}$/;

function validAperture(value: unknown): value is NonNullable<CourseItem['aperture']> {
  if (!value || typeof value !== 'object') return false;
  const aperture = value as Partial<NonNullable<CourseItem['aperture']>>;
  return finite(aperture.width, 200) && aperture.width! > 0.05
    && finite(aperture.height, 200) && aperture.height! > 0.05
    && validVector(aperture.center, 3);
}

function validCollider(value: unknown): value is ColliderSpec {
  if (!value || typeof value !== 'object') return false;
  const collider = value as Partial<ColliderSpec>;
  if (!validVector(collider.center, 3)) return false;
  if (collider.kind === 'box') return validVector(collider.size, 3, true);
  return collider.kind === 'cylinder' && finite(collider.radius, 100) && collider.radius > 0.005
    && finite(collider.height, 200) && collider.height > 0.005;
}

export function validCourse(value: unknown): value is CourseItem[] {
  if (!Array.isArray(value) || value.length > MAX_TRACK_OBJECTS) return false;
  return value.every((raw) => {
    if (!raw || typeof raw !== 'object') return false;
    const item = raw as Partial<CourseItem>;
    return ITEM_TYPES.has(item.type as CourseItem['type'])
      && (item.id === undefined || (typeof item.id === 'string' && OBJECT_ID.test(item.id)))
      && (item.assetId === undefined || ASSET_IDS.has(item.assetId as CourseAssetId))
      && validVector(item.position, 3)
      && finite(item.yaw, Math.PI * 200)
      && (item.rotation === undefined || validRotation(item.rotation))
      && finite(item.size, 200) && item.size > 0.05
      && (item.mesh === undefined || (typeof item.mesh === 'string' && MESH_NAME.test(item.mesh)))
      && (item.meshScale === undefined || (finite(item.meshScale, 200) && item.meshScale > 0.01))
      && (item.phantom === undefined || typeof item.phantom === 'boolean')
      && (item.bidirectional === undefined || typeof item.bidirectional === 'boolean')
      && (item.aperture === undefined || validAperture(item.aperture))
      && Array.isArray(item.colliders) && item.colliders.length > 0 && item.colliders.length <= 32
      && item.colliders.every(validCollider);
  });
}

export function validAuthoredRace(
  value: unknown, course: readonly CourseItem[],
  structures: readonly SnapStructureJSON[] = [],
): value is AuthoredRace {
  if (!value || typeof value !== 'object') return false;
  const race = value as Partial<AuthoredRace>;
  if (!Number.isInteger(race.laps) || race.laps! < 1 || race.laps! > 99) return false;
  if (!race.startGrid || !Number.isInteger(race.startGrid.slots)
    || race.startGrid.slots < 1 || race.startGrid.slots > 16
    || !finite(race.startGrid.spacingM, 20) || race.startGrid.spacingM < 0.5
    || !finite(race.startGrid.setbackM, 100) || race.startGrid.setbackM < 1) return false;
  if (!Array.isArray(race.checkpointIds) || race.checkpointIds.length < 2 || race.checkpointIds.length > 200
    || new Set(race.checkpointIds).size !== race.checkpointIds.length) return false;
  const courseIds = course.map((item) => item.id);
  if (courseIds.some((id) => typeof id !== 'string') || new Set(courseIds).size !== course.length) return false;
  // Snap fabric gates are raceable checkpoints; a route may reference their
  // derived ids, so validity is judged against the same combined scope every
  // consumer (worker, relay) actually races on.
  const combined = structures.length > 0 ? [...course, ...compileStructures(structures)] : course;
  const byId = new Map(combined.map((item) => [item.id, item]));
  return race.checkpointIds.every((id, index) => {
    if (typeof id !== 'string') return false;
    const item = byId.get(id);
    return index === 0 ? item?.type === 'arch' : item?.type === 'gate';
  });
}

function cloneRace(race: AuthoredRace | null | undefined): AuthoredRace | null {
  return race ? { ...race, checkpointIds: [...race.checkpointIds], startGrid: { ...race.startGrid } } : null;
}

export function validStructures(value: unknown): value is SnapStructureJSON[] {
  if (!Array.isArray(value) || value.length > MAX_TRACK_STRUCTURES) return false;
  if (!value.every(isSnapStructureJSON)) return false;
  const pipes = value.reduce((total, entry) => total + entry.pipes.length, 0);
  return pipes <= MAX_STRUCTURE_PIPES;
}

function cloneStructures(structures: readonly SnapStructureJSON[] | undefined): SnapStructureJSON[] {
  return (structures ?? []).map((entry) => structuredClone(entry));
}

function cleanName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().slice(0, MAX_TRACK_NAME_LENGTH) : '';
  return name || 'Untitled Track';
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

export function parseTrackPackage(value: unknown): TrackPackage {
  if (!value || typeof value !== 'object') throw new Error('track package must be an object');
  const raw = value as {
    format?: unknown; version?: unknown; id?: unknown; name?: unknown;
    createdAt?: unknown; updatedAt?: unknown; course?: unknown; race?: unknown; terrain?: unknown;
    structures?: unknown;
  };

  // Import the original editor's version-1 JSON shape as a deliberate legacy
  // migration. New exports always include the format marker and metadata.
  if (!raw.format && validCourse(raw.course)) {
    return createTrackPackage(cleanName(raw.name), raw.course);
  }
  if (raw.format !== 'fpvsim-track'
    || ![1, 2, 3, 4, 5, 6, 7, TRACK_PACKAGE_VERSION].includes(raw.version as number)) {
    throw new Error('unsupported track format');
  }
  if (typeof raw.id !== 'string' || !OBJECT_ID.test(raw.id)) throw new Error('invalid track id');
  if (!validDate(raw.createdAt) || !validDate(raw.updatedAt)) throw new Error('invalid track timestamp');
  if (!validCourse(raw.course)) throw new Error('invalid track geometry');
  const course = identifyCourse(raw.course);
  const structures = (typeof raw.version === 'number' && raw.version >= 8)
    && raw.structures !== undefined
    ? (validStructures(raw.structures) ? cloneStructures(raw.structures)
      : (() => { throw new Error('invalid snap structures'); })())
    : [];
  const race = (typeof raw.version === 'number' && raw.version >= 2)
    && raw.race !== null && raw.race !== undefined
    ? (validAuthoredRace(raw.race, course, structures) ? cloneRace(raw.race) : (() => { throw new Error('invalid race definition'); })())
    : null;
  return {
    format: 'fpvsim-track', version: TRACK_PACKAGE_VERSION, id: raw.id,
    name: cleanName(raw.name), createdAt: raw.createdAt, updatedAt: raw.updatedAt,
    course, race,
    terrain: typeof raw.version === 'number' && raw.version >= 4
      ? (isTerrainSettings(raw.terrain) ? { ...raw.terrain } : (() => { throw new Error('invalid terrain'); })())
      : { ...DEFAULT_TERRAIN },
    structures,
  };
}

export function createTrackPackage(
  name: string,
  course: readonly CourseItem[],
  previous?: TrackPackage,
  race: AuthoredRace | null = previous?.race ?? null,
  terrain: TerrainSettings = previous?.terrain ?? DEFAULT_TERRAIN,
  structures: readonly SnapStructureJSON[] = previous?.structures ?? [],
): TrackPackage {
  if (!validCourse(course)) throw new Error('invalid track geometry');
  const identified = identifyCourse(course);
  if (!validStructures([...structures])) throw new Error('invalid snap structures');
  if (race && !validAuthoredRace(race, identified, structures)) throw new Error('invalid race definition');
  if (!isTerrainSettings(terrain)) throw new Error('invalid terrain');
  const now = new Date().toISOString();
  return {
    format: 'fpvsim-track', version: TRACK_PACKAGE_VERSION,
    id: previous?.id ?? crypto.randomUUID().replaceAll('-', ''), name: cleanName(name),
    createdAt: previous?.createdAt ?? now, updatedAt: now, course: identified, race: cloneRace(race),
    terrain: { ...terrain },
    structures: cloneStructures(structures),
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[a-zA-Z0-9_-]+$/.test(value) || value.length > 200_000) throw new Error('invalid share code');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function transform(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  // Start draining before writing. Larger tracks can exceed the stream's
  // internal high-water mark and deadlock if write() is awaited first.
  const output = new Response(stream.readable).arrayBuffer();
  const writer = stream.writable.getWriter();
  // TS models a Uint8Array as potentially SharedArrayBuffer-backed, while the
  // browser compression streams require an ordinary transferable buffer.
  await writer.write(new Uint8Array(bytes));
  await writer.close();
  return new Uint8Array(await output);
}

/** A self-contained, serverless share code suitable for a URL fragment. */
export async function encodeTrackShare(track: TrackPackage): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(parseTrackPackage(track)));
  return bytesToBase64Url(await transform(json, new CompressionStream('gzip')));
}

export async function decodeTrackShare(code: string): Promise<TrackPackage> {
  const compressed = base64UrlToBytes(code);
  const json = await transform(compressed, new DecompressionStream('gzip'));
  if (json.byteLength > 2_000_000) throw new Error('shared track is too large');
  return parseTrackPackage(JSON.parse(new TextDecoder().decode(json)));
}

export function trackDownloadName(name: string): string {
  return `${cleanName(name).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'track'}.fpvtrack.json`;
}
