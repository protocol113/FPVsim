import { describe, expect, it } from 'vitest';
import { DEFAULT_TERRAIN, TerrainField } from '../../map/terrain';
import { defaultParams } from '../params';
import { QuadDynamics } from '../quad';

describe('practice reset pose', () => {
  it('returns level at the saved NED location and heading while repairing damage', () => {
    const quad = new QuadDynamics(defaultParams);
    quad.s.propBend[0] = 0.8;
    quad.s.velocity[0] = 20;
    quad.resetAt(42, -17, Math.PI / 2);
    expect([...quad.s.position.slice(0, 2)]).toEqual([42, -17]);
    expect(quad.s.position[2]).toBeLessThan(0);
    expect([...quad.s.velocity]).toEqual([0, 0, 0]);
    expect([...quad.s.propBend]).toEqual([0, 0, 0, 0]);
    expect(quad.s.quat[0]).toBeCloseTo(Math.SQRT1_2);
    expect(quad.s.quat[3]).toBeCloseTo(Math.SQRT1_2);
  });

  it('places the same reset clearance above non-flat terrain', () => {
    const terrain = new TerrainField({ ...DEFAULT_TERRAIN, profile: 'rolling', seed: 14 });
    const quad = new QuadDynamics(defaultParams);
    quad.setTerrain(terrain);
    quad.resetAt(100, 80, 0, 0.2);
    expect(-quad.s.position[2] - terrain.heightAtWorld(80, -100)).toBeCloseTo(0.2);
  });
});
