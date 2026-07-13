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

/** Conservative rAF-rate controller; physics timing remains independent. */
export class AdaptiveResolutionController {
  private effective: number;
  private lowMs = 0;
  private healthyMs = 0;

  constructor(requestedScale: number) {
    this.effective = sanitizeResolutionScale(requestedScale);
  }

  get scale(): number { return this.effective; }

  reset(requestedScale: number): number {
    this.effective = sanitizeResolutionScale(requestedScale);
    this.lowMs = 0; this.healthyMs = 0;
    return this.effective;
  }

  setRequested(requestedScale: number): number {
    this.effective = Math.min(this.effective, sanitizeResolutionScale(requestedScale));
    this.lowMs = 0; this.healthyMs = 0;
    return this.effective;
  }

  update(
    fps: number, intervalMs: number, requestedScale: number,
    enabled: boolean, visible = true,
  ): number {
    const requested = sanitizeResolutionScale(requestedScale);
    if (!enabled) return this.reset(requested);
    this.effective = Math.min(this.effective, requested);
    if (!visible || !Number.isFinite(fps) || fps <= 0 || intervalMs <= 0 || intervalMs > 2_000) return this.effective;

    if (fps < 55) {
      this.lowMs += intervalMs; this.healthyMs = 0;
      if (this.lowMs >= 2_000) {
        this.effective = Math.max(MIN_RESOLUTION_SCALE, Math.round((this.effective - 0.1) * 20) / 20);
        this.lowMs = 0;
      }
    } else if (fps >= 59) {
      this.healthyMs += intervalMs; this.lowMs = 0;
      if (this.healthyMs >= 10_000 && this.effective < requested) {
        this.effective = Math.min(requested, Math.round((this.effective + 0.05) * 20) / 20);
        this.healthyMs = 0;
      }
    } else {
      this.lowMs = Math.max(0, this.lowMs - intervalMs);
      this.healthyMs = 0;
    }
    return this.effective;
  }
}
