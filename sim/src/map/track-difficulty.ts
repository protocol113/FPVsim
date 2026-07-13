import type { CourseItem } from './course';
import { TERRAIN_PROFILES } from './terrain';
import type { TrackPackage } from './track-package';

export type TrackDifficultyRating = 0 | 1 | 2 | 3 | 4 | 5;

export interface TrackDifficulty {
  /** Zero means the package has no authored route and cannot be estimated honestly. */
  rating: TrackDifficultyRating;
  label: 'Unrated' | 'Beginner' | 'Intermediate' | 'Advanced' | 'Expert' | 'Extreme';
  /** Stable continuous value retained for future sorting; never trusted from publishers. */
  score: number;
}

export const TRACK_DIFFICULTY_LABELS: Readonly<Record<TrackDifficultyRating, TrackDifficulty['label']>> = {
  0: 'Unrated', 1: 'Beginner', 2: 'Intermediate', 3: 'Advanced', 4: 'Expert', 5: 'Extreme',
};

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

function distance(a: CourseItem, b: CourseItem): number {
  return Math.hypot(
    b.position[0] - a.position[0], b.position[1] - a.position[1], b.position[2] - a.position[2],
  );
}

/**
 * Estimate technical difficulty from validated authored truth. This is a discovery aid,
 * not a lap-time prediction: pilot votes and publisher-provided labels are deliberately
 * excluded so an anonymous catalog cannot spoof or brigade the value.
 */
export function estimateTrackDifficulty(track: TrackPackage): TrackDifficulty {
  if (!track.race || track.race.checkpointIds.length < 2) {
    return { rating: 0, label: TRACK_DIFFICULTY_LABELS[0], score: 0 };
  }
  const byId = new Map(track.course.map((item) => [item.id, item]));
  const route = track.race.checkpointIds.map((id) => byId.get(id)).filter((item): item is CourseItem => Boolean(item));
  if (route.length !== track.race.checkpointIds.length) {
    return { rating: 0, label: TRACK_DIFFICULTY_LABELS[0], score: 0 };
  }

  const legs = route.map((item, index) => distance(item, route[(index + 1) % route.length]));
  const meanLegM = legs.reduce((sum, value) => sum + value, 0) / legs.length;
  const turnsDeg = route.map((item, index) => {
    const previous = route[(index - 1 + route.length) % route.length];
    const next = route[(index + 1) % route.length];
    const incoming = [item.position[0] - previous.position[0], item.position[1] - previous.position[1], item.position[2] - previous.position[2]];
    const outgoing = [next.position[0] - item.position[0], next.position[1] - item.position[1], next.position[2] - item.position[2]];
    const lengths = Math.hypot(...incoming) * Math.hypot(...outgoing);
    if (lengths < 1e-6) return 180;
    const cosine = clamp(incoming.reduce((sum, value, axis) => sum + value * outgoing[axis], 0) / lengths, -1, 1);
    return Math.acos(cosine) * 180 / Math.PI;
  }).sort((a, b) => b - a);
  // The harder half of the corners better represents a track than long setup straights do.
  const hardCornerCount = Math.max(1, Math.ceil(turnsDeg.length / 2));
  const hardCornerMeanDeg = turnsDeg.slice(0, hardCornerCount).reduce((sum, value) => sum + value, 0) / hardCornerCount;
  const gates = route.filter((item) => item.type === 'gate');
  const narrowestOpeningM = gates.length ? Math.min(...gates.map((item) => item.size)) : 8;
  const heights = route.map((item) => item.position[1]);
  const verticalSpanM = Math.max(...heights) - Math.min(...heights);
  const reliefM = (TERRAIN_PROFILES.find((profile) => profile.id === track.terrain.profile)?.amplitudeM ?? 0)
    * track.terrain.amplitudeScale;
  const specialCount = route.filter((item) => item.assetId === 'dive-gate' || item.assetId === 'raised-gate').length;

  const score = 1
    + clamp((route.length - 4) * 0.055, 0, 0.85)
    + clamp((2.4 - narrowestOpeningM) / 1.25, 0, 1.25)
    + clamp(hardCornerMeanDeg / 125, 0, 1.25)
    + clamp((24 - meanLegM) / 22, 0, 0.7)
    + clamp(verticalSpanM / 10, 0, 0.7)
    + clamp(reliefM / 45, 0, 0.7)
    + clamp(specialCount * 0.18, 0, 0.55);
  const roundedScore = Math.round(clamp(score, 1, 5) * 100) / 100;
  const rating: TrackDifficultyRating = roundedScore < 2.1 ? 1
    : roundedScore < 2.85 ? 2
      : roundedScore < 3.6 ? 3
        : roundedScore < 4.35 ? 4 : 5;
  return { rating, label: TRACK_DIFFICULTY_LABELS[rating], score: roundedScore };
}
