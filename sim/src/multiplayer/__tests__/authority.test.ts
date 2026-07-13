import { describe, expect, it } from 'vitest';
import type { RaceDefinition } from '../../race/tracker';
import { HostRaceAuthority } from '../authority';
import type { PilotSnapshot } from '../protocol';

const definition: RaceDefinition = {
  name: 'test', laps: 1,
  checkpoints: [
    { id: 'start', label: 'start', position: [0, 1, 0], yaw: 0, width: 4, height: 4 },
    { id: 'gate', label: 'gate', position: [0, 1, -10], yaw: 0, width: 4, height: 4 },
  ],
};
const snapshot = (sequence: number, time: number, north: number): PilotSnapshot => ({
  sequence, clientTimeMs: time, position: [north, 0, -1], rotation: [1, 0, 0, 0],
  velocity: [0, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
});

describe('host race authority', () => {
  it('derives an ordered finish from swept poses instead of client claims', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', snapshot(1, 1_010, -1));
    authority.update('pilot', snapshot(2, 1_020, 1)); // holeshot through start
    authority.update('pilot', snapshot(3, 1_100, 9));
    authority.update('pilot', snapshot(4, 1_110, 11)); // gate
    authority.update('pilot', snapshot(5, 1_200, -1));
    authority.update('pilot', snapshot(6, 1_220, 1)); // finish
    expect(authority.standings()[0]).toMatchObject({ finished: true, lap: 1, nextCheckpoint: 1 });
    expect(authority.standings()[0].raceTimeMs).toBeGreaterThan(0);
  });

  it('does not accept skipped or backwards checkpoints', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', snapshot(1, 1_010, 9));
    authority.update('pilot', snapshot(2, 1_020, 11));
    expect(authority.standings()[0]).toMatchObject({ finished: false, nextCheckpoint: 0 });
  });

  it('marks post-GO disarm and disconnect as DNF', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['flying', 'gone'], 1_000);
    authority.update('flying', snapshot(1, 1_010, -1));
    authority.update('flying', { ...snapshot(2, 1_020, -1), armed: false });
    authority.retainPilots(['flying']);
    expect(authority.standings().filter((standing) => standing.dnf)).toHaveLength(2);
  });

  it('marks a pre-GO start-line crossing as DNF', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', snapshot(1, 900, 1));
    expect(authority.standings()[0].dnf).toBe(true);
  });
});
