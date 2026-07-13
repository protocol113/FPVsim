import { parseTrackPackage, type TrackPackage } from './track-package';
import { TERRAIN_PROFILES, TERRAIN_THEMES, type TerrainProfileId, type TerrainThemeId } from './terrain';
import {
  TRACK_DIFFICULTY_LABELS, type TrackDifficulty, type TrackDifficultyRating,
} from './track-difficulty';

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

function endpoint(path = ''): string {
  const configured = import.meta.env.VITE_COMMUNITY_URL as string | undefined;
  if (configured) return `${configured.replace(/\/$/, '')}${path}`;
  return `${location.origin}/api/tracks${path}`;
}

async function responseJson(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error : `community service returned ${response.status}`;
    throw new Error(message);
  }
  return body;
}

function validSummary(value: unknown): value is CommunityTrackSummary {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<CommunityTrackSummary>;
  return typeof entry.id === 'string' && /^[a-f0-9]{24}$/.test(entry.id)
    && typeof entry.name === 'string' && entry.name.length <= 80
    && typeof entry.author === 'string' && entry.author.length <= 24
    && typeof entry.publishedAt === 'string' && Number.isFinite(Date.parse(entry.publishedAt))
    && Number.isInteger(entry.objects) && entry.objects! >= 0 && entry.objects! <= 500
    && Number.isInteger(entry.checkpoints) && entry.checkpoints! >= 0 && entry.checkpoints! <= 200
    && Boolean(entry.terrain)
    && TERRAIN_PROFILES.some(({ id }) => id === entry.terrain!.profile)
    && TERRAIN_THEMES.some(({ id }) => id === entry.terrain!.theme)
    && Number.isInteger(entry.terrain!.seed)
    && entry.terrain!.seed >= -0x80000000 && entry.terrain!.seed <= 0x7fffffff
    && typeof entry.terrain!.amplitudeScale === 'number' && Number.isFinite(entry.terrain!.amplitudeScale)
    && entry.terrain!.amplitudeScale >= 0.25 && entry.terrain!.amplitudeScale <= 2
    && !('heightmap' in entry.terrain!)
    && Boolean(entry.difficulty) && Number.isInteger(entry.difficulty!.rating)
    && entry.difficulty!.rating >= 0 && entry.difficulty!.rating <= 5
    && entry.difficulty!.label === TRACK_DIFFICULTY_LABELS[entry.difficulty!.rating as TrackDifficultyRating]
    && typeof entry.difficulty!.score === 'number' && Number.isFinite(entry.difficulty!.score)
    && entry.difficulty!.score >= 0 && entry.difficulty!.score <= 5
    && (entry.difficulty!.rating === 0 ? entry.difficulty!.score === 0 : entry.difficulty!.score >= 1);
}

function normalizeSummary(value: unknown): CommunityTrackSummary | null {
  if (!value || typeof value !== 'object') return null;
  // Community summary versioning predates difficulty. Older compatible relays
  // remain browsable as Unrated until they upgrade; no estimate is invented.
  const candidate = 'difficulty' in value ? value : {
    ...value, difficulty: { rating: 0, label: TRACK_DIFFICULTY_LABELS[0], score: 0 },
  };
  return validSummary(candidate) ? candidate : null;
}

export async function listCommunityTracks(query = '', difficulty?: TrackDifficultyRating): Promise<CommunityTrackSummary[]> {
  const parameters = new URLSearchParams({ q: query.slice(0, 80) });
  if (difficulty !== undefined) parameters.set('difficulty', String(difficulty));
  const body = await responseJson(await fetch(`${endpoint()}?${parameters}`));
  if (!body || typeof body !== 'object' || !Array.isArray((body as { tracks?: unknown }).tracks)) {
    throw new Error('community catalog returned invalid data');
  }
  return (body as { tracks: unknown[] }).tracks
    .map(normalizeSummary).filter((entry): entry is CommunityTrackSummary => Boolean(entry)).slice(0, 100);
}

export async function getCommunityTrack(id: string): Promise<TrackPackage> {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('invalid community track id');
  return parseTrackPackage(await responseJson(await fetch(endpoint(`/${id}`))));
}

export async function publishCommunityTrack(track: TrackPackage, author: string): Promise<CommunityTrackSummary> {
  const body = await responseJson(await fetch(endpoint(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ track: parseTrackPackage(track), author: author.slice(0, 24) }),
  }));
  const published = normalizeSummary(body && typeof body === 'object' ? (body as { track?: unknown }).track : null);
  if (!published) throw new Error('community catalog returned an invalid publication');
  return published;
}
