/**
 * VelociDrone track importer — plaintext track JSON -> TrackPackage.
 *
 * A VelociDrone track is `{ gates: [...], barriers: [...] }` where every
 * object carries a `prefab` element id (see velocidrone-prefabs.ts) and a
 * fixed-point transform: pos in centimetres, rot as a [w,x,y,z] quaternion
 * ×1000, scale ×100. Divisors verified against VeloTrackEditToolbox (the
 * open-source VelociDrone track editor), mainwindow_transform.cpp — and
 * empirically: ÷100 puts this fixture's gates ~12 m apart (correct MultiGP
 * spacing) where ÷1000 stacked all 26 into a 2 m pile. Entries in `gates`
 * carry a checkpoint sequence number (`gate`) plus start/finish flags.
 *
 * Coordinate frame: VelociDrone is a Unity scene — LEFT-handed, Y-up,
 * metres. Our world is Three.js — RIGHT-handed, Y-up. The remap mirrors the
 * Z axis: positions (x, y, z) -> (x, y, -z); rotation quaternions transform
 * by conjugation with that mirror, (qx, qy, qz, qw) -> (-qx, -qy, qz, qw)
 * (and Unity's wxyz storage order becomes Three's xyzw). Proven by the
 * mirror-commutation round-trip in __tests__/velocidrone-import.test.ts.
 *
 * Mapping policy (logged per skip via onSkip):
 *  - checkpoint entries (the `gates` array) -> our 'gate' items, ordered by
 *    sequence number; the start/finish entry becomes the 'arch' that
 *    AuthoredRace requires at checkpointIds[0]. Invisible trigger prefabs
 *    are rendered as visible gates — raceability over fidelity.
 *  - Cones -> small 'pylon' items.
 *  - Block* barriers (1 m base cube, base-origin, non-uniformly scaled into
 *    walls/platforms) -> 'box' items with the scaled collider.
 *  - flag prefabs -> 'flag' items.
 *  - everything without trustworthy base dimensions (trees, cars, buildings,
 *    spline ControlCurves, carpets, props) is skipped and reported: a
 *    wrong-sized invisible collider hurts more than a missing decoration.
 */
import { gate, arch, type CourseItem } from './course';
import { rotateVector } from './course-transform';
import {
  createTrackPackage, MAX_TRACK_OBJECTS, newCourseObjectId, type TrackPackage,
} from './track-package';
import { VELOCIDRONE_MESHES } from './velocidrone-meshes';
import { VELOCIDRONE_PREFABS } from './velocidrone-prefabs';

interface VelocidroneTransform {
  pos: [number, number, number];
  /** [w, x, y, z] × 1000 */
  rot: [number, number, number, number];
  scale: [number, number, number];
}

export interface VelocidroneObject {
  prefab: number;
  trans: VelocidroneTransform;
  gate?: number;
  start?: boolean;
  finish?: boolean;
  lap1only?: boolean;
  /** Present on spline barriers (ControlCurve). */
  curve?: unknown;
}

export interface VelocidroneTrack {
  gates: VelocidroneObject[];
  barriers: VelocidroneObject[];
}

export interface VelocidroneSkip {
  prefab: number;
  name: string;
  type: string;
  reason: string;
}

export interface VelocidroneImportOptions {
  name?: string;
  onSkip?: (skip: VelocidroneSkip) => void;
}

const int3 = (value: unknown): value is [number, number, number] =>
  Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

function validObject(value: unknown): value is VelocidroneObject {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<VelocidroneObject>;
  return Number.isInteger(entry.prefab)
    && !!entry.trans && typeof entry.trans === 'object'
    && int3(entry.trans.pos) && int3(entry.trans.scale)
    && Array.isArray(entry.trans.rot) && entry.trans.rot.length === 4
    && entry.trans.rot.every(Number.isFinite);
}

/** Structural sniff so the import UI can route VelociDrone JSON here. */
export function isVelocidroneTrack(value: unknown): value is VelocidroneTrack {
  if (!value || typeof value !== 'object') return false;
  const track = value as Partial<VelocidroneTrack>;
  return Array.isArray(track.gates) && Array.isArray(track.barriers)
    && track.gates.length > 0
    && track.gates.every(validObject) && track.barriers.every(validObject);
}

/** cm -> m and Unity Z-mirror in one step. */
export function convertPosition(raw: readonly number[]): [number, number, number] {
  return [raw[0] / 100, raw[1] / 100, -raw[2] / 100];
}

