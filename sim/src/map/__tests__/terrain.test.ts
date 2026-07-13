import { describe, expect, it } from 'vitest';
import { gate, wall } from '../course';
import {
  conformCourseToTerrain, DEFAULT_TERRAIN, encodeHeightmapLuma, HEIGHTMAP_RESOLUTION,
  isTerrainSettings, TERRAIN_SURFACE_RESPONSE, TerrainField,
} from '../terrain';
import { initCollision } from '../../physics/collision';

describe('shared terrain heightfield', () => {
  it('keeps flat racing terrain exactly zero', () => {
    const terrain = new TerrainField(DEFAULT_TERRAIN);
    expect(Math.max(...terrain.heights)).toBe(0);
    expect(terrain.heightAtWorld(123.4, -55.2)).toBe(0);
  });

  it('keeps mowed grass at the tuned contact baseline and derives distinct material response', () => {
    expect(TERRAIN_SURFACE_RESPONSE.grass).toEqual({
      restitutionScale: 1, frictionScale: 1, snagSpacingScale: 1, angularDecelScale: 1,
    });
    expect(TERRAIN_SURFACE_RESPONSE.rock.restitutionScale)
      .toBeGreaterThan(TERRAIN_SURFACE_RESPONSE.sand.restitutionScale);
    expect(TERRAIN_SURFACE_RESPONSE.sand.frictionScale)
      .toBeGreaterThan(TERRAIN_SURFACE_RESPONSE.rock.frictionScale);
    expect(TERRAIN_SURFACE_RESPONSE.rock.snagSpacingScale)
      .toBeGreaterThan(TERRAIN_SURFACE_RESPONSE.grass.snagSpacingScale);
  });

  it('is deterministic and bilinearly continuous for landscape profiles', () => {
    const settings = { profile: 'rolling' as const, theme: 'grass' as const, seed: 42, amplitudeScale: 1 };
    const a = new TerrainField(settings), b = new TerrainField(settings);
    expect(a.heights).toEqual(b.heights);
    expect(Math.max(...a.heights) - Math.min(...a.heights)).toBeGreaterThan(5);
    expect(Math.abs(a.heightAtWorld(10, 10) - a.heightAtWorld(10.01, 10.01))).toBeLessThan(0.02);
  });

  it('decodes a bounded imported heightmap into the same continuous field', () => {
    const pixels = new Uint8ClampedArray(HEIGHTMAP_RESOLUTION * HEIGHTMAP_RESOLUTION * 4);
    for (let z = 0; z < HEIGHTMAP_RESOLUTION; z++) for (let x = 0; x < HEIGHTMAP_RESOLUTION; x++) {
      const index = (z * HEIGHTMAP_RESOLUTION + x) * 4;
      pixels[index] = pixels[index + 1] = pixels[index + 2] = Math.round(x / (HEIGHTMAP_RESOLUTION - 1) * 255);
      pixels[index + 3] = 255;
    }
    const settings = {
      profile: 'heightmap' as const, theme: 'rock' as const, seed: 1, amplitudeScale: 1,
      heightmap: encodeHeightmapLuma(pixels),
    };
    expect(isTerrainSettings(settings)).toBe(true);
    const terrain = new TerrainField(settings);
    expect(terrain.heightAtWorld(-terrain.size / 2, 0)).toBeCloseTo(0);
    expect(terrain.heightAtWorld(0, 0)).toBeCloseTo(128 / 255 * 30, 4);
    expect(terrain.heightAtWorld(terrain.size / 2, 0)).toBeCloseTo(30);
    expect(isTerrainSettings({ ...settings, heightmap: settings.heightmap.slice(1) })).toBe(false);
  });

  it('lifts authored visuals/colliders together without mutating source tracks', () => {
    const source = [gate(100, -80, 0)];
    source[0].position[1] = 2.5;
    const terrain = new TerrainField({ profile: 'alpine', theme: 'rock', seed: 9, amplitudeScale: 1 });
    const adjusted = conformCourseToTerrain(source, terrain);
    expect(adjusted[0].position[1]).toBeCloseTo(terrain.heightAtWorld(100, -80) + 2.5);
    expect(source[0].position[1]).toBe(2.5);
  });

  it('builds Rapier geometry at the conformed height rather than world zero', async () => {
    const terrain = new TerrainField({ profile: 'alpine', theme: 'rock', seed: 19, amplitudeScale: 1 });
    const adjusted = conformCourseToTerrain([wall(100, -80, 0, 6, 2.5)], terrain);
    const collision = await initCollision(adjusted);
    const ground = terrain.heightAtWorld(100, -80);
    expect(collision.query([80, 100, -(ground + 1.25)], [1, 0, 0, 0])).toBeGreaterThan(0);
    expect(collision.query([80, 100, -(ground + 5)], [1, 0, 0, 0])).toBe(0);
  });
});
