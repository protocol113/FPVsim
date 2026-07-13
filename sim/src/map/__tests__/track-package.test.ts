import { describe, expect, it } from 'vitest';
import { gate, wall } from '../course';
import {
  createTrackPackage, decodeTrackShare, encodeTrackShare, parseTrackPackage, trackDownloadName, validCourse,
} from '../track-package';

describe('portable track packages', () => {
  it('round-trips exact collider geometry through a compressed share code', async () => {
    const original = createTrackPackage('Sunday GP', [gate(12, -4, 35, 1.52), wall(-8, 9, 90)]);
    const code = await encodeTrackShare(original);
    const decoded = await decodeTrackShare(code);
    expect(decoded).toEqual(original);
    expect(code.length).toBeLessThan(JSON.stringify(original).length);
  });

  it('migrates the legacy editor export without trusting missing metadata', () => {
    const course = [gate(0, 0, 0)];
    const migrated = parseTrackPackage({ version: 1, name: 'Old Track', course });
    expect(migrated.format).toBe('fpvsim-track');
    expect(migrated.name).toBe('Old Track');
    expect(migrated.course).toEqual(course);
  });

  it('rejects malformed or pathological collider data', () => {
    const course = [gate(0, 0, 0)];
    expect(validCourse(course)).toBe(true);
    const malformed = structuredClone(course);
    malformed[0].colliders[0].center[0] = Number.NaN;
    expect(validCourse(malformed)).toBe(false);
    expect(() => parseTrackPackage({ format: 'fpvsim-track', version: 99, course })).toThrow();
  });

  it('uses a recognizable portable extension', () => {
    expect(trackDownloadName('Justin’s Fast Track!')).toBe('justin-s-fast-track.fpvtrack.json');
  });
});