/** Unity [w,x,y,z]×1000 -> Three [x,y,z,w] unit quaternion, handedness-flipped. */
export function convertRotation(raw: readonly number[]): [number, number, number, number] {
  const w = raw[0] / 1000, x = raw[1] / 1000, y = raw[2] / 1000, z = raw[3] / 1000;
  const n = Math.hypot(x, y, z, w) || 1;
  return [-x / n, -y / n, z / n, w / n];
}

const YAW_ONLY_EPS = 1e-3;

/** Heading of the converted orientation's flight axis, for CourseItem.yaw. */
function yawOf(q: readonly number[]): number {
  const forward = rotateVector(q, [0, 0, -1]);
  const flat = Math.hypot(forward[0], forward[2]);
  // Degenerate (aperture facing straight up/down): fall back to the local
  // up axis projection so the start grid still gets a stable heading.
  const heading = flat > 1e-6 ? forward : rotateVector(q, [0, 1, 0]);
  return Math.atan2(-heading[0], -heading[2]);
}

function poseItem(item: CourseItem, entry: VelocidroneObject): CourseItem {
  const position = convertPosition(entry.trans.pos);
  const rotation = convertRotation(entry.trans.rot);
  item.id = newCourseObjectId();
  item.position = position;
  item.yaw = yawOf(rotation);
  // Keep plain yaw items in the legacy yaw-only form the editor handles best.
  if (Math.abs(rotation[0]) > YAW_ONLY_EPS || Math.abs(rotation[2]) > YAW_ONLY_EPS) {
    item.rotation = rotation;
  }
  return item;
}

/** VelociDrone checkpoint +Z -> CourseItem checkpoint -Z. */
function checkpointPoseItem(item: CourseItem, entry: VelocidroneObject): CourseItem {
  const [w, x, y, z] = entry.trans.rot;
  return poseItem(item, {
    ...entry,
    // q * 180° local-Y, still in VelociDrone's stored [w,x,y,z] order.
    trans: { ...entry.trans, rot: [-y, -z, w, x] },
  });
}

/**
 * VelociDrone flag checkpoints share the same pose conversion as gates, but
 * do not have one universal enforced entry side.
 */
function checkpointPoseForPrefab(
  item: CourseItem, entry: VelocidroneObject, prefabName: string,
): CourseItem {
  const isFlag = /Flag/i.test(prefabName);
  if (isFlag) item.bidirectional = true;
  return checkpointPoseItem(item, entry);
}

/**
 * VelociDrone's stored scale is normalized per prefab (visible gates default
 * to 100, invisible trigger poles to 10000, ...), and the plaintext JSON does
 * not carry each prefab's base. For checkpoints we therefore size from the
 * prefab NAME and only apply scale RELATIVE to that prefab's most common
 * value within this track, clamped so a weird outlier can't produce a 400 m
 * gate.
 */
function relativeScale(entry: VelocidroneObject, modal: number): number {
  const ratio = entry.trans.scale[0] / (modal || 100);
  return Math.min(3, Math.max(0.5, ratio));
}

/** Most common X scale per prefab across the track's checkpoints. */
function modalScales(entries: readonly VelocidroneObject[]): Map<number, number> {
  const byPrefab = new Map<number, number[]>();
  for (const entry of entries) {
    const list = byPrefab.get(entry.prefab) ?? [];
    list.push(entry.trans.scale[0]);
    byPrefab.set(entry.prefab, list);
  }
  return new Map([...byPrefab].map(([prefab, values]) => {
    values.sort((a, b) => a - b);
    return [prefab, values[Math.floor(values.length / 2)]];
  }));
}

/** Checkpoint aperture in metres, from the prefab's known real-world size. */
function apertureFor(name: string, entry: VelocidroneObject, modal: number): number {
  // MGP flag/pole checkpoints are ~4 m wide crossings; square gates are the
  // MultiGP 5 ft (1.52 m) aperture unless the name says otherwise.
  const base = /4M|Flag|Big|Large/i.test(name) ? 4 : 1.52;
  return base * relativeScale(entry, modal);
}

/**
 * Half-extent of an invisible direction checkpoint's square aperture, m.
 * VelociDrone's invisible-checkpoint prefabs carry no mesh, so their exact
 * trigger size is not recoverable; position and orientation do the
 * direction-forcing, and a generous square plane reliably catches the line.
 */
