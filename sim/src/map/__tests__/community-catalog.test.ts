import { describe, expect, it } from 'vitest';
import { CommunityTrackCatalog } from '../../../community-catalog';
import { arch, createCourseItem, gate } from '../course';
import { createTrackPackage, identifyCourse } from '../track-package';
import { encodeHeightmapLuma, HEIGHTMAP_RESOLUTION } from '../terrain';

function track(name: string, id?: string) {
  const created = createTrackPackage(name, [createCourseItem('arch', 0, 0), createCourseItem('gate-5ft', 0, -10)]);
  return id ? { ...created, id } : created;
}

describe('community track catalog', () => {
  it('publishes validated immutable packages and deduplicates identical content', () => {
    const catalog = new CommunityTrackCatalog();
    const package_ = track('Saturday GP');
    const first = catalog.publish(package_, '  Justin\u0000  ', '2026-07-13T12:00:00.000Z');
    const second = catalog.publish({ ...package_, id: 'different_local_id',
      updatedAt: '2026-07-14T11:00:00.000Z' }, 'Someone else', '2026-07-14T12:00:00.000Z');
    expect(second.id).toBe(first.id);
    expect(catalog.list()).toEqual([expect.objectContaining({ name: 'Saturday GP', author: 'Justin', objects: 2 })]);
    expect(catalog.get(first.id)).toEqual(package_);
  });

  it('searches names and authors newest-first without returning full geometry', () => {
    const catalog = new CommunityTrackCatalog();
    catalog.publish(track('Flow State'), 'Alice', '2026-07-12T12:00:00.000Z');
    catalog.publish(track('Technical Field'), 'Bob', '2026-07-13T12:00:00.000Z');
    expect(catalog.list().map((entry) => entry.name)).toEqual(['Technical Field', 'Flow State']);
    expect(catalog.list('alice').map((entry) => entry.name)).toEqual(['Flow State']);
    expect(catalog.list()[0]).not.toHaveProperty('course');
    expect(catalog.list()[0]).toMatchObject({ difficulty: { rating: 0, label: 'Unrated', score: 0 } });
    expect(catalog.list('', 0)).toHaveLength(2);
    expect(catalog.list('', 3)).toEqual([]);
  });

  it('keeps imported height samples out of bounded catalog metadata', () => {
    const catalog = new CommunityTrackCatalog();
    const heightmap = encodeHeightmapLuma(new Uint8ClampedArray(HEIGHTMAP_RESOLUTION ** 2 * 4));
    const package_ = createTrackPackage('Heightmap GP', [createCourseItem('gate-5ft', 0, 0)], undefined, null, {
      profile: 'heightmap', theme: 'rock', seed: 1, amplitudeScale: 1, heightmap,
    });
    catalog.publish(package_, 'Pilot');
    expect(catalog.list()[0].terrain).toEqual({ profile: 'heightmap', theme: 'rock', seed: 1, amplitudeScale: 1 });
    expect(JSON.stringify(catalog.list())).not.toContain(heightmap);
  });

  it('filters by its own derived route difficulty rather than publisher claims', () => {
    const course = identifyCourse([
      arch(0, 0, 0, 8), gate(0, -40, 0, 4), gate(40, -40, -90, 4), gate(40, 0, 180, 4),
    ]);
    const package_ = createTrackPackage('Open Route', course, undefined, {
      laps: 3, checkpointIds: course.map((item) => item.id!),
      startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 },
    });
    const catalog = new CommunityTrackCatalog();
    catalog.publish(package_, 'Pilot');
    const rating = catalog.list()[0].difficulty.rating;
    expect(rating).toBeGreaterThan(0);
    expect(catalog.list('', rating)).toHaveLength(1);
    const different = (rating === 5 ? 4 : rating + 1) as 1 | 2 | 3 | 4 | 5;
    expect(catalog.list('', different)).toEqual([]);
  });

  it('drops corrupt persisted records and rejects invalid publications', () => {
    const catalog = new CommunityTrackCatalog([{ id: 'wrong', author: 'x', publishedAt: 'bad', track: {} }]);
    expect(catalog.list()).toEqual([]);
    expect(() => catalog.publish({ format: 'fpvsim-track', version: 4 }, 'x')).toThrow();
  });
});
