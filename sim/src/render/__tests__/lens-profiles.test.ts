import { describe, expect, it } from 'vitest';
import { LENS_PROFILES } from '../lensProfiles';
import { defaultRenderSettings } from '../scene';

describe('Gyroflow lens presets', () => {
  it('uses Justin’s calibrated Foxeer CL1213 8 MP 1.7 mm lens by default', () => {
    expect(defaultRenderSettings.lensProfile).toBe('foxeer-cl1213-8mp');
    expect(LENS_PROFILES['foxeer-cl1213-8mp'].distortion).toEqual([
      0.1438757138262232,
      -0.05601189552349059,
      -0.016350280941339383,
      0.015451258467793933,
    ]);
  });

  it('keeps every calibrated profile finite and normalized', () => {
    for (const profile of Object.values(LENS_PROFILES)) {
      expect(profile.intrinsics.every(Number.isFinite)).toBe(true);
      expect(profile.distortion.every(Number.isFinite)).toBe(true);
      expect(profile.intrinsics[0]).toBeGreaterThan(0);
      expect(profile.intrinsics[1]).toBeGreaterThan(0);
      expect(profile.intrinsics[2]).toBeGreaterThan(0);
      expect(profile.intrinsics[2]).toBeLessThan(1);
      expect(profile.intrinsics[3]).toBeGreaterThan(0);
      expect(profile.intrinsics[3]).toBeLessThan(1);
    }
  });
});
