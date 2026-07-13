export type RaceMode = 'practice' | 'qualifying' | 'time-trial' | 'race';
export const QUALIFYING_DURATION_US = 120_000_000;

export interface RaceResult {
  id: string;
  at: string;
  trackId: string;
  trackName: string;
  aircraftId: string;
  mode: RaceMode;
  status: 'complete' | 'dnf' | 'timed';
  laps: number[];
  bestLapUs: number | null;
  bestThreeUs: number | null;
  raceUs: number | null;
}

export const RACE_RESULTS_KEY = 'fpvsim-race-results-v1';
export const MAX_RACE_RESULTS = 200;

export class RaceScorer {
  readonly id = crypto.randomUUID().replaceAll('-', '');
  readonly startedAt = new Date().toISOString();
  readonly laps: number[] = [];
  bestLapUs = Number.POSITIVE_INFINITY;
  bestThreeUs = Number.POSITIVE_INFINITY;

  addLap(lapUs: number): void {
    if (!Number.isFinite(lapUs) || lapUs <= 0) return;
    this.laps.push(Math.round(lapUs));
    this.bestLapUs = Math.min(this.bestLapUs, lapUs);
    if (this.laps.length >= 3) {
      const last = this.laps.slice(-3);
      this.bestThreeUs = Math.min(this.bestThreeUs, last[0] + last[1] + last[2]);
    }
  }

  result(
    trackId: string, trackName: string, aircraftId: string, mode: RaceMode,
    status: RaceResult['status'], raceUs: number | null,
  ): RaceResult {
    return {
      id: this.id, at: this.startedAt,
      trackId, trackName, aircraftId, mode, status, laps: [...this.laps],
      bestLapUs: Number.isFinite(this.bestLapUs) ? Math.round(this.bestLapUs) : null,
      bestThreeUs: Number.isFinite(this.bestThreeUs) ? Math.round(this.bestThreeUs) : null,
      raceUs: raceUs === null ? null : Math.round(raceUs),
    };
  }
}

function validResult(value: unknown): value is RaceResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<RaceResult>;
  return typeof result.id === 'string' && result.id.length <= 80
    && typeof result.at === 'string' && Number.isFinite(Date.parse(result.at))
    && typeof result.trackId === 'string' && typeof result.trackName === 'string'
    && typeof result.aircraftId === 'string'
    && ['practice', 'qualifying', 'time-trial', 'race'].includes(result.mode ?? '')
    && ['complete', 'dnf', 'timed'].includes(result.status ?? '')
    && Array.isArray(result.laps) && result.laps.length <= 10_000
    && result.laps.every((lap) => Number.isFinite(lap) && lap > 0)
    && (result.bestLapUs === null || (Number.isFinite(result.bestLapUs) && result.bestLapUs! > 0))
    && (result.bestThreeUs === null || (Number.isFinite(result.bestThreeUs) && result.bestThreeUs! > 0))
    && (result.raceUs === null || (Number.isFinite(result.raceUs) && result.raceUs! > 0));
}

export function loadRaceResults(storage: Pick<Storage, 'getItem'> = localStorage): RaceResult[] {
  try {
    const raw = JSON.parse(storage.getItem(RACE_RESULTS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter(validResult).slice(0, MAX_RACE_RESULTS) : [];
  } catch { return []; }
}

export function storeRaceResult(
  result: RaceResult, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): RaceResult[] {
  const results = [result, ...loadRaceResults(storage).filter((existing) => existing.id !== result.id)]
    .slice(0, MAX_RACE_RESULTS);
  storage.setItem(RACE_RESULTS_KEY, JSON.stringify(results));
  return results;
}

export function clearRaceResults(storage: Pick<Storage, 'setItem'> = localStorage): void {
  storage.setItem(RACE_RESULTS_KEY, '[]');
}

export interface RaceHistorySummary {
  sessions: number;
  completed: number;
  laps: number;
  bestLapUs: number | null;
  bestThreeUs: number | null;
  bestRaceUs: number | null;
}

/** Stable newest-first history plus aggregate records for one leaderboard scope. */
export function summarizeRaceHistory(
  results: readonly RaceResult[], trackId: string, aircraftId: string, mode: RaceMode,
): { summary: RaceHistorySummary; recent: RaceResult[] } {
  const recent = results
    .filter((result) => result.trackId === trackId && result.aircraftId === aircraftId && result.mode === mode)
    .slice()
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const bests = personalBests(recent, trackId, aircraftId, mode);
  return {
    summary: {
      sessions: recent.length,
      completed: recent.filter((result) => result.status === 'complete').length,
      laps: recent.reduce((total, result) => total + result.laps.length, 0),
      bestLapUs: bests.lapUs,
      bestThreeUs: bests.threeUs,
      bestRaceUs: bests.raceUs,
    },
    recent,
  };
}

export function personalBests(
  results: readonly RaceResult[], trackId: string, aircraftId: string, mode: RaceMode,
): { lapUs: number | null; threeUs: number | null; raceUs: number | null } {
  const matching = results.filter((result) => result.trackId === trackId
    && result.aircraftId === aircraftId && result.mode === mode);
  const min = (values: Array<number | null>): number | null => {
    const finite = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    return finite.length ? Math.min(...finite) : null;
  };
  return {
    lapUs: min(matching.map((result) => result.bestLapUs)),
    threeUs: min(matching.map((result) => result.bestThreeUs)),
    raceUs: min(matching.filter((result) => result.status === 'complete').map((result) => result.raceUs)),
  };
}