const INVISIBLE_CHECKPOINT_HALF = 2;

function invisibleCheckpointItem(entry: VelocidroneObject, isStart: boolean): CourseItem {
  const half = INVISIBLE_CHECKPOINT_HALF;
  const side = half * 2;
  return checkpointPoseItem({
    type: isStart ? 'arch' : 'gate',
    position: [0, 0, 0], yaw: 0,
    size: side,
    phantom: true,
    aperture: { width: side, height: side, center: [0, half, 0] },
    // Schema requires a collider; a tiny placeholder at the plane centre that
    // physics skips for phantom items (never built into the Rapier world).
    colliders: [{ kind: 'box', center: [0, half, 0], size: [0.05, 0.05, 0.05] }],
  }, entry);
}

function checkpointItem(entry: VelocidroneObject, isStart: boolean, modal: number): CourseItem {
  const prefab = VELOCIDRONE_PREFABS.get(entry.prefab);
  // VelociDrone's invisible-type checkpoints are pass-through direction
  // triggers, not solid gates: emit a phantom checkpoint.
  if (prefab?.type === 'Invisible') return invisibleCheckpointItem(entry, isStart);
  // Authentic asset available: real mesh with measured colliders/aperture.
  // Scaled instances fall back to the primitive path — the GLB and its
  // measured colliders are only exact at 1x.
  const meshSpec = prefab ? VELOCIDRONE_MESHES[prefab.name] : undefined;
  // A checkpoint needs a crossing aperture; only mesh the gate when the asset
  // manifest carries one. Scaled instances fall back to the primitive path —
  // the GLB and its measured colliders are only exact at 1x.
  if (meshSpec?.aperture && Math.abs(relativeScale(entry, modal) - 1) < 0.05) {
    return checkpointPoseForPrefab({
      type: isStart ? 'arch' : 'gate',
      position: [0, 0, 0],
      yaw: 0,
      size: meshSpec.aperture.width,
      mesh: prefab!.name,
      aperture: { ...meshSpec.aperture, center: [...meshSpec.aperture.center] },
      colliders: meshSpec.colliders.map((c) => c.kind === 'box'
        ? { ...c, center: [...c.center], size: [...c.size] }
        : { ...c, center: [...c.center] }),
    }, entry, prefab!.name);
  }
  const aperture = apertureFor(prefab?.name ?? '', entry, modal);
  if (isStart) {
    // AuthoredRace requires an 'arch' at checkpointIds[0]. Keep the towers
    // low so a converted 5 ft gate does not become a monument.
    return checkpointPoseForPrefab(
      arch(0, 0, 0, aperture, Math.max(2.5, aperture * 1.1)),
      entry,
      prefab?.name ?? '',
    );
  }
  const hCenter = Math.max(aperture / 2 + 0.6, 1.31);
  return checkpointPoseForPrefab(gate(0, 0, 0, aperture, hCenter), entry, prefab?.name ?? '');
}

/** Scale a manifest's measured colliders by a uniform instance factor. */
function scaledColliders(colliders: readonly CourseItem['colliders'][number][], s: number): CourseItem['colliders'] {
  return colliders.map((c) => c.kind === 'box'
    ? { kind: 'box', center: [c.center[0] * s, c.center[1] * s, c.center[2] * s], size: [c.size[0] * s, c.size[1] * s, c.size[2] * s] }
    : { kind: 'cylinder', center: [c.center[0] * s, c.center[1] * s, c.center[2] * s], radius: c.radius * s, height: c.height * s });
}

