import { describe, expect, it } from 'vitest';
import { TerrainField } from '../../map/terrain';
import { defaultParams } from '../params';
import { QuadDynamics } from '../quad';

describe('heightfield ground contact', () => {
  function reboundFor(theme: 'rock' | 'sand'): number {
    const quad = new QuadDynamics(defaultParams);
    quad.crashEnabled = false;
    quad.setTerrain(new TerrainField({ profile: 'flat', theme, seed: 1, amplitudeScale: 1 }));
    quad.s.position[2] = -1;
    quad.s.velocity[2] = 5;
    for (let i = 0; i < 2_000; i++) {
      quad.step([0, 0, 0, 0], 1 / 8_000);
      if (quad.out.contact) return -quad.s.velocity[2];
    }
    throw new Error('drop did not contact terrain');
  }

  it('makes exposed rock livelier than energy-absorbing sand', () => {
    expect(reboundFor('rock')).toBeGreaterThan(reboundFor('sand') + 0.2);
  });

  it('rests on the same sampled alpine height used by rendering', () => {
    const terrain = new TerrainField({ profile: 'alpine', theme: 'rock', seed: 22, amplitudeScale: 1 });
    const quad = new QuadDynamics(defaultParams);
    quad.crashEnabled = false;
    quad.setTerrain(terrain);
    const worldX = 140, worldZ = -110;
    const height = terrain.heightAtWorld(worldX, worldZ);
    quad.s.position[0] = -worldZ;
    quad.s.position[1] = worldX;
    quad.s.position[2] = -height - 2;
    quad.s.velocity[2] = 1;
    let contacted = false;
    for (let i = 0; i < 8_000; i++) {
      quad.step([0, 0, 0, 0], 1 / 8_000);
      contacted ||= quad.out.contact;
    }
    expect(contacted).toBe(true);
    const finalGround = terrain.heightAtWorld(quad.s.position[1], -quad.s.position[0]);
    const agl = -quad.s.position[2] - finalGround;
    expect(agl).toBeGreaterThan(0.015);
    expect(agl).toBeLessThan(0.15);
  });

  it('resets at terrain-relative height instead of world zero', () => {
    const terrain = new TerrainField({ profile: 'rolling', theme: 'grass', seed: 3, amplitudeScale: 1 });
    const quad = new QuadDynamics(defaultParams);
    quad.setTerrain(terrain);
    quad.reset(0.2);
    expect(-quad.s.position[2] - terrain.heightAtWorld(0, 0)).toBeCloseTo(0.2);
  });
});
