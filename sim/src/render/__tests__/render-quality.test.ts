import { describe, expect, it } from 'vitest';
import {
  AdaptiveResolutionController, DEFAULT_RESOLUTION_SCALE, MAX_RENDER_PIXELS, effectivePixelRatio, renderDimensions,
  sanitizeResolutionScale,
} from '../render-quality';

describe('render quality budget', () => {
  it('raises the default to 125% supersampling', () => {
    expect(DEFAULT_RESOLUTION_SCALE).toBe(1.25);
    expect(effectivePixelRatio(1920, 1080, 1, DEFAULT_RESOLUTION_SCALE)).toBe(1.25);
  });

  it('uses Retina sharpness without exceeding a 4K pixel budget', () => {
    const output = renderDimensions(1440, 900, 2, 1.25);
    expect(output.pixelRatio).toBe(2.5);
    expect(output.width * output.height).toBeLessThanOrEqual(MAX_RENDER_PIXELS);
    const fourK = renderDimensions(3840, 2160, 2, 2);
    expect(fourK).toEqual({ width: 3840, height: 2160, pixelRatio: 1 });
  });

  it('sanitizes corrupt or excessive saved settings', () => {
    expect(sanitizeResolutionScale(Number.NaN)).toBe(DEFAULT_RESOLUTION_SCALE);
    expect(sanitizeResolutionScale(8)).toBe(2);
    expect(sanitizeResolutionScale(0.1)).toBe(0.5);
  });

  it('drops only after sustained misses and recovers much more slowly', () => {
    const adaptive = new AdaptiveResolutionController(1.25);
    for (let i = 0; i < 3; i++) adaptive.update(50, 500, 1.25, true);
    expect(adaptive.scale).toBe(1.25);
    adaptive.update(50, 500, 1.25, true);
    expect(adaptive.scale).toBe(1.15);
    for (let i = 0; i < 19; i++) adaptive.update(60, 500, 1.25, true);
    expect(adaptive.scale).toBe(1.15);
    adaptive.update(60, 500, 1.25, true);
    expect(adaptive.scale).toBe(1.2);
  });

  it('ignores hidden-tab throttling and restores requested quality when disabled', () => {
    const adaptive = new AdaptiveResolutionController(1.5);
    for (let i = 0; i < 20; i++) adaptive.update(1, 500, 1.5, true, false);
    expect(adaptive.scale).toBe(1.5);
    for (let i = 0; i < 4; i++) adaptive.update(40, 500, 1.5, true);
    expect(adaptive.scale).toBe(1.4);
    expect(adaptive.update(40, 500, 1.5, false)).toBe(1.5);
  });
});
