import { describe, expect, it } from 'vitest';
import {
  clearRaceResults, loadRaceResults, personalBests, RaceScorer, storeRaceResult, summarizeRaceHistory,
} from '../results';

class MemoryStorage {
  value = new Map<string, string>();
  getItem(key: string): string | null { return this.value.get(key) ?? null; }
  setItem(key: string, value: string): void { this.value.set(key, value); }
}

describe('race scoring and result history', () => {
  it('scores best lap and fastest consecutive three', () => {
    const scorer = new RaceScorer();
    [10, 9, 12, 8, 8.5].forEach((seconds) => scorer.addLap(seconds * 1e6));
    expect(scorer.bestLapUs).toBe(8e6);
    expect(scorer.bestThreeUs).toBe(28.5e6);
  });

  it('stores bounded valid results and calculates per-track/aircraft/mode PBs', () => {
    const storage = new MemoryStorage();
    const first = new RaceScorer(); first.addLap(10e6);
    const second = new RaceScorer(); second.addLap(9e6);
    storeRaceResult(first.result('track', 'Track', 'five', 'time-trial', 'complete', 31e6), storage);
    storeRaceResult(second.result('track', 'Track', 'five', 'time-trial', 'complete', 29e6), storage);
    const results = loadRaceResults(storage);
    expect(results).toHaveLength(2);
    expect(personalBests(results, 'track', 'five', 'time-trial')).toEqual({ lapUs: 9e6, threeUs: null, raceUs: 29e6 });
    expect(summarizeRaceHistory(results, 'track', 'five', 'time-trial').summary).toEqual({
      sessions: 2, completed: 2, laps: 2, bestLapUs: 9e6, bestThreeUs: null, bestRaceUs: 29e6,
    });
    clearRaceResults(storage);
    expect(loadRaceResults(storage)).toEqual([]);
  });

  it('rejects corrupted derived records rather than displaying impossible PBs', () => {
    const storage = new MemoryStorage();
    storage.setItem('fpvsim-race-results-v1', JSON.stringify([{
      id: 'bad', at: new Date().toISOString(), trackId: 'track', trackName: 'Track', aircraftId: 'five',
      mode: 'race', status: 'complete', laps: [10e6], bestLapUs: -1, bestThreeUs: null, raceUs: 10e6,
    }]));
    expect(loadRaceResults(storage)).toEqual([]);
  });
});
