import { describe, expect, it } from 'vitest';
import { RemotePilotBuffer } from '../interpolation';
import type { PilotSnapshot } from '../protocol';

const snap = (sequence: number, time: number, x: number): PilotSnapshot => ({
  sequence, clientTimeMs: time, position: [x, 0, 0], rotation: [1, 0, 0, 0],
  velocity: [10, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
});

describe('remote pilot jitter buffer', () => {
  it('interpolates 100 ms behind synchronized server time', () => {
    const buffer = new RemotePilotBuffer();
    buffer.push(snap(1, 1_000, 0), 10);
    buffer.push(snap(2, 1_100, 10), 20);
    expect(buffer.sample(1_150, 30)?.position[0]).toBeCloseTo(5);
  });

  it('caps extrapolation and marks delayed peers stale', () => {
    const buffer = new RemotePilotBuffer();
    buffer.push(snap(1, 1_000, 5), 100);
    expect(buffer.sample(2_000, 700)?.position[0]).toBeCloseTo(6);
    expect(buffer.sample(2_000, 700)?.stale).toBe(true);
    expect(buffer.sample(3_000, 2_101)).toBeNull();
  });

  it('extrapolates attitude from body rates without losing quaternion normalization', () => {
    const buffer = new RemotePilotBuffer();
    buffer.push({ ...snap(1, 1_000, 0), angularVelocity: [0, 0, 10] }, 100);
    const pose = buffer.sample(1_200, 120)!;
    expect(pose.rotation[3]).toBeGreaterThan(0.4);
    expect(Math.hypot(...pose.rotation)).toBeCloseTo(1);
  });

  it('drops reordered snapshots', () => {
    const buffer = new RemotePilotBuffer();
    buffer.push(snap(2, 2_000, 2), 10);
    buffer.push(snap(1, 3_000, 99), 20);
    expect(buffer.sample(2_100, 30)?.position[0]).toBeCloseTo(2);
  });
});
