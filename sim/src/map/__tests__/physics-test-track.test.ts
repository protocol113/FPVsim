import { describe, expect, it } from 'vitest';
import { definitionFromAuthoredRace } from '../../race/tracker';
import { validAuthoredRace, validCourse } from '../track-package';
import {
  PHYSICS_TEST_COURSE, PHYSICS_TEST_RACE, PHYSICS_TEST_SECTORS, physicsTestSectorAt,
} from '../physics-test-track';

describe('physics proving ground', () => {
  it('is a valid authored race with every requested test sector', () => {
    expect(validCourse(PHYSICS_TEST_COURSE)).toBe(true);
    expect(validAuthoredRace(PHYSICS_TEST_RACE, PHYSICS_TEST_COURSE)).toBe(true);
    expect(definitionFromAuthoredRace(PHYSICS_TEST_COURSE, PHYSICS_TEST_RACE)).not.toBeNull();
    expect(PHYSICS_TEST_SECTORS.map((sector) => sector.id)).toEqual([
      'slalom', 'corkscrew', 'ladder-down', 'ladder-up', 'dive', 'hairpin', 'reverse-dive',
    ]);
  });

  it('uses unique stable checkpoint ids and ordered sector boundaries', () => {
    expect(new Set(PHYSICS_TEST_RACE.checkpointIds).size).toBe(PHYSICS_TEST_RACE.checkpointIds.length);
    expect(PHYSICS_TEST_SECTORS.map((sector) => sector.endCheckpoint)).toEqual([2, 5, 8, 11, 14, 17, 21]);
    for (const sector of PHYSICS_TEST_SECTORS) {
      expect(physicsTestSectorAt(sector.endCheckpoint)).toEqual(sector);
    }
    expect(physicsTestSectorAt(1)).toBeNull();
  });

  it('contains two oppositely pitched gates for dive and reverse-dive testing', () => {
    const dive = PHYSICS_TEST_COURSE.find((item) => item.id === 'physics_gate_13');
    const reverseDive = PHYSICS_TEST_COURSE.find((item) => item.id === 'physics_gate_20');
    expect(dive?.rotation).toBeDefined();
    expect(reverseDive?.rotation).toBeDefined();
    expect(Math.sign(dive!.rotation![0])).not.toBe(Math.sign(reverseDive!.rotation![0]));
  });

  it('builds a tight three-gate corkscrew with the final entry reversed', () => {
    const corkscrew = [3, 4, 5].map((gateNumber) => PHYSICS_TEST_COURSE.find(
      (item) => item.id === `physics_gate_${String(gateNumber).padStart(2, '0')}`,
    )!);
    expect(corkscrew.map((item) => item.position[2])).toEqual([-62, -62, -62]);
    expect(corkscrew.map((item) => item.position[0])).toEqual([12, 17, 22]);
    expect(corkscrew[0].yaw).toBe(corkscrew[1].yaw);
    expect(Math.abs(corkscrew[2].yaw! - corkscrew[1].yaw!)).toBeCloseTo(Math.PI);
  });

  it('uses two exact three-gate vertical stacks with a common entry side', () => {
    for (const ids of [[6, 7, 8], [9, 10, 11]]) {
      const ladder = ids.map((gateNumber) => PHYSICS_TEST_COURSE.find(
        (item) => item.id === `physics_gate_${String(gateNumber).padStart(2, '0')}`,
      )!);
      expect(new Set(ladder.map((item) => `${item.position[0]},${item.position[2]}`)).size).toBe(1);
      const expectedHeights = ids[0] === 6 ? [7.4, 3.8, 0.2] : [0.2, 3.8, 7.4];
      ladder.forEach((item, index) => expect(item.position[1]).toBeCloseTo(expectedHeights[index]));
      expect(ladder[1].yaw).toBe(ladder[0].yaw);
      expect(ladder[2].yaw).toBe(ladder[0].yaw);
    }
  });
});
