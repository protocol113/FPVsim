import { describe, expect, it } from 'vitest';
import type { CourseItem } from '../../map/course';
import { raceTargetMarkerSpec } from '../target-marker';

const gate: CourseItem = {
  id: 'gate_123456', type: 'gate', position: [4, 2, -7], yaw: Math.PI / 2, size: 2,
  aperture: { width: 1.5, height: 1.2, center: [0, 1.1, 0] },
  colliders: [{ kind: 'box', center: [0, 1, 0], size: [2, 2, 0.1] }],
};

describe('race target marker', () => {
  it('uses the exact checkpoint aperture and authored pose', () => {
    const spec = raceTargetMarkerSpec([gate], gate.id!);
    expect(spec?.id).toBe(gate.id);
    expect(spec?.position).toEqual(gate.position);
    expect(spec?.rotation[1]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(spec?.rotation[3]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(spec?.center).toEqual([0, 1.1, 0]);
    expect([spec?.width, spec?.height]).toEqual([1.5, 1.2]);
  });

  it('hides for missing and non-checkpoint ids', () => {
    const prop = { ...gate, id: 'prop_123456', type: 'box' as const };
    expect(raceTargetMarkerSpec([gate], null)).toBeNull();
    expect(raceTargetMarkerSpec([gate], 'missing')).toBeNull();
    expect(raceTargetMarkerSpec([prop], prop.id!)).toBeNull();
  });
});
