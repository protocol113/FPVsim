import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RESOLUTION_SCALE, MAX_RENDER_PIXELS, effectivePixelRatio, renderDimensions,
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
});
