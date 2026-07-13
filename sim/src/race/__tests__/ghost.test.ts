import { describe, expect, it } from 'vitest';
import {
  bestGhost, compareGhostLines, compatibleGhosts, GhostRecorder, loadGhosts, removeGhostLap, sampleGhost,
  MAX_LIBRARY_SAMPLES, storeBestGhost, storeGhostLap,
} from '../ghost';

const memoryStorage = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
};

function recorded(lapMs: number, createdAt?: string) {
  const recorder = new GhostRecorder();
  recorder.start(1_000);
  recorder.push(1_000, [0, 0, 0], [1, 0, 0, 0], [-1, 0.5, 0.2, 0]);
  recorder.push(1_100, [10, 0, 0], [0, 0, 0, 1], [1, -0.5, 0.8, 0.4]);
  const ghost = recorder.finish(1_000 + lapMs, 'track', 'track|calm', 'aircraft')!;
  if (createdAt) ghost.createdAt = createdAt;
  return ghost;
}

describe('best-lap ghosts', () => {
  it('records and interpolates a normalized pose', () => {
    const ghost = recorded(200);
    const sample = sampleGhost(ghost, 50)!;
    expect(sample.position[0]).toBeCloseTo(5);
    expect(Math.hypot(...sample.rotation)).toBeCloseTo(1);
    expect(sample.controls).toEqual([0, 0, 0.5, 0.2]);
    expect(sampleGhost(ghost, 201)).toBeNull();
  });

  it('spatially aligns a slower attempt to the PB without reversing progress', () => {
    const reference = recorded(200);
    const slower = recorded(300);
    slower.samples[1].tMs = 150;
    const comparison = compareGhostLines(reference, slower);
    expect(comparison.map((point) => point.referenceIndex)).toEqual([0, 1]);
    expect(comparison[0].deltaMs).toBe(0);
    expect(comparison[1].deltaMs).toBe(50);
    expect(comparison[1].distanceM).toBe(0);
  });

  it('keeps only the faster compatible ghost', () => {
    const storage = memoryStorage();
    storeBestGhost(recorded(200), storage);
    storeBestGhost(recorded(250), storage);
    storeBestGhost(recorded(150), storage);
    expect(loadGhosts(storage)).toHaveLength(1);
    expect(bestGhost(loadGhosts(storage), 'track|calm', 'aircraft')?.lapMs).toBe(150);
    expect(loadGhosts(storage)[0].samples[0].controls).toEqual([-1, 0.5, 0.2, 0]);
  });

  it('drops corrupt persisted entries', () => {
    const storage = memoryStorage();
    storage.setItem('fpvsim-ghost-library-v1', JSON.stringify([{ version: 1, samples: [] }]));
    expect(loadGhosts(storage)).toEqual([]);
  });

  it('loads legacy pose-only compact ghosts without inventing controls', () => {
    const storage = memoryStorage();
    const ghost = recorded(200);
    storage.setItem('fpvsim-ghost-library-v1', JSON.stringify([{ v: 1, t: ghost.trackId,
      e: ghost.environmentId, a: ghost.aircraftId, l: ghost.lapMs, c: ghost.createdAt,
      s: ghost.samples.map((sample) => [sample.tMs, ...sample.position, ...sample.rotation]) }]));
    expect(loadGhosts(storage)[0].samples[0].controls).toBeUndefined();
  });

  it('keeps the fastest lap plus five newest attempts for analysis', () => {
    const storage = memoryStorage();
    for (let index = 0; index < 9; index++) {
      storeGhostLap(recorded(300 - index * 10, new Date(2026, 0, index + 1).toISOString()), storage);
    }
    // Add an old fastest lap; recency pruning must never discard the race ghost.
    const fastest = recorded(100, new Date(2025, 0, 1).toISOString());
    storeGhostLap(fastest, storage);
    const compatible = compatibleGhosts(loadGhosts(storage), 'track|calm', 'aircraft');
    expect(compatible).toHaveLength(6);
    expect(bestGhost(compatible, 'track|calm', 'aircraft')?.lapMs).toBe(100);
    expect(compatible.filter((ghost) => ghost.lapMs !== 100).map((ghost) => ghost.lapMs))
      .toEqual([220, 230, 240, 250, 260]);
  });

  it('deletes one selected attempt without disturbing the others', () => {
    const storage = memoryStorage();
    const a = recorded(200, '2026-01-01T00:00:00.000Z');
    const b = recorded(210, '2026-01-02T00:00:00.000Z');
    storeGhostLap(a, storage); storeGhostLap(b, storage);
    removeGhostLap(b, storage);
    expect(loadGhosts(storage).map((ghost) => ghost.lapMs)).toEqual([200]);
  });

  it('bounds aggregate samples across many environments', () => {
    const storage = memoryStorage();
    for (let index = 0; index < 20; index++) {
      const ghost = recorded(200, new Date(2026, 0, index + 1).toISOString());
      ghost.environmentId = `environment-${index}`;
      ghost.samples = Array.from({ length: 2_000 }, () => ({ ...ghost.samples[0] }));
      storeGhostLap(ghost, storage);
    }
    const stored = loadGhosts(storage);
    expect(stored.reduce((sum, ghost) => sum + ghost.samples.length, 0)).toBeLessThanOrEqual(MAX_LIBRARY_SAMPLES);
    expect(stored).toHaveLength(12);
  });
});
