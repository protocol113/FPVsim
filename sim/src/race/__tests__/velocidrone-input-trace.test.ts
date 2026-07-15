import { describe, expect, it } from 'vitest';
import type { GhostLap } from '../ghost';
import { buildVelocidroneInputTrace } from '../velocidrone-input-trace';

const lap = (controls = true): GhostLap => ({
  version: 1,
  trackId: 'track_123456',
  environmentId: 'track_123456|calm',
  aircraftId: 'ozr-5',
  lapMs: 100,
  createdAt: '2026-07-15T01:00:00.000Z',
  samples: [0, 50, 100].map((tMs) => ({
    tMs,
    position: [1 + tMs / 100, 2, -0.5],
    rotation: [1, 0, 0, 0],
    controls: controls ? [0.1, -0.2, 0.7, 0.3] : undefined,
  })),
});

describe('VelociDrone input trace export', () => {
  it('exports channel order, start pose, timing, and every recorded stick sample', () => {
    const trace = buildVelocidroneInputTrace(lap(), 'Imported Race');
    expect(trace.format).toBe('fpvsim-velocidrone-input-trace');
    expect(trace.track).toEqual({ id: 'track_123456', name: 'Imported Race' });
    expect(trace.startPose.positionNed).toEqual([1, 2, -0.5]);
    expect(trace.channels.order).toEqual(['roll', 'pitch', 'throttle', 'yaw']);
    expect(trace.samples).toEqual([
      [0, 0.1, -0.2, 0.7, 0.3],
      [50, 0.1, -0.2, 0.7, 0.3],
      [100, 0.1, -0.2, 0.7, 0.3],
    ]);
  });

  it('rejects legacy pose-only replays', () => {
    expect(() => buildVelocidroneInputTrace(lap(false), 'Legacy')).toThrow(/does not contain pilot inputs/);
  });
});
