import type { CourseItem } from './course';

/** Three.js-compatible quaternion order: [x, y, z, w]. */
export type CourseQuaternion = [number, number, number, number];
export type CourseVector = [number, number, number];

export function yawQuaternion(yaw: number): CourseQuaternion {
  return [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
}

export function normalizedQuaternion(value: readonly number[]): CourseQuaternion {
  const n = Math.hypot(value[0], value[1], value[2], value[3]);
  if (!(n > 1e-9)) return [0, 0, 0, 1];
  return [value[0] / n, value[1] / n, value[2] / n, value[3] / n];
}

/** Full authored orientation, falling back to the legacy yaw field. */
export function itemQuaternion(item: Pick<CourseItem, 'yaw' | 'rotation'>): CourseQuaternion {
  return item.rotation ? normalizedQuaternion(item.rotation) : yawQuaternion(item.yaw);
}

export function rotateVector(qRaw: readonly number[], v: ArrayLike<number>): CourseVector {
  const [x, y, z, w] = qRaw;
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + y * tz - z * ty,
    vy + w * ty + z * tx - x * tz,
    vz + w * tz + x * ty - y * tx,
  ];
}

export function inverseRotateVector(q: readonly number[], v: ArrayLike<number>): CourseVector {
  return rotateVector([-q[0], -q[1], -q[2], q[3]], v);
}

export function localToWorld(item: Pick<CourseItem, 'position' | 'yaw' | 'rotation'>, local: ArrayLike<number>): CourseVector {
  const v = rotateVector(itemQuaternion(item), local);
  return [v[0] + item.position[0], v[1] + item.position[1], v[2] + item.position[2]];
}

export function worldToLocal(item: Pick<CourseItem, 'position' | 'yaw' | 'rotation'>, world: ArrayLike<number>): CourseVector {
  return inverseRotateVector(itemQuaternion(item), [
    world[0] - item.position[0], world[1] - item.position[1], world[2] - item.position[2],
  ]);
}

/** Item-local right/up/forward (-Z) axes expressed in Three world space. */
export function itemAxes(item: Pick<CourseItem, 'yaw' | 'rotation'>): {
  right: CourseVector; up: CourseVector; forward: CourseVector;
} {
  const q = itemQuaternion(item);
  return {
    right: rotateVector(q, [1, 0, 0]),
    up: rotateVector(q, [0, 1, 0]),
    forward: rotateVector(q, [0, 0, -1]),
  };
}
