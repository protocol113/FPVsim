import { describe, expect, it } from 'vitest';
import { gate } from '../course';
import { loadTrackLibrary, removeTrack, storeTrack, TRACK_LIBRARY_KEY } from '../track-library';
import { createTrackPackage } from '../track-package';

class MemoryStorage {
  value = new Map<string, string>();
  getItem(key: string): string | null { return this.value.get(key) ?? null; }
  setItem(key: string, value: string): void { this.value.set(key, value); }
}

describe('browser track library', () => {
  it('stores multiple tracks and replaces revisions by stable id', () => {
    const storage = new MemoryStorage();
    const first = createTrackPackage('First', [gate(0, 0, 0)]);
    const second = createTrackPackage('Second', [gate(4, 0, 0)]);
    storeTrack(first, storage);
    storeTrack(second, storage);
    const revision = createTrackPackage('First revised', [gate(8, 0, 0)], first);
    storeTrack(revision, storage);
    expect(loadTrackLibrary(storage)).toHaveLength(2);
    expect(loadTrackLibrary(storage).find((track) => track.id === first.id)?.name).toBe('First revised');
  });

  it('ignores corrupt entries and removes tracks explicitly', () => {
    const storage = new MemoryStorage();
    const track = createTrackPackage('Valid', [gate(0, 0, 0)]);
    storage.setItem(TRACK_LIBRARY_KEY, JSON.stringify([{ nonsense: true }, track]));
    expect(loadTrackLibrary(storage)).toEqual([track]);
    expect(removeTrack(track.id, storage)).toEqual([]);
  });
});
