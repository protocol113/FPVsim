import { describe, expect, it } from 'vitest';
import { COURSE_ASSET_CATALOG, cloneCourse, createCourseItem } from '../course';
import { localToWorld } from '../course-transform';
import { initCollision } from '../../physics/collision';

describe('track asset catalog', () => {
  it('creates collider-complete items for every editor asset', () => {
    for (const asset of COURSE_ASSET_CATALOG) {
      const item = createCourseItem(asset.id, 12, -8, 35);
      expect(item.position[0]).toBe(12);
      expect(item.position[2]).toBe(-8);
      expect(item.assetId).toBe(asset.id);
      expect(item.colliders.length).toBeGreaterThan(0);
      expect(item.colliders.every((c) => Number.isFinite(c.center[0]) && Number.isFinite(c.center[1]))).toBe(true);
    }
  });

  it('authors compound practice pieces as exact non-checkpoint structures', () => {
    expect(createCourseItem('double-frame', 0, 0).colliders).toHaveLength(5);
    expect(createCourseItem('chicane', 0, 0).colliders).toHaveLength(3);
    expect(createCourseItem('tunnel', 0, 0).colliders).toHaveLength(15);
    expect(createCourseItem('split-s-tower', 0, 0).colliders).toHaveLength(6);
    expect(['double-frame', 'chicane', 'tunnel', 'split-s-tower'].map((id) =>
      createCourseItem(id as Parameters<typeof createCourseItem>[0], 0, 0).type,
    )).toEqual(['wall', 'wall', 'wall', 'wall']);
  });

  it('ships a flyable full-3D dive-gate prefab', () => {
    const item = createCourseItem('dive-gate', 0, -20, 30);
    expect(item.position[1]).toBeGreaterThan(0);
    expect(item.rotation).toHaveLength(4);
    expect(Math.hypot(...item.rotation!)).toBeCloseTo(1);
  });

  it('deep-clones editable positions and collider geometry', () => {
    const source = [createCourseItem('gate-5ft', 0, 0)];
    const copy = cloneCourse(source);
    copy[0].position[0] = 99;
    copy[0].colliders[0].center[0] = 42;
    expect(source[0].position[0]).toBe(0);
    expect(source[0].colliders[0].center[0]).not.toBe(42);
  });

  it('builds a live Rapier wall from the same editor item document', async () => {
    const course = [createCourseItem('wall', 0, -10, 0)];
    const collision = await initCollision(course);
    expect(collision.query([10, 0, -1.25], [1, 0, 0, 0])).toBeGreaterThan(0);
    expect(collision.query([10, 5, -1.25], [1, 0, 0, 0])).toBe(0);
  });

  it('makes every primitive of every catalog asset solid at its exact transformed surface', async () => {
    const course = COURSE_ASSET_CATALOG.map((asset, index) => createCourseItem(asset.id, index * 25, -50, index * 13));
    const collision = await initCollision(course);
    for (const item of course) for (const spec of item.colliders) {
      // Probe a point on a primitive face rather than fully containing the
      // quad at its center. Rapier may return no unique contact manifold for
      // exact, symmetric containment; a surface overlap is representative of
      // flight and proves the complete authored transform reaches physics.
      const local = spec.kind === 'box'
        ? [spec.center[0], spec.center[1], spec.center[2] + spec.size[2] / 2] as const
        : [spec.center[0] + spec.radius, spec.center[1], spec.center[2]] as const;
      const [x, y, z] = localToWorld(item, local);
      expect(collision.query([-z, x, -y], [1, 0, 0, 0]), `${item.type} ${spec.kind}`).toBeGreaterThan(0);
    }
  });
});
