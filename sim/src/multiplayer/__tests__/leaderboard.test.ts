import { describe, expect, it } from 'vitest';
import { buildLeaderboardRows, rankStandings, visibleLeaderboardRows } from '../leaderboard';
import type { PilotStanding, RoomPilot } from '../protocol';

const pilots: RoomPilot[] = ['Alpha', 'Bravo', 'Charlie'].map((name, index) => ({
  id: String(index), name, host: index === 0, ready: true, connected: true, spectator: false,
  retired: false,
}));
const standing = (pilotId: string, patch: Partial<PilotStanding> = {}): PilotStanding => ({
  pilotId, lap: 1, nextCheckpoint: 0, finished: false, dnf: false,
  raceTimeMs: null, bestLapMs: null, bestThreeMs: null, ...patch,
});

describe('multiplayer leaderboard presentation', () => {
  it('ranks finished racers by total and shows gaps to the winner', () => {
    const rows = buildLeaderboardRows(pilots, [
      standing('1', { finished: true, raceTimeMs: 62_500 }),
      standing('2', { dnf: true }),
      standing('0', { finished: true, raceTimeMs: 60_000 }),
    ], 'race', '1');
    expect(rows.map((row) => row.pilotId)).toEqual(['0', '1', '2']);
    expect(rows[1]).toMatchObject({ rank: 2, local: true, primary: '62.50s', secondary: '+2.50s' });
    expect(rows[2].primary).toBe('DNF');
  });

  it('uses best three for qualifying and progress for active races', () => {
    expect(rankStandings([
      standing('0', { bestThreeMs: 90_000, bestLapMs: 28_000 }),
      standing('1', { bestThreeMs: 87_000, bestLapMs: 29_000 }),
    ], 'qualify').map((row) => row.pilotId)).toEqual(['1', '0']);
    expect(buildLeaderboardRows(pilots, [standing('0', { lap: 2, nextCheckpoint: 7 })], 'race', '0')[0])
      .toMatchObject({ primary: 'L2 · G7', secondary: 'RACING' });
  });

  it('keeps the local result visible outside the top eight', () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      pilotId: String(index), name: `P${index}`, rank: index + 1, local: index === 9,
      finished: false, dnf: false, primary: 'RACING', secondary: '',
    }));
    expect(visibleLeaderboardRows(rows).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 10]);
  });
});
