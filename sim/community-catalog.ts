import { createHash } from 'node:crypto';
import { parseTrackPackage, type TrackPackage } from './src/map/track-package';
import type { TerrainProfileId, TerrainThemeId } from './src/map/terrain';
import {
  estimateTrackDifficulty, type TrackDifficulty, type TrackDifficultyRating,
} from './src/map/track-difficulty';

export const MAX_COMMUNITY_TRACKS = 500;
export const MAX_COMMUNITY_RESULTS = 100;

export interface CommunityTrackRecord {
  id: string;
  author: string;
  publishedAt: string;
  track: TrackPackage;
}

export interface CommunityTrackSummary {
  id: string;
  name: string;
  author: string;
  publishedAt: string;
  objects: number;
  checkpoints: number;
  terrain: { profile: TerrainProfileId; theme: TerrainThemeId; seed: number; amplitudeScale: number };
  difficulty: TrackDifficulty;
}

function cleanAuthor(value: unknown): string {
  const author = typeof value === 'string' ? value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 24) : '';
  return author || 'Anonymous pilot';
}

function contentId(track: TrackPackage): string {
  // Identity follows authored content, not local library IDs/timestamps.
  return createHash('sha256').update(JSON.stringify({
    name: track.name, course: track.course, race: track.race, terrain: track.terrain,
  })).digest('hex').slice(0, 24);
}

function summary(record: CommunityTrackRecord): CommunityTrackSummary {
  return {
    id: record.id, name: record.track.name, author: record.author, publishedAt: record.publishedAt,
    objects: record.track.course.length, checkpoints: record.track.race?.checkpointIds.length ?? 0,
    terrain: {
      profile: record.track.terrain.profile, theme: record.track.terrain.theme,
      seed: record.track.terrain.seed, amplitudeScale: record.track.terrain.amplitudeScale,
    },
    difficulty: estimateTrackDifficulty(record.track),
  };
}

export function parseDifficultyFilter(value: unknown): TrackDifficultyRating | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(numeric) && numeric >= 0 && numeric <= 5
    ? numeric as TrackDifficultyRating : undefined;
}

export class CommunityTrackCatalog {
  private records: CommunityTrackRecord[];

  constructor(stored: unknown = []) {
    this.records = Array.isArray(stored) ? stored.flatMap((value): CommunityTrackRecord[] => {
      try {
        if (!value || typeof value !== 'object') return [];
        const raw = value as Partial<CommunityTrackRecord>;
        const track = parseTrackPackage(raw.track);
        if (typeof raw.id !== 'string' || raw.id !== contentId(track)
          || typeof raw.publishedAt !== 'string' || !Number.isFinite(Date.parse(raw.publishedAt))) return [];
        return [{ id: raw.id, author: cleanAuthor(raw.author), publishedAt: raw.publishedAt, track }];
      } catch { return []; }
    }).slice(0, MAX_COMMUNITY_TRACKS) : [];
  }

  publish(value: unknown, author: unknown, now = new Date().toISOString()): CommunityTrackRecord {
    const track = parseTrackPackage(value);
    const id = contentId(track);
    const existing = this.records.find((record) => record.id === id);
    if (existing) return existing;
    const record = { id, author: cleanAuthor(author), publishedAt: now, track };
    this.records = [record, ...this.records].slice(0, MAX_COMMUNITY_TRACKS);
    return record;
  }

  list(query = '', difficulty?: TrackDifficultyRating): CommunityTrackSummary[] {
    const needle = query.trim().toLocaleLowerCase().slice(0, 80);
    const requestedDifficulty = parseDifficultyFilter(difficulty);
    return this.records.filter((record) => !needle
      || record.track.name.toLocaleLowerCase().includes(needle)
      || record.author.toLocaleLowerCase().includes(needle))
      .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      .map(summary)
      .filter((record) => requestedDifficulty === undefined || record.difficulty.rating === requestedDifficulty)
      .slice(0, MAX_COMMUNITY_RESULTS);
  }

  get(id: string): TrackPackage | null {
    const record = this.records.find((candidate) => candidate.id === id);
    return record ? parseTrackPackage(record.track) : null;
  }

  describe(id: string): CommunityTrackSummary | null {
    const record = this.records.find((candidate) => candidate.id === id);
    return record ? summary(record) : null;
  }

  snapshot(): CommunityTrackRecord[] {
    return this.records.map((record) => ({ ...record, track: parseTrackPackage(record.track) }));
  }
}
