import { describe, expect, it } from 'vitest';
import { arch, createCourseItem, gate } from '../course';
import { estimateTrackDifficulty } from '../track-difficulty';
import { createTrackPackage, identifyCourse } from '../track-package';
import type { TerrainSettings } from '../terrain';

function routedTrack(name: string, course: ReturnType<typeof identifyCourse>, terrain: TerrainSettings = {
  profile: 'flat', theme: 'grass', seed: 1, amplitudeScale: 1,
}) {
  return createTrackPackage(name, course, undefined, {
    laps: 3, checkpointIds: course.map((item) => item.id!),
    startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 },
  }, terrain);
}

describe('server-derived track difficulty', () => {
  it('leaves packages without an authored race route honestly unrated', () => {
    const track = createTrackPackage('Loose objects', [gate(0, 0, 0)]);
    expect(estimateTrackDifficulty(track)).toEqual({ rating: 0, label: 'Unrated', score: 0 });
  });

  it('separates a spacious beginner route from a dense narrow technical route', () => {
    const open = identifyCourse([
      arch(0, 0, 0, 8), gate(0, -45, 0, 4), gate(45, -45, -90, 4), gate(45, 0, 180, 4),
    ]);
    const technical = identifyCourse([
      arch(0, 0, 0, 6), gate(0, -8, 0, 0.9), gate(6, -13, -70, 0.9), gate(-1, -18, 80, 0.9),
      createCourseItem('dive-gate', 5, -23, -60, 0.9), gate(-3, -27, 100, 0.9),
      createCourseItem('raised-gate', 4, -32, -80, 0.9), gate(-4, -37, 90, 0.9),
    ]);
    const easy = estimateTrackDifficulty(routedTrack('Open', open));
    const hard = estimateTrackDifficulty(routedTrack('Technical', technical, {
      profile: 'alpine', theme: 'rock', seed: 2, amplitudeScale: 1.5,
    }));
    expect(easy.rating).toBeLessThanOrEqual(2);
    expect(hard.rating).toBeGreaterThanOrEqual(4);
    expect(hard.score).toBeGreaterThan(easy.score);
  });

  it('is deterministic and ignores timestamps and local package identity', () => {
    const course = identifyCourse([arch(0, 0, 0), gate(0, -15, 0), gate(12, -22, -60)]);
    const track = routedTrack('Stable', course);
    expect(estimateTrackDifficulty({ ...track, id: 'different_package_id', updatedAt: '2030-01-01T00:00:00.000Z' }))
      .toEqual(estimateTrackDifficulty(track));
  });
});
