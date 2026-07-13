import { describe, expect, it } from 'vitest';
import { gate } from '../course';
import { itemAxes, localToWorld, worldToLocal } from '../course-transform';

describe('shared full-3D course transforms', () => {
  it('round-trips local geometry through a pitched, rolled and yawed item', () => {
    const item = gate(7, -11, 0);
    item.position[1] = 4;
    item.rotation = [0.23911762, 0.36964381, -0.09904576, 0.8923991];
    const local: [number, number, number] = [0.7, 2.15, -0.13];
    const world = localToWorld(item, local);
    worldToLocal(item, world).forEach((value, axis) => expect(value).toBeCloseTo(local[axis], 7));
    const axes = itemAxes(item);
    expect(Math.abs(axes.right[0] * axes.up[0] + axes.right[1] * axes.up[1] + axes.right[2] * axes.up[2]))
      .toBeLessThan(1e-7);
  });

  it('keeps legacy yaw-only tracks bit-compatible', () => {
    const item = gate(2, -8, 90);
    localToWorld(item, [0, 0, -1]).forEach((value, axis) => expect(value).toBeCloseTo([1, 0, -8][axis], 7));
  });
});
