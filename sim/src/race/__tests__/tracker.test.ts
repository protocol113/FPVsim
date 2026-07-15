import { describe, expect, it } from 'vitest';
import { arch, gate } from '../../map/course';
import { checkpointProgressNed, definitionFromAuthoredRace, deriveRaceDefinition, deriveStartGridPoses, RaceTracker, type RaceDefinition, type RaceEvent } from '../tracker';

const definition: RaceDefinition = {
  name: 'Test', laps: 2,
  checkpoints: [
    { id: 'start', label: 'start', position: [0, 2, -10], yaw: 0, width: 4, height: 4 },
    { id: 'gate', label: 'gate', position: [0, 2, -30], yaw: 0, width: 4, height: 4 },
  ],
};

// Convert world position to the NED convention consumed by the tracker.
const ned = (x: number, y: number, z: number): number[] => [-z, x, -y];

describe('deterministic race tracker', () => {
  it('sweeps across gates at high speed and interpolates sub-step crossing time', () => {
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker(definition, (event) => events.push(event));
    tracker.update(ned(0, 2, -5), 1_000, true);
    tracker.update(ned(0, 2, -15), 2_000, true);
    expect(events[0]).toEqual({ type: 'start', atUs: 1_500, lap: 1, nextCheckpoint: 1 });
  });

  it('rejects backward passes and trajectories outside the aperture', () => {
    const events: RaceEvent[] = [];
    const backward = new RaceTracker(definition, (event) => events.push(event));
    backward.update(ned(0, 2, -15), 0, true);
    backward.update(ned(0, 2, -5), 1_000, true);
    const outside = new RaceTracker(definition, (event) => events.push(event));
    outside.update(ned(3, 2, -5), 0, true);
    outside.update(ned(3, 2, -15), 1_000, true);
    expect(events).toEqual([]);
  });

  it('counts reverse passes only for bidirectional checkpoints', () => {
    const events: RaceEvent[] = [];
    const bidirectional: RaceDefinition = {
      name: 'Flag', laps: 1,
      checkpoints: [{
        id: 'flag', label: 'flag', position: [0, 2, -10], yaw: 0,
        width: 4, height: 4, bidirectional: true,
      }],
    };
    const tracker = new RaceTracker(bidirectional, (event) => events.push(event));
    tracker.update(ned(0, 2, -15), 0, true);
    tracker.update(ned(0, 2, -5), 1_000, true);
    expect(events.map((event) => event.type)).toEqual(['start']);
  });

  it('reports gate-center error in aperture-normalized coordinates', () => {
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker(definition, (event) => events.push(event));
    tracker.update(ned(0, 2, -5), 0, true);
    tracker.update(ned(0, 2, -15), 1_000, true);
    tracker.update(ned(1, 3, -25), 2_000, true);
    tracker.update(ned(1, 3, -35), 3_000, true);
    expect(events[1]).toMatchObject({
      type: 'checkpoint', accuracy: { lateral: 0.5, vertical: 0.5, radial: Math.SQRT1_2 },
    });
  });

  it('enforces order and emits lap, best-lap, and finish results', () => {
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker(definition, (event) => events.push(event));
    const cross = (z0: number, z1: number, t0: number, t1: number) => {
      tracker.update(ned(0, 2, z0), t0, true); tracker.update(ned(0, 2, z1), t1, true);
    };
    cross(-5, -15, 0, 1_000); // start at 500
    cross(-25, -35, 2_000, 3_000); // gate at 2500
    cross(-5, -15, 4_000, 5_000); // lap 1 at 4500 = 4000 us
    cross(-25, -35, 6_000, 7_000);
    cross(-5, -15, 7_500, 8_500); // lap 2 at 8000 = 3500 us
    expect(events.map((event) => event.type)).toEqual(['start', 'checkpoint', 'lap', 'checkpoint', 'lap', 'finish']);
    expect(events.at(-1)).toMatchObject({ type: 'finish', raceUs: 7_500, bestLapUs: 3_500 });
  });

  it('supports standing starts with tone-to-finish time and a separate holeshot reaction', () => {
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker({ ...definition, laps: 1 }, (event) => events.push(event));
    tracker.update(ned(0, 2, -5), 9_000, true);
    tracker.beginAt(10_000);
    tracker.update(ned(0, 2, -15), 12_000, true); // start line at 10_500
    tracker.update(ned(0, 2, -25), 14_000, true);
    tracker.update(ned(0, 2, -35), 16_000, true); // gate at 15_000
    tracker.update(ned(0, 2, -5), 20_000, true);
    tracker.update(ned(0, 2, -15), 22_000, true); // finish at 21_000
    expect(events.map((event) => event.type)).toEqual(['tone', 'holeshot', 'checkpoint', 'lap', 'finish']);
    expect(events[1]).toMatchObject({ type: 'holeshot', reactionUs: 500 });
    expect(events.at(-1)).toMatchObject({ type: 'finish', raceUs: 11_000 });
    expect(events.at(-2)).toMatchObject({ type: 'lap', lapUs: 10_500 });
  });

  it('derives the default circuit only up to the second start arch', () => {
    const course = [arch(0, 0, 0), gate(0, -10, 0), gate(0, -20, 0), arch(100, 0, 0), gate(100, -10, 0)];
    expect(deriveRaceDefinition(course)?.checkpoints).toHaveLength(3);
  });

  it('resolves stable authored checkpoint IDs and a centered multiplayer grid', () => {
    const course = [arch(10, -5, 90), gate(30, -5, 90)];
    course[0].id = 'start_arch'; course[1].id = 'race_gate';
    const authored = { laps: 5, checkpointIds: ['start_arch', 'race_gate'], startGrid: { slots: 4, spacingM: 2, setbackM: 6 } };
    const resolved = definitionFromAuthoredRace(course, authored, 'Authored')!;
    expect(resolved.laps).toBe(5);
    expect(resolved.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(authored.checkpointIds);
    const grid = deriveStartGridPoses(resolved, authored.startGrid);
    expect(grid).toHaveLength(4);
    expect(grid[0].position[0]).toBeCloseTo(16); // yaw 90°: setback along +X
    expect((grid[0].position[2] + grid[3].position[2]) / 2).toBeCloseTo(-5);
    expect(checkpointProgressNed(ned(...grid[0].position), resolved.checkpoints[0])).toBeLessThan(0);
  });

  it('times a pitched dive gate on its true 3D aperture plane', () => {
    const course = [arch(0, 0, 0), gate(0, -20, 0)];
    course[0].id = 'start_arch'; course[1].id = 'dive_gate';
    course[1].position[1] = 8;
    course[1].rotation = [Math.sin(Math.PI / 8), 0, 0, Math.cos(Math.PI / 8)];
    const race = { laps: 1, checkpointIds: ['start_arch', 'dive_gate'], startGrid: { slots: 1, spacingM: 1.5, setbackM: 4 } };
    const resolved = definitionFromAuthoredRace(course, race)!;
    const checkpoint = resolved.checkpoints[1];
    expect(checkpoint.forward?.[1]).toBeGreaterThan(0.6);
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker(resolved, (event) => events.push(event));
    const sample = (distance: number, time: number): void => {
      const p = checkpoint.position.map((value, axis) => value + checkpoint.forward![axis] * distance) as [number, number, number];
      tracker.update(ned(...p), time, true);
    };
    // Cross start first, then approach/cross the tilted gate along its normal.
    tracker.update(ned(0, 2.16, 5), 0, true);
    tracker.update(ned(0, 2.16, -5), 1_000, true);
    sample(-3, 2_000); sample(3, 3_000);
    expect(events.map((event) => event.type)).toEqual(['start', 'checkpoint']);
  });
});
