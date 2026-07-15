import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { velocidroneVisualMatrix } from '../assets';
import type { CourseItem } from '../course';
import { itemAxes } from '../course-transform';
import { validCourse } from '../track-package';
import { VELOCIDRONE_MESHES, type VelocidroneMeshSpec } from '../velocidrone-meshes';

/** Build the CourseItem the importer would emit for a manifest asset. */
function asItem(name: string, spec: VelocidroneMeshSpec): CourseItem {
  return {
    type: spec.aperture ? 'gate' : 'box',
    position: [0, 0, 0], yaw: 0,
    size: Math.max(0.1, Math.min(200, spec.sizeM)),
    mesh: name,
    ...(spec.aperture ? { aperture: { ...spec.aperture, center: [...spec.aperture.center] } } : {}),
    colliders: spec.colliders.map((c) => c.kind === 'box'
      ? { kind: 'box', center: [...c.center], size: [...c.size] }
      : { kind: 'cylinder', center: [...c.center], radius: c.radius, height: c.height }),
  };
}

describe('generated VelociDrone asset manifest', () => {
  const entries = Object.entries(VELOCIDRONE_MESHES);

  it('bundles a substantial slice of the asset library', () => {
    expect(entries.length).toBeGreaterThan(130);
  });

  it('every asset produces a schema-valid placeable course item', () => {
    const invalid = entries.filter(([name, spec]) => !validCourse([asItem(name, spec)]));
    expect(invalid.map(([name]) => name)).toEqual([]);
  });

  it('every entry has a plausible principal size and bounded colliders', () => {
    for (const [name, spec] of entries) {
      expect(spec.sizeM, name).toBeGreaterThan(0.1);
      expect(spec.sizeM, name).toBeLessThan(30);
      expect(spec.colliders.length, name).toBeGreaterThan(0);
      expect(spec.colliders.length, name).toBeLessThanOrEqual(32);
    }
  });

  it('never blocks a gate aperture with a collider (fly-through stays clear)', () => {
    // The inner 80% of any aperture must be free of solid box in the gate
    // plane (x/y), or the checkpoint would be impassable.
    const blocked: string[] = [];
    for (const [name, spec] of entries) {
      const ap = spec.aperture;
      if (!ap) continue;
      const hw = ap.width * 0.8 / 2, hh = ap.height * 0.8 / 2;
      const hit = spec.colliders.some((c) => {
        if (c.kind !== 'box') return false;
        return Math.abs(c.center[0] - ap.center[0]) < c.size[0] / 2 + hw - 0.03
          && Math.abs(c.center[1] - ap.center[1]) < c.size[1] / 2 + hh - 0.03;
      });
      if (hit) blocked.push(name);
    }
    expect(blocked).toEqual([]);
  });

  it('aperture dimensions are raceable where present', () => {
    for (const [name, spec] of entries) {
      if (!spec.aperture) continue;
      expect(spec.aperture.width, name).toBeGreaterThanOrEqual(0.4);
      expect(spec.aperture.height, name).toBeGreaterThanOrEqual(0.4);
    }
  });

  it('keeps the hand-tuned MultiGP gates authoritative over the generated data', () => {
    expect(VELOCIDRONE_MESHES.DefaultMultiGPSquare.aperture).toEqual({ width: 1.524, height: 1.52, center: [0, 0.7, 0] });
    expect(VELOCIDRONE_MESHES.DefaultMGP4MFlag.colliders).toEqual([
      { kind: 'cylinder', center: [0, 2.8, 0], radius: 0.05, height: 5.6 },
    ]);
  });

  it('turns only gate visuals around without changing their authored course direction', () => {
    const spec = VELOCIDRONE_MESHES.DefaultMultiGPSquare;
    const item: CourseItem = {
      ...asItem('DefaultMultiGPSquare', spec),
      position: [12, 3, -8], yaw: Math.PI / 3,
    };
    const authoredForward = new THREE.Vector3(...itemAxes(item).forward);
    const visualOrigin = new THREE.Vector3(0, 0, 0).applyMatrix4(velocidroneVisualMatrix(item, spec));
    const visualForward = new THREE.Vector3(0, 0, -1)
      .transformDirection(velocidroneVisualMatrix(item, spec));

    expect(visualOrigin.toArray()).toEqual(item.position);
    expect(visualForward.dot(authoredForward)).toBeCloseTo(-1, 6);
    // The source item remains the race/collider truth; no pose field mutates.
    expect(itemAxes(item).forward).toEqual(authoredForward.toArray());

    const prop = asItem('DefaultMultiGPSquare', { ...spec, aperture: undefined });
    const propVisualForward = new THREE.Vector3(0, 0, -1)
      .transformDirection(velocidroneVisualMatrix(prop, { ...spec, aperture: undefined }));
    expect(propVisualForward.toArray()).toEqual([0, 0, -1]);
  });
});
