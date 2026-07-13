export type DamagePresetId = 'off' | 'forgiving' | 'realistic' | 'custom';

export interface DamagePolicy {
  enabled: boolean;
  /** Multiplies every permanent-damage onset speed. 1 = physical baseline. */
  thresholdScale: number;
  /** Multiplies accumulated bend/crumple/delamination/fracture severity. */
  severityScale: number;
  /** Independent lens crack/focus probability and severity multiplier. */
  opticalScale: number;
}

export const DAMAGE_PRESETS: Record<Exclude<DamagePresetId, 'custom'>, DamagePolicy> = {
  off: { enabled: false, thresholdScale: 3, severityScale: 0, opticalScale: 0 },
  forgiving: { enabled: true, thresholdScale: 1.75, severityScale: 0.55, opticalScale: 0.35 },
  realistic: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
};

export function sanitizeDamagePolicy(value: unknown): DamagePolicy {
  const raw = value && typeof value === 'object' ? value as Partial<DamagePolicy> : {};
  const clamp = (number: unknown, min: number, max: number, fallback: number): number =>
    typeof number === 'number' && Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
  return {
    enabled: raw.enabled !== false,
    thresholdScale: clamp(raw.thresholdScale, 1, 4, 1),
    severityScale: clamp(raw.severityScale, 0, 1, 1),
    opticalScale: clamp(raw.opticalScale, 0, 1, 1),
  };
}

export function damagePresetFor(policy: DamagePolicy): DamagePresetId {
  for (const [id, preset] of Object.entries(DAMAGE_PRESETS)) {
    if (policy.enabled === preset.enabled && policy.thresholdScale === preset.thresholdScale
      && policy.severityScale === preset.severityScale && policy.opticalScale === preset.opticalScale) {
      return id as DamagePresetId;
    }
  }
  return 'custom';
}
