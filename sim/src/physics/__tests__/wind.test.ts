import { describe, expect, it } from 'vitest';
import { DEFAULT_WIND, sanitizeWindSettings, WindField, windTravelYawThree } from '../wind';
import { QuadDynamics } from '../quad';
import { defaultParams } from '../params';

describe('deterministic wind field', () => {
  it('is exactly zero on the default racing field', () => {
    expect([...new WindField(DEFAULT_WIND).velocityAt([20, 30, -2], 99)]).toEqual([0, 0, 0]);
  });

  it('maps compass travel direction into NED and remains deterministic', () => {
    const east = new WindField({ enabled: true, directionDeg: 90, speedMs: 8, gustStrength: 0, seed: 1 });
    const a = [...east.velocityAt([0, 0, 0], 10)];
    const b = [...east.velocityAt([0, 0, 0], 10)];
    expect(a).toEqual(b);
    expect(a[0]).toBeCloseTo(0, 8);
    expect(a[1]).toBeCloseTo(8, 8);
    expect(a[2]).toBe(0);
    expect(windTravelYawThree(0)).toBeCloseTo(Math.PI / 2);
    expect(windTravelYawThree(90)).toBeCloseTo(0);
  });

  it('sanitizes untrusted lobby/UI settings', () => {
    expect(sanitizeWindSettings({ enabled: true, directionDeg: -90, speedMs: 99, gustStrength: -2, seed: 1.7 }))
      .toEqual({ enabled: true, directionDeg: 270, speedMs: 25, gustStrength: 0, seed: 2 });
  });

  it('pushes the actual rigid body through relative-air drag', () => {
    const quad = new QuadDynamics({ ...defaultParams });
    quad.reset(100);
    quad.setWindSettings({ enabled: true, directionDeg: 0, speedMs: 8, gustStrength: 0, seed: 1 });
    for (let i = 0; i < 1_000; i++) quad.step([0, 0, 0, 0], 0.001);
    expect(quad.s.velocity[0]).toBeGreaterThan(0.2);
    expect(Math.abs(quad.s.velocity[1])).toBeLessThan(1e-9);
  });
});
