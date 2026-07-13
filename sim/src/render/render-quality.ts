export const DEFAULT_RESOLUTION_SCALE = 1.25;
export const MIN_RESOLUTION_SCALE = 0.5;
export const MAX_RESOLUTION_SCALE = 2;
export const MAX_PIXEL_RATIO = 2.5;
/** 4K output budget: supersample smaller displays without runaway Retina cost. */
export const MAX_RENDER_PIXELS = 3840 * 2160;

export function sanitizeResolutionScale(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(MIN_RESOLUTION_SCALE, Math.min(MAX_RESOLUTION_SCALE, value))
    : DEFAULT_RESOLUTION_SCALE;
}

export function effectivePixelRatio(
  cssWidth: number,
  cssHeight: number,
  deviceRatio: number,
  resolutionScale: number,
): number {
  const width = Math.max(1, cssWidth);
  const height = Math.max(1, cssHeight);
  const dpr = Math.max(0.5, Number.isFinite(deviceRatio) ? deviceRatio : 1);
  const scale = sanitizeResolutionScale(resolutionScale);
  const pixelBudgetRatio = Math.sqrt(MAX_RENDER_PIXELS / (width * height));
  return Math.max(0.5, Math.min(dpr * scale, MAX_PIXEL_RATIO, pixelBudgetRatio));
}

export function renderDimensions(
  cssWidth: number,
  cssHeight: number,
  deviceRatio: number,
  resolutionScale: number,
): { width: number; height: number; pixelRatio: number } {
  const pixelRatio = effectivePixelRatio(cssWidth, cssHeight, deviceRatio, resolutionScale);
  return {
    width: Math.max(1, Math.floor(cssWidth * pixelRatio)),
    height: Math.max(1, Math.floor(cssHeight * pixelRatio)),
    pixelRatio,
  };
}
