/** Minimal Vec3 helpers for the snap builder. Quaternion application reuses
 * `rotateVector` from course-transform; this file only adds the vector algebra
 * that module lacks. All vectors are structure-local unless noted. */
export type Vec3 = [number, number, number];

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const dist = (a: Vec3, b: Vec3): number => length(sub(a, b));
export function normalize(a: Vec3): Vec3 {
  const n = length(a);
  return n > 1e-9 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
}
export const mid = (a: Vec3, b: Vec3): Vec3 => scale(add(a, b), 0.5);

/** Angle between two directions in degrees, clamped for numeric safety. */
export function angleDeg(a: Vec3, b: Vec3): number {
  const na = normalize(a), nb = normalize(b);
  const c = Math.max(-1, Math.min(1, dot(na, nb)));
  return (Math.acos(c) * 180) / Math.PI;
}

/** Are `a` and `b` within `eps` metres of each other (junction coincidence)? */
export const near = (a: Vec3, b: Vec3, eps: number): boolean => dist(a, b) < eps;
