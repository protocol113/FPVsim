import { describe, expect, it } from 'vitest';
import { box } from '../../map/course';
import { DEFAULT_TERRAIN } from '../../map/terrain';
import { DEFAULT_VIDEO_LINK, sanitizeVideoLinkSettings, VideoLinkModel } from '../video-link';

describe('analog video-link model', () => {
  it('is a true clean fast path when disabled', () => {
    const model = new VideoLinkModel([], DEFAULT_TERRAIN, DEFAULT_VIDEO_LINK);
    expect(model.evaluate([10_000, 0, 0]).quality).toBe(1);
  });

  it('degrades with distance and exact collider obstruction', () => {
    const settings = { ...DEFAULT_VIDEO_LINK, enabled: true };
    const clear = new VideoLinkModel([], DEFAULT_TERRAIN, settings);
    const blocked = new VideoLinkModel([box(0, -25, 8)], DEFAULT_TERRAIN, settings);
    const clearState = clear.evaluate([0, 2, -50]);
    const blockedState = blocked.evaluate([0, 2, -50]);
    expect(clearState.quality).toBeGreaterThan(0.98);
    expect(blockedState.obstacleHits).toBeGreaterThan(0);
    expect(blockedState.quality).toBeLessThan(clearState.quality);
    expect(clear.evaluate([0, 2, -700]).quality).toBeLessThan(0.1);
    expect(clear.evaluate([0, 0.05, -12]).terrainBlocked).toBe(false);
  });

  it('sanitizes untrusted settings', () => {
    expect(sanitizeVideoLinkSettings({ enabled: true, powerMw: 37, rangeScale: 99, interference: -1 }))
      .toEqual({ enabled: true, powerMw: 25, rangeScale: 2, interference: 0 });
  });
});
