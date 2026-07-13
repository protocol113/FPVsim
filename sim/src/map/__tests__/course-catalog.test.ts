import { describe, expect, it } from 'vitest';
import { COURSE_ASSET_CATALOG, cloneCourse, createCourseItem } from '../course';
import { initCollision } from '../../physics/collision';

describe('track asset catalog', () => {
  it('creates collider-complete items for every editor asset', () => {
    for (const asset of COURSE_ASSET_CATALOG) {
      const item = createCourseItem(asset.id, 12, -8, 35);
      expect(item.position).toEqual([12, 0, -8]);
      expect(item.colliders.length).toBeGreaterThan(0);
      expect(item.colliders.every((c) => Number.isFinite(c.center[0]) && Number.isFinite(c.center[1]))).toBe(true);
    }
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
});
