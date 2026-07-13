import type { RaceEvent } from './tracker';

export type TrainingMode = 'off' | 'precision' | 'consistency';

export interface TrainingProgress {
  mode: Exclude<TrainingMode, 'off'>;
  complete: boolean;
  progress: number;
  target: number;
  score: number;
  headline: string;
  detail: string;
}

export interface TrainingRecord {
  key: string;
  score: number;
  at: string;
}

export const TRAINING_RECORDS_KEY = 'fpvsim-training-records-v1';
export const MAX_TRAINING_RECORDS = 100;

/** Compact deterministic identity; avoids copying a 22 KB heightmap into each record key. */
export function trainingRecordKey(
  environmentId: string, aircraftId: string, mode: Exclude<TrainingMode, 'off'>,
): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < environmentId.length; index++) {
    const code = environmentId.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  const fingerprint = `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
  return `${aircraftId}|${mode}|${fingerprint}`;
}

export class TrainingSession {
  private gateScores: number[] = [];
  private lapsUs: number[] = [];
  private streak = 0;
  private bestStreak = 0;

  constructor(readonly mode: Exclude<TrainingMode, 'off'>) {}

  accept(event: RaceEvent): TrainingProgress | null {
    if (this.mode === 'precision' && event.type === 'checkpoint') {
      const gateScore = Math.round(Math.max(0, 1 - Math.min(1, event.accuracy.radial)) * 100);
      this.gateScores.push(gateScore);
      this.streak = gateScore >= 75 ? this.streak + 1 : 0;
      this.bestStreak = Math.max(this.bestStreak, this.streak);
      return this.progress();
    }
    if (this.mode === 'consistency' && event.type === 'lap') {
      this.lapsUs.push(event.lapUs);
      return this.progress();
    }
    return null;
  }

  progress(): TrainingProgress {
    if (this.mode === 'precision') {
      const target = 20;
      const samples = this.gateScores.slice(0, target);
      const score = samples.length ? Math.round(samples.reduce((sum, value) => sum + value, 0) / samples.length) : 0;
      return {
        mode: this.mode, complete: samples.length >= target, progress: Math.min(samples.length, target), target, score,
        headline: `PRECISION ${Math.min(samples.length, target)}/${target} · ${score}%`,
        detail: `center streak ${this.streak} · best ${this.bestStreak}`,
      };
    }
    const target = 5;
    const samples = this.lapsUs.slice(0, target);
    const mean = samples.length ? samples.reduce((sum, value) => sum + value, 0) / samples.length : 0;
    const spread = samples.length > 1 ? Math.max(...samples) - Math.min(...samples) : 0;
    const score = samples.length > 1 && mean > 0 ? Math.round(Math.max(0, 100 - spread / mean * 500)) : 0;
    return {
      mode: this.mode, complete: samples.length >= target, progress: Math.min(samples.length, target), target, score,
      headline: `CONSISTENCY ${Math.min(samples.length, target)}/${target}${samples.length > 1 ? ` · ${score}%` : ''}`,
      detail: samples.length > 1 ? `lap spread ${(spread / 1_000_000).toFixed(3)} s` : 'complete five clean laps',
    };
  }
}

function validRecord(value: unknown): value is TrainingRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TrainingRecord>;
  return typeof record.key === 'string' && record.key.length >= 1 && record.key.length <= 256
    && typeof record.score === 'number' && Number.isInteger(record.score) && record.score >= 0 && record.score <= 100
    && typeof record.at === 'string' && Number.isFinite(Date.parse(record.at));
}

export function loadTrainingRecords(storage: Pick<Storage, 'getItem'> = localStorage): TrainingRecord[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(TRAINING_RECORDS_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(validRecord).slice(0, MAX_TRAINING_RECORDS) : [];
  } catch { return []; }
}

export function storeTrainingRecord(
  key: string, score: number, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): TrainingRecord[] {
  const previous = loadTrainingRecords(storage);
  const best = Math.max(Math.round(score), ...previous.filter((record) => record.key === key).map((record) => record.score), 0);
  const records = [{ key, score: best, at: new Date().toISOString() }, ...previous.filter((record) => record.key !== key)]
    .slice(0, MAX_TRAINING_RECORDS);
  storage.setItem(TRAINING_RECORDS_KEY, JSON.stringify(records));
  return records;
}
