import { describe, expect, it } from 'vitest';
import { gate, flag } from '../course';
import { createSnappedCourseItem, snap, TrackEditHistory, translatedSelection } from '../editor-state';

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
});
