import { describe, expect, it } from 'vitest';
import { createCourseItem, gate, flag } from '../course';
import {
  applyCourseTransformUpdates, createSnappedCourseItem, snap, TrackEditHistory, translatedSelection,
} from '../editor-state';

describe('track editor state', () => {
  it('undoes and redoes immutable collider-complete snapshots', () => {
    const original = [gate(0, 0, 0, 1.52)];
    const moved = translatedSelection(original, [0], 2, -3, 0.1);
    const history = new TrackEditHistory();
    history.capture(original, [0]);
    const undone = history.undo({ course: moved, selected: [0] })!;
    expect(undone.course[0].position).toEqual([0, 0, 0]);
    expect(history.redo(undone)!.course[0].position).toEqual([2, 0, -3]);
    moved[0].colliders[0].center[0] = 99;
    expect(original[0].colliders[0].center[0]).not.toBe(99);
  });

  it('moves a multi-selection together and applies configurable grid snapping', () => {
    const course = [gate(0.04, 0.04, 0), flag(2.04, 3.04, 0)];
    const moved = translatedSelection(course, [0, 1], 0.53, -0.26, 0.25);
    expect(moved[0].position).toEqual([0.5, 0, -0.25]);
    expect(moved[1].position).toEqual([2.5, 0, 2.75]);
    expect(snap(1.24, 0.5)).toBe(1);
  });

  it('creates the collider-complete snapped item shared by click and drag placement', () => {
    const item = createSnappedCourseItem('dive-gate', 1.24, -2.26, 0.5, 'drop-id');
    expect(item.id).toBe('drop-id');
    expect(item.position).toEqual([1, 4, -2.5]);
    expect(item.rotation).toBeDefined();
    expect(item.colliders).toHaveLength(6);
  });

  it('applies a multi-object gizmo gesture atomically without losing IDs or colliders', () => {
    const course = [gate(0, 0, 0, 1.52), flag(2, 3, 0, 3)];
    course[0].id = 'gate-id'; course[1].id = 'flag-id';
    const half = Math.SQRT1_2;
    const transformed = applyCourseTransformUpdates(course, [
      { index: 0, position: [1.24, 0.3, -2.26], rotation: [0, half, 0, half], size: 3 },
      { index: 1, position: [3.24, 0.8, 0.74], rotation: [0, half, 0, half], size: 4 },
    ], 0.5);
    expect(transformed.map((item) => item.id)).toEqual(['gate-id', 'flag-id']);
    expect(transformed.map((item) => item.position)).toEqual([[1, 0.5, -2.5], [3, 1, 0.5]]);
    expect(transformed.map((item) => item.size)).toEqual([3, 4]);
    expect(transformed.every((item) => item.colliders.length > 0)).toBe(true);
    expect(course.map((item) => item.position)).toEqual([[0, 0, 0], [2, 0, 3]]);
  });

  it('resizes compound prefabs without collapsing their topology into a generic wall', () => {
    const tunnel = createCourseItem('tunnel', 0, 0);
    tunnel.id = 'tunnel-id';
    const resized = applyCourseTransformUpdates([tunnel], [
      { index: 0, position: [2, 0, -3], rotation: [0, 0, 0, 1], size: 6 },
    ], 0.1)[0];
    expect(resized).toMatchObject({ id: 'tunnel-id', assetId: 'tunnel', size: 6 });
    expect(resized.colliders).toHaveLength(15);
  });
});
