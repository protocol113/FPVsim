import { parseTrackPackage, type TrackPackage } from './track-package';

export const TRACK_LIBRARY_KEY = 'fpvsim-track-library-v1';
export const MAX_LIBRARY_TRACKS = 100;

export function loadTrackLibrary(storage: Pick<Storage, 'getItem'> = localStorage): TrackPackage[] {
  try {
    const raw = JSON.parse(storage.getItem(TRACK_LIBRARY_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, MAX_LIBRARY_TRACKS).flatMap((entry) => {
      try { return [parseTrackPackage(entry)]; } catch { return []; }
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

export function storeTrack(track: TrackPackage, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): TrackPackage[] {
  const tracks = loadTrackLibrary(storage).filter((entry) => entry.id !== track.id);
  tracks.unshift(parseTrackPackage(track));
  const bounded = tracks.slice(0, MAX_LIBRARY_TRACKS);
  storage.setItem(TRACK_LIBRARY_KEY, JSON.stringify(bounded));
  return bounded;
}

export function removeTrack(id: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): TrackPackage[] {
  const tracks = loadTrackLibrary(storage).filter((entry) => entry.id !== id);
  storage.setItem(TRACK_LIBRARY_KEY, JSON.stringify(tracks));
  return tracks;
}
