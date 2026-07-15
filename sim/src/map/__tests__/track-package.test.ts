import { describe, expect, it } from 'vitest';
import { arch, createCourseItem, gate, wall } from '../course';
import { encodeHeightmapLuma, HEIGHTMAP_RESOLUTION } from '../terrain';
import {
  createTrackPackage, decodeTrackShare, encodeTrackShare, parseTrackPackage, trackDownloadName, TRACK_PACKAGE_VERSION, validCourse,
} from '../track-package';

describe('portable track packages', () => {
  it('round-trips exact collider geometry through a compressed share code', async () => {
    const original = createTrackPackage('Sunday GP', [
      gate(12, -4, 35, 1.52), wall(-8, 9, 90), createCourseItem('tunnel', 15, -20),
    ]);
    const code = await encodeTrackShare(original);
    const decoded = await decodeTrackShare(code);
    expect(decoded).toEqual(original);
    expect(decoded.course.every((item) => item.id)).toBe(true);
    expect(code.length).toBeLessThan(JSON.stringify(original).length);
  });

  it('migrates the legacy editor export without trusting missing metadata', () => {
    const course = [gate(0, 0, 0)];
    const migrated = parseTrackPackage({ version: 1, name: 'Old Track', course });
    expect(migrated.format).toBe('fpvsim-track');
    expect(migrated.name).toBe('Old Track');
    expect(migrated.course.map(({ id: _id, ...item }) => item)).toEqual(course);
    expect(migrated.version).toBe(TRACK_PACKAGE_VERSION);
    expect(migrated.terrain).toMatchObject({ profile: 'flat', theme: 'grass' });
    expect(migrated.race).toBeNull();
  });

  it('round-trips an authored route and rejects dangling checkpoint identities', async () => {
    const course = createTrackPackage('Route', [
      arch(0, 0, 0),
      gate(0, -20, 0),
    ]).course;
    const race = { laps: 5, checkpointIds: course.map((item) => item.id!), startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 } };
    const track = createTrackPackage('Route', course, undefined, race);
    expect(parseTrackPackage(track).race).toEqual(race);
    expect((await decodeTrackShare(await encodeTrackShare(track))).race).toEqual(race);
    expect(() => createTrackPackage('Bad', course, undefined, { ...race, checkpointIds: ['missing', course[1].id!] })).toThrow('invalid race');
  });

  it('preserves a normalized full-3D gate orientation and migrates v2 tracks', () => {
    const item = gate(0, 0, 25);
    item.rotation = [Math.sin(Math.PI / 12), 0, 0, Math.cos(Math.PI / 12)];
    const track = createTrackPackage('Dive', [item]);
    expect(parseTrackPackage(track).course[0].rotation).toEqual(item.rotation);
    const v2 = { ...track, version: 2, course: track.course.map(({ rotation: _rotation, ...entry }) => entry) };
    expect(parseTrackPackage(v2).version).toBe(TRACK_PACKAGE_VERSION);
    expect(parseTrackPackage(v2).terrain.profile).toBe('flat');
    const invalid = structuredClone(track);
    invalid.course[0].rotation = [0, 0, 0, 2];
    expect(() => parseTrackPackage(invalid)).toThrow('invalid track geometry');
  });

  it('shares the exact authored landscape and rejects malformed terrain', async () => {
    const terrain = { profile: 'alpine' as const, theme: 'rock' as const, seed: -193, amplitudeScale: 1.35 };
    const track = createTrackPackage('Mountain GP', [gate(0, 0, 0)], undefined, null, terrain);
    expect((await decodeTrackShare(await encodeTrackShare(track))).terrain).toEqual(terrain);
    expect(() => parseTrackPackage({ ...track, terrain: { ...terrain, amplitudeScale: 9 } })).toThrow('invalid terrain');
  });

  it('round-trips compact imported height samples and migrates v4 landscapes', async () => {
    const pixels = new Uint8ClampedArray(HEIGHTMAP_RESOLUTION * HEIGHTMAP_RESOLUTION * 4).fill(255);
    const terrain = {
      profile: 'heightmap' as const, theme: 'grass' as const, seed: 0, amplitudeScale: 0.75,
      heightmap: encodeHeightmapLuma(pixels),
    };
    const track = createTrackPackage('Imported Valley', [gate(0, 0, 0)], undefined, null, terrain);
    expect((await decodeTrackShare(await encodeTrackShare(track))).terrain).toEqual(terrain);
    const v4 = { ...track, version: 4, terrain: { profile: 'rolling', theme: 'dry-grass', seed: 5, amplitudeScale: 1 } };
    expect(parseTrackPackage(v4).terrain.profile).toBe('rolling');
  });

  it('rejects malformed or pathological collider data', () => {
    const course = [gate(0, 0, 0)];
    expect(validCourse(course)).toBe(true);
    const malformed = structuredClone(course);
    malformed[0].colliders[0].center[0] = Number.NaN;
    expect(validCourse(malformed)).toBe(false);
    const badAsset = structuredClone(course) as unknown as Array<Record<string, unknown>>;
    badAsset[0].assetId = 'stolen-prefab';
    expect(validCourse(badAsset)).toBe(false);
    expect(() => parseTrackPackage({ format: 'fpvsim-track', version: 99, course })).toThrow();
  });

  it('uses a recognizable portable extension', () => {
    expect(trackDownloadName('Justin’s Fast Track!')).toBe('justin-s-fast-track.fpvtrack.json');
  });
});
