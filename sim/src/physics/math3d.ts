/**
 * Minimal allocation-free 3D math for the physics core.
 * Vectors are number[3], quaternions number[4] as [w,x,y,z].
 * All mutating functions write into `out` and return it.
 */

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number]; // w,x,y,z

export const v3 = (x = 0, y = 0, z = 0): Vec3 => [x, y, z];
export const q1 = (): Quat => [1, 0, 0, 0];

export function vSet(out: Vec3, x: number, y: number, z: number): Vec3 {
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function vCopy(out: Vec3, a: Vec3): Vec3 {
  out[0] = a[0];
  out[1] = a[1];
  out[2] = a[2];
  return out;
}

export function vAdd(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  return vSet(out, a[0] + b[0], a[1] + b[1], a[2] + b[2]);
}

export function vAddScaled(out: Vec3, a: Vec3, b: Vec3, s: number): Vec3 {
  return vSet(out, a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s);
}

export function vSub(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  return vSet(out, a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function vScale(out: Vec3, a: Vec3, s: number): Vec3 {
  return vSet(out, a[0] * s, a[1] * s, a[2] * s);
}

export function vCross(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  return vSet(out, x, y, z);
}

export function vDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function vZero(out: Vec3): Vec3 {
  return vSet(out, 0, 0, 0);
}

/** Rotate vector by quaternion (body->world if q is body->world). */
export function qRotate(out: Vec3, q: Quat, a: Vec3): Vec3 {
  const [w, x, y, z] = q;
  // t = 2 q_vec × a
  const tx = 2 * (y * a[2] - z * a[1]);
  const ty = 2 * (z * a[0] - x * a[2]);
  const tz = 2 * (x * a[1] - y * a[0]);
  // out = a + w t + q_vec × t
  return vSet(
    out,
    a[0] + w * tx + (y * tz - z * ty),
    a[1] + w * ty + (z * tx - x * tz),
    a[2] + w * tz + (x * ty - y * tx),
  );
}

/** Rotate vector by the conjugate of q (world->body if q is body->world). */
export function qRotateInv(out: Vec3, q: Quat, a: Vec3): Vec3 {
  const [w, x, y, z] = q;
  const tx = 2 * (-y * a[2] + z * a[1]);
  const ty = 2 * (-z * a[0] + x * a[2]);
  const tz = 2 * (-x * a[1] + y * a[0]);
  return vSet(
    out,
    a[0] + w * tx + (-y * tz + z * ty),
    a[1] + w * ty + (-z * tx + x * tz),
    a[2] + w * tz + (-x * ty + y * tx),
  );
}

/** q̇ = ½ q ⊗ (0, ω); integrate in place with dt then normalize. */
export function qIntegrate(q: Quat, omegaBody: Vec3, dt: number): Quat {
  const [w, x, y, z] = q;
  const [ox, oy, oz] = omegaBody;
  const hw = -0.5 * (x * ox + y * oy + z * oz);
  const hx = 0.5 * (w * ox + y * oz - z * oy);
  const hy = 0.5 * (w * oy + z * ox - x * oz);
  const hz = 0.5 * (w * oz + x * oy - y * ox);
  q[0] = w + hw * dt;
  q[1] = x + hx * dt;
  q[2] = y + hy * dt;
  q[3] = z + hz * dt;
  return qNormalize(q);
}

export function qNormalize(q: Quat): Quat {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (n > 0) {
    q[0] /= n;
    q[1] /= n;
    q[2] /= n;
    q[3] /= n;
  } else {
    q[0] = 1;
    q[1] = q[2] = q[3] = 0;
  }
  return q;
}

export function qSet(out: Quat, w: number, x: number, y: number, z: number): Quat {
  out[0] = w;
  out[1] = x;
  out[2] = y;
  out[3] = z;
  return out;
}

export function qCopy(out: Quat, a: Quat): Quat {
  out[0] = a[0];
  out[1] = a[1];
  out[2] = a[2];
  out[3] = a[3];
  return out;
}
