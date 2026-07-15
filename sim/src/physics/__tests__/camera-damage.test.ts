import { describe, expect, it } from 'vitest';
import { AIRCRAFT_PROFILES } from '../aircraft';
import { applyCameraImpact, classifyLensContact, type OpticalDamageState } from '../camera-damage';
import { DAMAGE_PRESETS } from '../damage-policy';

const freshDamage = (): OpticalDamageState => ({
  lensCrackSeverity: 0,
  lensCrackUvX: 0.5,
  lensCrackUvY: 0.5,
  lensCrackPattern: 0,
  cameraDefocus: 0,
});

describe('camera damage geometry', () => {
  const base = AIRCRAFT_PROFILES['justin-5'].params;

  it('accepts the camera glass but rejects forward-arm and rear contacts', () => {
    const front = base.groundHalfExtents[0];
    const cameraZ = base.cameraOffsetBody[2];
    expect(classifyLensContact(base, [front, 0, cameraZ])).not.toBeNull();
    expect(classifyLensContact(base, [front, base.groundHalfExtents[1], cameraZ])).toBeNull();
    expect(classifyLensContact(base, [-front, 0, cameraZ])).toBeNull();
  });

  it('places the crack on the same side as the lens impact', () => {
    const front = base.groundHalfExtents[0];
    const cameraZ = base.cameraOffsetBody[2];
    const left = classifyLensContact(base, [front, -0.008, cameraZ]);
    const right = classifyLensContact(base, [front, 0.008, cameraZ]);
    expect(left?.uvX).toBeLessThan(0.5);
    expect(right?.uvX).toBeGreaterThan(0.5);
  });

  it('makes direct lens strikes likely but camera-down tumble strikes rare', () => {
    const params = { ...base, lensCrackChance: 1, cameraDefocusChance: 0 };
    const contact: [number, number, number] = [
      params.groundHalfExtents[0], 0, params.cameraOffsetBody[2],
    ];
    const impulse: [number, number, number] = [params.mass * 20, 0, 0];
    let tumbleCracks = 0;
    for (let sequence = 1; sequence <= 1000; sequence++) {
      if (applyCameraImpact(
        freshDamage(), params, DAMAGE_PRESETS.realistic, contact, impulse, sequence, 0.12,
      ).cracked) tumbleCracks++;
      expect(applyCameraImpact(
        freshDamage(), params, DAMAGE_PRESETS.realistic, contact, impulse, sequence, 1,
      ).cracked).toBe(true);
    }
    expect(tumbleCracks).toBeGreaterThan(70);
    expect(tumbleCracks).toBeLessThan(170);
  });
});
