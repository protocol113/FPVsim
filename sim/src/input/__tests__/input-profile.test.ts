import { describe, expect, it } from 'vitest';
import { radioPresetProfile, xboxPresetProfile } from '../input';

describe('input profile safety defaults', () => {
  it('maps the observed ELRS low-throttle endpoint (+1) to the minus endpoint', () => {
    const profile = radioPresetProfile('ELRS Joystick');
    expect(profile.throttle.plus).toBe(-1);
    expect(profile.throttle.minus).toBe(1);
  });

  it('uses toggle only for gamepad presets; calibrated radio buttons follow state', () => {
    expect(xboxPresetProfile('Xbox').arm).toMatchObject({ type: 'button', behavior: 'toggle' });
  });
});
