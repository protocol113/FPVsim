import { describe, expect, it } from 'vitest';
import { loadTrainingRecords, storeTrainingRecord, TrainingSession, trainingRecordKey } from '../training';
import type { RaceEvent } from '../tracker';

const checkpoint = (radial: number): RaceEvent => ({
  type: 'checkpoint', atUs: 1, lap: 1, checkpoint: 1, splitUs: 1, nextCheckpoint: 0,
  accuracy: { lateral: radial, vertical: 0, radial },
});

const lap = (lapUs: number): RaceEvent => ({
  type: 'lap', atUs: lapUs, lap: 1, lapUs, raceUs: lapUs, bestLapUs: lapUs, nextCheckpoint: 1,
});

describe('structured training drills', () => {
  it('scores twenty precision gates by normalized distance from center', () => {
    const session = new TrainingSession('precision');
    let progress = session.progress();
    for (let i = 0; i < 10; i++) progress = session.accept(checkpoint(0.1))!;
    for (let i = 0; i < 10; i++) progress = session.accept(checkpoint(0.5))!;
    expect(progress).toMatchObject({ complete: true, progress: 20, target: 20, score: 70 });
    expect(progress.detail).toBe('center streak 0 · best 10');
  });

  it('scores five-lap consistency from fastest-to-slowest spread', () => {
    const session = new TrainingSession('consistency');
    let progress = session.progress();
    for (const time of [20_000_000, 20_100_000, 19_900_000, 20_050_000, 19_950_000]) {
      progress = session.accept(lap(time))!;
    }
    expect(progress).toMatchObject({ complete: true, progress: 5, target: 5, score: 95 });
    expect(progress.detail).toBe('lap spread 0.200 s');
  });

  it('retains only the best setup-specific score and rejects corrupt storage', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    storeTrainingRecord('track|aircraft|precision', 72, storage);
    storeTrainingRecord('track|aircraft|precision', 64, storage);
    expect(loadTrainingRecords(storage)).toMatchObject([{ key: 'track|aircraft|precision', score: 72 }]);
    values.set('fpvsim-training-records-v1', '[{"key":"x","score":999,"at":"bad"}]');
    expect(loadTrainingRecords(storage)).toEqual([]);
  });

  it('fingerprints large custom-landscape environments into bounded stable keys', () => {
    const environment = JSON.stringify({ track: 'custom', heightmap: 'x'.repeat(22_188) });
    const first = trainingRecordKey(environment, 'aer-elite-11', 'precision');
    expect(first).toBe(trainingRecordKey(environment, 'aer-elite-11', 'precision'));
    expect(first.length).toBeLessThan(64);
    expect(first).not.toBe(trainingRecordKey(environment + 'y', 'aer-elite-11', 'precision'));
  });
});
