/**
 * Compile a structure graph into the sim's existing `CourseItem` shape so a
 * built structure collides and (later) renders through the same paths as
 * built-in elements. Pipes → cylinder colliders (axis = item-local Y, matching
 * the pipe's +Y axis); fittings → a small box hub at each junction. The graph
 * stays authoritative and serialized — these items are DERIVED, regenerated on
 * change, never persisted.
 *
 * Terrain: `CourseItem.position[1]` is CLEARANCE above the local terrain and
 * every consumer conforms per item, which would bend a rigid structure on a
 * slope. Pass `heightAt` and each emitted item's clearance is pre-compensated
 * (worldY − terrainY at the item's own x/z) so per-item conforming restores
 * the exact rigid world pose. Omitting `heightAt` assumes flat ground.
 */
import type { ColliderSpec, CourseItem } from '../course';
import { rotateVector } from '../course-transform';
import { resolveFitting } from './fittings';
import { type FabricFace, type Pipe, type Quat, type Structure } from './graph';
import { deserializeStructure, type SnapStructureJSON } from './serialize';
import { add, cross, dist, dot, normalize, scale, sub, type Vec3 } from './vec';

export type HeightAt = (x: number, z: number) => number;
const FLAT: HeightAt = () => 0;

/** Fabric panel thickness (m) and regulation-style 1 ft gate band width (m). */
export const FABRIC_THICKNESS = 0.02;
export const FABRIC_BAND = 0.3048;

