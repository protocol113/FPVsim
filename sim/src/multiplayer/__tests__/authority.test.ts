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

  it('marks a reported crash as DNF in a standing-start heat', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', { ...snapshot(1, 1_010, -1), crashed: true });
    expect(authority.standings()[0]).toMatchObject({ dnf: true, finished: false });
  });

  it('marks a pre-GO start-line crossing as DNF', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', snapshot(1, 900, 1));
    expect(authority.standings()[0].dnf).toBe(true);
  });

  it('requires the authored roster grid position during the final pre-GO window', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 10_000, [[-4, 0, -1]]);
    authority.update('pilot', snapshot(1, 8_100, -4));
    expect(authority.standings()[0].dnf).toBe(false);
    authority.update('pilot', snapshot(2, 9_000, -20));
    expect(authority.standings()[0].dnf).toBe(true);
  });

  it('interpolates a crossing bracketed around GO and rejects one that occurred early', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000, [[-1, 0, -1]]);
    authority.update('pilot', snapshot(1, 990, -1));
    authority.update('pilot', snapshot(2, 1_010, 3)); // crosses at 995 ms, despite arriving after GO
    expect(authority.standings()[0]).toMatchObject({ dnf: true, finished: false });
  });

  it('accepts a bracketed holeshot only when interpolation places it after GO', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000, [[-3, 0, -1]]);
    authority.update('pilot', snapshot(1, 990, -3));
    authority.update('pilot', snapshot(2, 1_010, 1)); // crosses at 1005 ms
    expect(authority.standings()[0]).toMatchObject({ dnf: false, finished: false, nextCheckpoint: 1 });
  });

  it('rejects a standing start with no recent verified pre-GO grid packet', () => {
    const missing = new HostRaceAuthority(definition);
    missing.begin(['pilot'], 1_000, [[-1, 0, -1]]);
    missing.update('pilot', snapshot(1, 1_010, 1));
    expect(missing.standings()[0].dnf).toBe(true);

    const stale = new HostRaceAuthority(definition);
    stale.begin(['pilot'], 1_000, [[-1, 0, -1]]);
    stale.update('pilot', snapshot(1, 400, -1));
    stale.update('pilot', snapshot(2, 1_010, 1));
    expect(stale.standings()[0].dnf).toBe(true);
  });

  it('does not accept a backdated grid packet that reached the relay after GO', () => {
    const authority = new HostRaceAuthority(definition);
    authority.begin(['pilot'], 1_000, [[-3, 0, -1]]);
    authority.update('pilot', snapshot(1, 990, -3), 1_001);
    authority.update('pilot', snapshot(2, 1_010, 1), 1_010);
    expect(authority.standings()[0]).toMatchObject({ dnf: true, finished: false });
  });

  it('runs a flying-start qualifying window and ranks a derived best three', () => {
    const authority = new HostRaceAuthority(definition, 'qualifying');
    authority.begin(['pilot'], 1_000);
    let sequence = 0;
    const push = (time: number, north: number) => authority.update('pilot', snapshot(++sequence, time, north));
    // Flying start, then three complete gate/start circuits.
    push(1_010, -1); push(1_020, 1);
    for (let lap = 0; lap < 3; lap++) {
      const base = 1_100 + lap * 200;
      push(base, 9); push(base + 20, 11);
      push(base + 100, -1); push(base + 120, 1);
    }
    const active = authority.standings()[0];
    expect(active).toMatchObject({ dnf: false, finished: false, lap: 4 });
    expect(active.bestThreeMs).toBeGreaterThan(0);
    authority.update('pilot', snapshot(++sequence, 121_001, 1));
    expect(authority.standings()[0]).toMatchObject({ finished: true, dnf: false });
  });

  it('allows practice disarm without turning an open session into a DNF', () => {
    const authority = new HostRaceAuthority(definition, 'practice');
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', snapshot(1, 1_100, -1));
    authority.update('pilot', { ...snapshot(2, 1_200, -1), armed: false });
    expect(authority.standings()[0]).toMatchObject({ dnf: false, finished: false });
  });

  it('applies standing-start DNF rules to time trial as well as race', () => {
    const authority = new HostRaceAuthority(definition, 'time-trial');
    authority.begin(['pilot'], 1_000);
    authority.update('pilot', { ...snapshot(1, 2_001, -1), armed: false });
    expect(authority.standings()[0].dnf).toBe(true);
  });
});
