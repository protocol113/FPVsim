import { describe, expect, it } from 'vitest';
import { boxerPresetProfile, presetProfileFor, radioPresetProfile, xboxPresetProfile } from '../input';

describe('input profile safety defaults', () => {
  it('maps the observed ELRS low-throttle endpoint (+1) to the minus endpoint', () => {
    const profile = radioPresetProfile('ELRS Joystick');
    expect(profile.throttle.plus).toBe(-1);
    expect(profile.throttle.minus).toBe(1);
  });

  it('uses toggle only for gamepad presets; calibrated radio buttons follow state', () => {
    expect(xboxPresetProfile('Xbox').arm).toMatchObject({ type: 'button', behavior: 'toggle' });
  });

  it('gives the RadioMaster Boxer its field-measured default, not the generic guess', () => {
    const id = 'Radiomaster Boxer Joystick (Vendor: 1209 Product: 4f54)';
    const preset = presetProfileFor(id);
    expect(preset).toEqual(boxerPresetProfile(id));
    // measured gimbal: pitch/throttle run plus-positive, opposite the generic
    // radio preset — the exact inversion the generic guess would cause.
    expect(preset.pitch.plus).toBeGreaterThan(0);
    expect(preset.throttle.plus).toBeGreaterThan(0);
    expect(preset.arm).toMatchObject({ type: 'axis', axis: 4 });
    expect(preset.experiment).toMatchObject({ type: 'axis', axis: 5 });
    expect(preset.reset).toMatchObject({ type: 'axis', axis: 6 });
    expect(preset.calibratedAt).toBeNull(); // a real user calibration must outrank it
    // other radios and pads keep their existing presets
    expect(presetProfileFor('RadioMaster TX16S Joystick')).toEqual(radioPresetProfile('RadioMaster TX16S Joystick'));
    expect(presetProfileFor('Xbox Wireless Controller')).toEqual(xboxPresetProfile('Xbox Wireless Controller'));
  });
});
