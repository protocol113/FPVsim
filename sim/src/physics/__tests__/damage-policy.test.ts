import { describe, expect, it } from 'vitest';
import { DAMAGE_PRESETS, damagePresetFor, sanitizeDamagePolicy } from '../damage-policy';
import { QuadDynamics } from '../quad';
import { defaultParams } from '../params';

describe('damage policy', () => {
  it('clamps untrusted lobby/user settings to safe physical ranges', () => {
    expect(sanitizeDamagePolicy({ enabled: true, thresholdScale: 99, severityScale: -2, opticalScale: 0.4 }))
      .toEqual({ enabled: true, thresholdScale: 4, severityScale: 0, opticalScale: 0.4 });
    expect(damagePresetFor(DAMAGE_PRESETS.forgiving)).toBe('forgiving');
  });

  it('turning damage off repairs every persistent failure without resetting flight', () => {
    const quad = new QuadDynamics(defaultParams);
    quad.s.propBend[0] = -0.8;
    quad.s.propCrumple[1] = 0.6;
    quad.s.propBladesMissing[2] = 1;
    quad.s.propChunkLoss[3] = 0.7;
    quad.s.armDelamination[0] = 0.5;
    quad.s.propBound[0] = true;
    quad.s.lensCrackSeverity = 0.9;
    quad.s.cameraDefocus = 0.5;
    quad.setDamagePolicy(DAMAGE_PRESETS.off);
    expect([...quad.s.propBend, ...quad.s.propCrumple, ...quad.s.armDelamination]).toEqual(Array(12).fill(0));
    expect([...quad.s.propBladesMissing, ...quad.s.propChunkLoss]).toEqual(Array(8).fill(0));
    expect(quad.s.propBound).toEqual([false, false, false, false]);
    expect(quad.s.lensCrackSeverity).toBe(0);
    expect(quad.s.cameraDefocus).toBe(0);
  });
});
