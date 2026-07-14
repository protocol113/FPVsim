/**
 * Compile a structure graph into the sim's existing `CourseItem` shape so a
 * built structure collides and (later) renders through the same paths as
 * built-in elements. Pipes → cylinder colliders (axis = item-local Y, matching
 * the pipe's +Y axis); fittings → a small box hub at each junction. The graph
 * stays authoritative and serialized — these items are DERIVED, regenerated on
 * change, never persisted.
 */
import type { ColliderSpec, CourseItem } from '../course';
import { rotateVector } from '../course-transform';
import { resolveFitting } from './fittings';
import { type Pipe, type Quat, type Structure } from './graph';
import { add, type Vec3 } from './vec';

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

function pipeItem(structure: Structure, pipe: Pipe): CourseItem {
  const { pos, quat } = worldPose(structure, pipe.pose.pos, pipe.pose.quat);
  const r = Math.max(0.01, pipe.diameter / 2);
  const collider: ColliderSpec = { kind: 'cylinder', center: [0, 0, 0], radius: r, height: Math.max(0.05, pipe.length) };
  return {
    id: `snap_${pipe.id}`,
    type: 'wall',
    position: pos,
    yaw: yawOf(quat),
    rotation: quat,
    size: Math.max(0.1, pipe.length),
    colliders: [collider],
  };
}

function fittingItem(structure: Structure, junctionId: string): CourseItem | null {
  const junction = structure.junctions.get(junctionId);
  if (!junction) return null;
  const fitting = resolveFitting(structure, junction);
  const { pos, quat } = worldPose(structure, junction.position, fitting.orientation);
  // A representative pipe diameter for hub sizing (first connected pipe).
  const anyPipe = [...structure.pipes.values()][0];
  const hub = Math.max(0.03, (anyPipe?.diameter ?? 0.0334) * 1.6);
  return {
    id: `snap_fit_${junction.id}`,
    type: 'wall',
    position: pos,
    yaw: yawOf(quat),
    rotation: quat,
    size: hub,
    colliders: [{ kind: 'box', center: [0, 0, 0], size: [hub, hub, hub] }],
  };
}

/**
 * All derived collider-complete items for a structure: one per pipe, one per
 * non-trivial junction (2+ sockets). Straight couplers still get a hub so the
 * joint is solid. Returns items in track-world space.
 */
export function compileStructure(structure: Structure): CourseItem[] {
  const items: CourseItem[] = [];
  for (const pipe of structure.pipes.values()) items.push(pipeItem(structure, pipe));
  for (const junction of structure.junctions.values()) {
    if (junction.socketIds.length < 2) continue; // an open end needs no hub
    const item = fittingItem(structure, junction.id);
    if (item) items.push(item);
  }
  return items;
}
