import type { Vec3 } from './math3d';

export interface WindSettings {
  enabled: boolean;
  /** Direction the air travels, clockwise from North. */
  directionDeg: number;
  speedMs: number;
  /** 0 = steady, 1 = strong multi-scale gust variation. */
  gustStrength: number;
  seed: number;
}

export const DEFAULT_WIND: WindSettings = {
  enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815,
};

export function sanitizeWindSettings(value: unknown): WindSettings {
  const raw = value && typeof value === 'object' ? value as Partial<WindSettings> : {};
  const finite = (input: unknown, fallback: number): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : fallback;
  const direction = finite(raw.directionDeg, 0);
  return {
    enabled: raw.enabled === true,
    directionDeg: ((direction % 360) + 360) % 360,
    speedMs: Math.max(0, Math.min(25, finite(raw.speedMs, 0))),
    gustStrength: Math.max(0, Math.min(1, finite(raw.gustStrength, 0.25))),
    seed: Math.round(finite(raw.seed, DEFAULT_WIND.seed)) | 0,
  };
}

/** Three.js +Y yaw that points local +X cloth downwind. */
export function windTravelYawThree(directionDeg: number): number {
  return Math.PI / 2 - directionDeg * Math.PI / 180;
}

/** Deterministic, continuous wind field. No sampled RNG and no per-step state. */
export class WindField {
  readonly settings: WindSettings;

  constructor(settings: WindSettings) { this.settings = sanitizeWindSettings(settings); }

  velocityAt(positionNed: ArrayLike<number>, timeS: number, out: Vec3 = [0, 0, 0]): Vec3 {
    const s = this.settings;
    if (!s.enabled || s.speedMs <= 0) { out.fill(0); return out; }
    const phase = s.seed * 0.000137 + positionNed[0] * 0.011 + positionNed[1] * 0.017;
    const slow = Math.sin(timeS * 0.43 + phase);
    const medium = Math.sin(timeS * 1.17 - phase * 1.73 + 1.9);
    const quick = Math.sin(timeS * 2.83 + phase * 2.41 - 0.7);
    const gust = s.gustStrength * (0.24 * slow + 0.12 * medium + 0.05 * quick);
    const speed = s.speedMs * Math.max(0.35, 1 + gust);
    const directionWobble = s.gustStrength * (0.11 * slow + 0.045 * medium);
    const direction = s.directionDeg * Math.PI / 180 + directionWobble;
    out[0] = Math.cos(direction) * speed;
    out[1] = Math.sin(direction) * speed;
    out[2] = s.speedMs * s.gustStrength * 0.045 * Math.sin(timeS * 0.79 + phase * 1.31);
    return out;
  }
}
