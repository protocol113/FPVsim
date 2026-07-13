import type { PilotSnapshot, QuatTuple, Vec3Tuple } from './protocol';

export interface RemotePose {
  position: Vec3Tuple;
  rotation: QuatTuple;
  armed: boolean;
  crashed: boolean;
  stale: boolean;
}

interface TimedSnapshot { snapshot: PilotSnapshot; receivedAtMs: number }

const mix3 = (a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

function slerp(a: QuatTuple, bInput: QuatTuple, t: number): QuatTuple {
  let b: QuatTuple = bInput;
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (dot < 0) { b = [-b[0], -b[1], -b[2], -b[3]]; dot = -dot; }
  if (dot > 0.9995) {
    const q = a.map((value, i) => value + (b[i] - value) * t) as unknown as number[];
    const norm = Math.hypot(...q) || 1;
    return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return [a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb, a[2] * wa + b[2] * wb, a[3] * wa + b[3] * wb];
}

function advanceRotation(q: QuatTuple, omega: Vec3Tuple, dt: number): QuatTuple {
  const [w, x, y, z] = q;
  const [ox, oy, oz] = omega;
  const next: QuatTuple = [
    w + 0.5 * (-x * ox - y * oy - z * oz) * dt,
    x + 0.5 * (w * ox + y * oz - z * oy) * dt,
    y + 0.5 * (w * oy + z * ox - x * oz) * dt,
    z + 0.5 * (w * oz + x * oy - y * ox) * dt,
  ];
  const norm = Math.hypot(...next) || 1;
  return [next[0] / norm, next[1] / norm, next[2] / norm, next[3] / norm];
}

export class RemotePilotBuffer {
  private samples: TimedSnapshot[] = [];

  push(snapshot: PilotSnapshot, receivedAtMs: number): void {
    if (this.samples.some((sample) => sample.snapshot.sequence >= snapshot.sequence)) return;
    this.samples.push({ snapshot, receivedAtMs });
    this.samples = this.samples.slice(-12);
  }

  sample(serverTimeMs: number, nowMs: number, interpolationDelayMs = 100): RemotePose | null {
    if (!this.samples.length) return null;
    const latest = this.samples[this.samples.length - 1];
    if (nowMs - latest.receivedAtMs > 2_000) return null;
    const target = serverTimeMs - interpolationDelayMs;
    let before = this.samples[0];
    let after: TimedSnapshot | undefined;
    for (const candidate of this.samples) {
      if (candidate.snapshot.clientTimeMs <= target) before = candidate;
      if (candidate.snapshot.clientTimeMs >= target) { after = candidate; break; }
    }
    if (after && after !== before) {
      const span = after.snapshot.clientTimeMs - before.snapshot.clientTimeMs;
      const t = span > 0 ? Math.max(0, Math.min(1, (target - before.snapshot.clientTimeMs) / span)) : 0;
      return {
        position: mix3(before.snapshot.position, after.snapshot.position, t),
        rotation: slerp(before.snapshot.rotation, after.snapshot.rotation, t),
        armed: t < 0.5 ? before.snapshot.armed : after.snapshot.armed,
        crashed: t < 0.5 ? before.snapshot.crashed : after.snapshot.crashed,
        stale: false,
      };
    }
    const extrapolationS = Math.max(0, Math.min((target - latest.snapshot.clientTimeMs) / 1_000, 0.1));
    return {
      position: [
        latest.snapshot.position[0] + latest.snapshot.velocity[0] * extrapolationS,
        latest.snapshot.position[1] + latest.snapshot.velocity[1] * extrapolationS,
        latest.snapshot.position[2] + latest.snapshot.velocity[2] * extrapolationS,
      ],
      rotation: advanceRotation(latest.snapshot.rotation, latest.snapshot.angularVelocity, extrapolationS),
      armed: latest.snapshot.armed,
      crashed: latest.snapshot.crashed,
      stale: nowMs - latest.receivedAtMs > 500,
    };
  }
}
