import { describe, expect, it } from 'vitest';
import { bestGhost, GhostRecorder, loadGhosts, sampleGhost, storeBestGhost } from '../ghost';

const memoryStorage = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
};

function recorded(lapMs: number) {
  const recorder = new GhostRecorder();
  recorder.start(1_000);
  recorder.push(1_000, [0, 0, 0], [1, 0, 0, 0]);
  recorder.push(1_100, [10, 0, 0], [0, 0, 0, 1]);
  return recorder.finish(1_000 + lapMs, 'track', 'track|calm', 'aircraft')!;
}

describe('best-lap ghosts', () => {
  it('records and interpolates a normalized pose', () => {
    const ghost = recorded(200);
    const sample = sampleGhost(ghost, 50)!;
    expect(sample.position[0]).toBeCloseTo(5);
    expect(Math.hypot(...sample.rotation)).toBeCloseTo(1);
    expect(sampleGhost(ghost, 201)).toBeNull();
  });

  it('keeps only the faster compatible ghost', () => {
    const storage = memoryStorage();
    storeBestGhost(recorded(200), storage);
    storeBestGhost(recorded(250), storage);
    storeBestGhost(recorded(150), storage);
    expect(loadGhosts(storage)).toHaveLength(1);
    expect(bestGhost(loadGhosts(storage), 'track|calm', 'aircraft')?.lapMs).toBe(150);
  });

  it('drops corrupt persisted entries', () => {
    const storage = memoryStorage();
    storage.setItem('fpvsim-ghost-library-v1', JSON.stringify([{ version: 1, samples: [] }]));
    expect(loadGhosts(storage)).toEqual([]);
  });
});