/** Hamilton product a·b for [x,y,z,w] quaternions. */
export function quatMul(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

const yawOf = (q: Quat): number => {
  const f = rotateVector(q, [0, 0, -1]);
  return Math.atan2(-f[0], -f[2]);
};

/** Compose the structure root with a local pose → world pose. */
function worldPose(structure: Structure, localPos: Vec3, localQuat: Quat): { pos: Vec3; quat: Quat } {
  return {
    pos: add(structure.root.pos, rotateVector(structure.root.quat, localPos) as Vec3),
    quat: quatMul(structure.root.quat, localQuat),
  };
}

/** World position → CourseItem position (y becomes clearance above terrain). */
function clearancePos(pos: Vec3, heightAt: HeightAt): [number, number, number] {
  return [pos[0], pos[1] - heightAt(pos[0], pos[2]), pos[2]];
}

function pipeItem(structure: Structure, pipe: Pipe, heightAt: HeightAt): CourseItem {
  const { pos, quat } = worldPose(structure, pipe.pose.pos, pipe.pose.quat);
  const r = Math.max(0.01, pipe.diameter / 2);
  const collider: ColliderSpec = { kind: 'cylinder', center: [0, 0, 0], radius: r, height: Math.max(0.05, pipe.length) };
  return {
    id: `snap_${structure.id}_${pipe.id}`,
    type: 'wall',
    position: clearancePos(pos, heightAt),
    yaw: yawOf(quat),
    rotation: quat,
    size: Math.max(0.1, pipe.length),
    colliders: [collider],
  };
}

function fittingItem(structure: Structure, junctionId: string, heightAt: HeightAt): CourseItem | null {
  const junction = structure.junctions.get(junctionId);
  if (!junction) return null;
  const fitting = resolveFitting(structure, junction);
  const { pos, quat } = worldPose(structure, junction.position, fitting.orientation);
  // A representative pipe diameter for hub sizing (first connected pipe).
  const anyPipe = [...structure.pipes.values()][0];
  const hub = Math.max(0.03, (anyPipe?.diameter ?? 0.0334) * 1.6);
  return {
    id: `snap_fit_${structure.id}_${junction.id}`,
    type: 'wall',
    position: clearancePos(pos, heightAt),
    yaw: yawOf(quat),
    rotation: quat,
    size: hub,
    colliders: [{ kind: 'box', center: [0, 0, 0], size: [hub, hub, hub] }],
  };
}

/**
 * A fabric face compiles to REAL colliders — you crash into gate fabric — so
 * both renderers draw it through the same collider path everything else uses.
 * Only planar RECTANGLES (4 junctions, ~90° corners) compile: a wrong-shaped
 * invisible collider is worse than missing decoration, so anything else is
 * skipped (the editor reports it). 'gate' pattern = four border-band boxes
 * around an open aperture (recorded on the item); 'open' = true-size phantom
 * checkpoint; solid/checkered = one colliding panel.
 */
export function fabricItem(structure: Structure, face: FabricFace, heightAt: HeightAt): CourseItem | null {
  const points = face.cycleJunctionIds.map((id) => structure.junctions.get(id)?.position);
  if (points.length !== 4 || points.some((p) => !p)) return null;
  const [a, b, c, d] = points as Vec3[];
  const e0 = sub(b, a), e1 = sub(c, b), e2 = sub(d, c), e3 = sub(a, d);
  const rightAngles = [[e0, e1], [e1, e2], [e2, e3], [e3, e0]]
    .every(([u, v]) => Math.abs(dot(normalize(u), normalize(v))) < 0.12); // ~83–97°
  if (!rightAngles) return null;
  const width = Math.max(0.05, (dist(a, b) + dist(c, d)) / 2 - 2 * face.inset);
  const height = Math.max(0.05, (dist(b, c) + dist(d, a)) / 2 - 2 * face.inset);
  const centerLocal = scale([a[0] + b[0] + c[0] + d[0], a[1] + b[1] + c[1] + d[1], a[2] + b[2] + c[2] + d[2]], 0.25);
  const u = normalize(e0); // item-local X spans the width
  const n = normalize(cross(e0, e1)); // item-local Z is the panel normal
  const v = normalize(cross(n, u)); // item-local Y spans the height
  const quat = quatFromBasis(u, v, n);
  const colliders: ColliderSpec[] = [];
  const band = Math.min(FABRIC_BAND, 0.4 * Math.min(width, height) / 2);
  const open = face.pattern === 'open';
  if (open) {
    // Required by the course schema, but phantom items are skipped by both
    // physics and flight rendering. The editor draws its own green target.
    colliders.push({ kind: 'box', center: [0, 0, 0], size: [width, height, FABRIC_THICKNESS] });
  } else if (face.pattern === 'gate' && width > 3 * band && height > 3 * band) {
    colliders.push(
      { kind: 'box', center: [0, height / 2 - band / 2, 0], size: [width, band, FABRIC_THICKNESS] },
      { kind: 'box', center: [0, -(height / 2 - band / 2), 0], size: [width, band, FABRIC_THICKNESS] },
      { kind: 'box', center: [width / 2 - band / 2, 0, 0], size: [band, height - 2 * band, FABRIC_THICKNESS] },
      { kind: 'box', center: [-(width / 2 - band / 2), 0, 0], size: [band, height - 2 * band, FABRIC_THICKNESS] },
    );
  } else {
    colliders.push({ kind: 'box', center: [0, 0, 0], size: [width, height, FABRIC_THICKNESS] });
  }
  const { pos, quat: worldQuat } = worldPose(structure, centerLocal, quat);
  const gate = open || (face.pattern === 'gate' && width > 3 * band && height > 3 * band);
  return {
    id: `snap_fab_${structure.id}_${face.id}`,
    // A fabric ring with an open aperture is a real, raceable directional
    // gate — type 'gate' + aperture makes the existing RaceTracker time it.
    type: gate ? 'gate' : 'wall',
    position: clearancePos(pos, heightAt),
    yaw: yawOf(worldQuat),
    rotation: worldQuat,
    size: Math.max(width, height),
    colliders,
    ...(open ? { phantom: true } : {}),
    ...(gate
      ? { aperture: { width: open ? width : width - 2 * band, height: open ? height : height - 2 * band, center: [0, 0, 0] as [number, number, number] } }
      : {}),
  };
}

/** Unit-column rotation matrix [u v n] → quaternion (Shepperd's method). */
function quatFromBasis(u: Vec3, v: Vec3, n: Vec3): Quat {
  const m00 = u[0], m10 = u[1], m20 = u[2];
  const m01 = v[0], m11 = v[1], m21 = v[2];
  const m02 = n[0], m12 = n[1], m22 = n[2];
  const trace = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = s / 4; x = (m21 - m12) / s; y = (m02 - m20) / s; z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s; x = s / 4; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = s / 4; z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = s / 4;
  }
  const norm = Math.hypot(x, y, z, w) || 1;
  return [x / norm, y / norm, z / norm, w / norm];
}

/**
 * All derived collider-complete items for a structure: one per pipe, one per
 * non-trivial junction (2+ sockets), one per rectangular fabric face. Straight
 * couplers still get a hub so the joint is solid. Track-world space.
 */
export function compileStructure(structure: Structure, heightAt: HeightAt = FLAT): CourseItem[] {
  const items: CourseItem[] = [];
  for (const pipe of structure.pipes.values()) items.push(pipeItem(structure, pipe, heightAt));
  for (const junction of structure.junctions.values()) {
    if (junction.socketIds.length < 2) continue; // an open end needs no hub
    const item = fittingItem(structure, junction.id, heightAt);
    if (item) items.push(item);
  }
  for (const face of structure.fabricFaces) {
    const item = fabricItem(structure, face, heightAt);
    if (item) items.push(item);
  }
  return items;
}

/**
 * Flight-path entry point: compile every serialized structure in a track
 * package into derived course items. A malformed entry is skipped (package
 * validation upstream should have caught it) rather than sinking the track.
 */
export function compileStructures(
  structures: readonly SnapStructureJSON[] | undefined, heightAt: HeightAt = FLAT,
): CourseItem[] {
  const items: CourseItem[] = [];
  for (const json of structures ?? []) {
    try {
      items.push(...compileStructure(deserializeStructure(json), heightAt));
    } catch { /* skip invalid */ }
  }
  return items;
}
