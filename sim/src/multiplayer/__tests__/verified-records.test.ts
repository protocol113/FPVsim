import { afterEach, describe, expect, it, vi } from 'vitest';
import { VerifiedLeaderboard, type VerifiedHeat } from '../../../verified-leaderboard';
import { listVerifiedRecords } from '../verified-records';
import type { LobbyRules } from '../protocol';

afterEach(() => vi.unstubAllGlobals());

const configurationHash = 'a'.repeat(64);
const rules: LobbyRules = {
  trackId: 'track', trackHash: 'b'.repeat(64), configurationHash, trackShare: 'share',
  raceMode: 'race', laps: 3, gridSlots: 8, aircraft: 'justin-5',
  batteryMode: 'realistic',
  terrain: { profile: 'flat', theme: 'grass', seed: 1, amplitudeScale: 1 },
  damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
  wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0, seed: 1 },
  videoLink: { enabled: false, powerMw: 25, rangeScale: 1, interference: 0 },
};

function heat(metricMs: number, name = 'Pilot'): VerifiedHeat {
  return {
    rules, trackName: 'Saturday GP', finishedAtMs: Date.parse('2026-07-13T12:00:00Z') + metricMs,
    pilots: [{ id: 'pilot', name, host: true, ready: true, connected: true, spectator: false, retired: false }],
    standings: [{
      pilotId: 'pilot', lap: 3, nextCheckpoint: 1, finished: true, dnf: false,
      raceTimeMs: metricMs, bestLapMs: metricMs / 3, bestThreeMs: metricMs,
    }],
  };
}

describe('relay-verified leaderboard', () => {
  it('keeps only a display name’s best relay-derived result for an exact setup', () => {
    const leaderboard = new VerifiedLeaderboard();
    expect(leaderboard.recordHeat(heat(30_000))).toBe(true);
    expect(leaderboard.recordHeat(heat(31_000))).toBe(false);
    expect(leaderboard.recordHeat(heat(29_000))).toBe(true);
    expect(leaderboard.recordHeat(heat(28_000, 'Another'))).toBe(true);
    expect(leaderboard.list(configurationHash).map((record) => [record.pilotName, record.metricMs]))
      .toEqual([['Another', 28_000], ['Pilot', 29_000]]);
  });

  it('rejects practice, DNF, malformed persistence, and mismatched configurations', () => {
    const leaderboard = new VerifiedLeaderboard([{ id: 'bad' }, ...new VerifiedLeaderboard().snapshot()]);
    expect(leaderboard.recordHeat({ ...heat(30_000), rules: { ...rules, raceMode: 'practice' } })).toBe(false);
    const dnf = heat(30_000); dnf.standings[0].dnf = true;
    expect(leaderboard.recordHeat(dnf)).toBe(false);
    expect(leaderboard.list('c'.repeat(64))).toEqual([]);
    expect(leaderboard.snapshot()).toEqual([]);
  });

  it('accepts only bounded records returned for the requested hash', async () => {
    vi.stubGlobal('location', { origin: 'http://localhost:5173', href: 'http://localhost:5173/' });
    const source = new VerifiedLeaderboard(); source.recordHeat(heat(29_000));
    const valid = source.list(configurationHash)[0];
    const fetch = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({
      records: [valid, { ...valid, configurationHash: 'c'.repeat(64) }, { id: 'bad' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await listVerifiedRecords(configurationHash)).toEqual([valid]);
    expect(String(fetch.mock.calls[0][0])).toContain(`/api/leaderboard?configurationHash=${configurationHash}`);
    await expect(listVerifiedRecords('bad')).rejects.toThrow('invalid race configuration');
  });
});