function barrierItem(entry: VelocidroneObject, skip: (reason: string) => void): CourseItem | null {
  const prefab = VELOCIDRONE_PREFABS.get(entry.prefab);
  if (!prefab) { skip('unknown prefab id'); return null; }
  if (entry.curve !== undefined || prefab.type === 'Tools') { skip('spline barrier'); return null; }
  const [sx, sy, sz] = entry.trans.scale.map((value) => value / 100);

  // Blocks are 1 m cubes stretched per-axis into walls/platforms — the exact
  // scaled primitive is authentic, so they never take the mesh path.
  if (/^Block/.test(prefab.name)) {
    return poseItem({
      type: 'box', position: [0, 0, 0], yaw: 0, size: Math.max(0.06, Math.max(sx, sy, sz)),
      colliders: [{ kind: 'box', center: [0, sy / 2, 0], size: [Math.max(0.05, sx), Math.max(0.05, sy), Math.max(0.05, sz)] }],
    }, entry);
  }

  // Real asset with measured colliders, placed at a near-uniform instance
  // scale: draw the authentic mesh and scale its baked colliders to match.
  const meshSpec = VELOCIDRONE_MESHES[prefab.name];
  const uniform = Math.min(sx, sy, sz) > 0.01 && Math.max(sx, sy, sz) / Math.min(sx, sy, sz) < 1.15;
  if (meshSpec?.colliders.length && uniform) {
    const s = (sx + sy + sz) / 3;
    const colliders = scaledColliders(meshSpec.colliders, s);
    if (colliders.length > 32) colliders.length = 32;
    return poseItem({
      type: prefab.type === 'Cones' ? 'pylon' : 'box',
      position: [0, 0, 0], yaw: 0, size: Math.max(0.06, meshSpec.sizeM * s),
      mesh: prefab.name, meshScale: s, colliders,
    }, entry);
  }

  // No usable mesh: fall back to primitives for the shapes we can size.
  if (prefab.type === 'Cones') {
    const height = Math.max(0.1, 0.5 * sy);
    return poseItem({
      type: 'pylon', position: [0, 0, 0], yaw: 0, size: height,
      colliders: [{ kind: 'cylinder', center: [0, height / 2, 0], radius: Math.max(0.06, 0.18 * sx), height }],
    }, entry);
  }
  if (/Flag/i.test(prefab.name)) {
    const height = Math.max(0.5, 4 * sy);
    return poseItem({
      type: 'flag', position: [0, 0, 0], yaw: 0, size: height,
      colliders: [{ kind: 'cylinder', center: [0, height / 2, 0], radius: 0.04, height }],
    }, entry);
  }
  skip(`no usable mesh or dimensions for ${prefab.type} prefab (scale ${sx.toFixed(1)}/${sy.toFixed(1)}/${sz.toFixed(1)})`);
  return null;
}

export function importVelocidroneTrack(json: unknown, options: VelocidroneImportOptions = {}): TrackPackage {
  if (!isVelocidroneTrack(json)) throw new Error('not a VelociDrone track (expected plaintext gates/barriers JSON)');

  const skips: VelocidroneSkip[] = [];
  const report = (entry: VelocidroneObject, reason: string): void => {
    const prefab = VELOCIDRONE_PREFABS.get(entry.prefab);
    const skip = { prefab: entry.prefab, name: prefab?.name ?? 'unknown', type: prefab?.type ?? 'unknown', reason };
    skips.push(skip);
    options.onSkip?.(skip);
  };

  const numbered = json.gates.filter((entry) => Number.isInteger(entry.gate));
  if (numbered.length < 2) throw new Error('VelociDrone track has no checkpoint sequence');
  const startEntry = numbered.find((entry) => entry.start || entry.finish)
    ?? numbered.reduce((low, entry) => (entry.gate! < low.gate! ? entry : low));

  const seen = new Set<number>([startEntry.gate!]);
  const rest = numbered
    .filter((entry) => {
      if (entry === startEntry) return false;
      if (seen.has(entry.gate!)) { report(entry, `duplicate checkpoint number ${entry.gate}`); return false; }
      seen.add(entry.gate!);
      return true;
    })
    .sort((a, b) => a.gate! - b.gate!);

  const modal = modalScales(numbered);
  const checkpoints = [
    checkpointItem(startEntry, true, modal.get(startEntry.prefab)!),
    ...rest.map((entry) => checkpointItem(entry, false, modal.get(entry.prefab)!)),
  ];
  const obstacleBudget = Math.max(0, MAX_TRACK_OBJECTS - checkpoints.length);
  const obstacles: CourseItem[] = [];
  for (const entry of json.barriers) {
    const item = barrierItem(entry, (reason) => report(entry, reason));
    if (!item) continue;
    if (obstacles.length < obstacleBudget) obstacles.push(item);
    else report(entry, `track object limit (${MAX_TRACK_OBJECTS}); extra scenery omitted`);
  }

  const course = [...checkpoints, ...obstacles];

  return createTrackPackage(options.name ?? 'VelociDrone Import', course, undefined, {
    laps: 3,
    checkpointIds: checkpoints.map((item) => item.id!),
    startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 },
  });
}
