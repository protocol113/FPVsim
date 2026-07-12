import { describe, expect, it } from 'vitest';
import {
  AIRCRAFT_PROFILE_LIST,
  AIRCRAFT_PROFILES,
  AER_DERIVED_INERTIA,
  AER_MASS_MODEL,
  AER_OFFICIAL_FC_TUNE,
  FC_TUNE_SETTING_NAMES,
  resolveAircraftParams,
} from '../aircraft';
import { QuadDynamics } from '../quad';

describe('aircraft profiles', () => {
  it('defines three complete independent parameter sets', () => {
    expect(AIRCRAFT_PROFILE_LIST.map((p) => p.id)).toEqual([
      'justin-5',
      'multigp-pro-7',
      'aer-elite-11',
    ]);
    const keys = Object.keys(AIRCRAFT_PROFILES['justin-5'].params).sort();
    for (const p of AIRCRAFT_PROFILE_LIST) {
      expect(Object.keys(p.params).sort()).toEqual(keys);
      expect(p.params.mass).toBeGreaterThan(0);
      expect(p.params.cT).toBeGreaterThan(0);
      expect(p.params.inertia.every((v) => v > 0)).toBe(true);
    }
  });

  it('keeps profile arrays isolated and applies tuning overrides last', () => {
    const resolved = resolveAircraftParams('multigp-pro-7', { mass: 1.1 });
    expect(resolved.mass).toBe(1.1);
    expect(resolved.propRadius).toBeCloseTo(0.0889);
    resolved.inertia[0] = 99;
    expect(AIRCRAFT_PROFILES['multigp-pro-7'].params.inertia[0]).toBe(0.0076);
    expect(AIRCRAFT_PROFILES['justin-5'].params.inertia[0]).toBe(0.001004);
  });

  it('has usable hover and spec-limited thrust envelopes', () => {
    for (const p of AIRCRAFT_PROFILE_LIST) {
      const x = p.params;
      const hoverRpm = Math.sqrt((x.mass * x.gravity) / (4 * x.cT)) * 60 / (2 * Math.PI);
      const ceiling = x.motorRpmLimit || x.motorKvRpmPerVolt * x.batteryCells * x.cellVoltageFull;
      expect(hoverRpm).toBeLessThan(ceiling * 0.85);
      expect(hoverRpm).toBeGreaterThan(1000);
    }
  });

  it('does not clamp individual motors at Betaflight average-RPM targets', () => {
    for (const id of ['multigp-pro-7', 'aer-elite-11'] as const) {
      const p = AIRCRAFT_PROFILES[id].params;
      const quad = new QuadDynamics(p);
      for (let i = 0; i < p.physicsRateHz * 2; i++) quad.step([1, 1, 1, 1], 1 / p.physicsRateHz);
      const maxRpm = Math.max(...quad.s.motorOmega) * 60 / (2 * Math.PI);
      // This deliberately bypasses the FC. Free motor dynamics must be able
      // to cross the profile target; Betaflight limits filtered average RPM
      // while preserving attitude-control differential between motors.
      expect(maxRpm).toBeGreaterThan(p.motorRpmLimit * 1.01);
    }
  });

  it('ships a complete AER tune seed without overriding pilot rates', () => {
    expect(Object.keys(AER_OFFICIAL_FC_TUNE).sort()).toEqual([...FC_TUNE_SETTING_NAMES].sort());
    expect(
      Object.keys(AER_OFFICIAL_FC_TUNE).some(
        (k) => k === 'rates_type' || k.endsWith('_rc_rate') || k.endsWith('_srate') || k.endsWith('_expo'),
      ),
    ).toBe(false);
    expect(AIRCRAFT_PROFILES['aer-elite-11'].fcTuneSeed).toBe(AER_OFFICIAL_FC_TUNE);
    expect(AIRCRAFT_PROFILES['multigp-pro-7'].fcTuneSeed).toBeNull();
  });

  it('does not double-damp the official AER tune with a large aero rate moment', () => {
    expect(AIRCRAFT_PROFILES['aer-elite-11'].params.rateDamping).toEqual([
      0.0012, 0.0012, 0.0008,
    ]);
  });

  it('uses a two-harmonic vibration signature for the AER bi-blades', () => {
    const aer = AIRCRAFT_PROFILES['aer-elite-11'].params;
    expect(aer.vibHarm2Scale).toBeGreaterThan(0);
    expect(aer.vibHarm3Scale).toBe(0);
  });

  it('derives AER inertia from a component model totaling the measured AUW', () => {
    const m = AER_MASS_MODEL;
    const modeledMass = 4 * m.motorEachKg + 4 * m.propEachKg +
      4 * m.armEachKg + 2 * m.batteryEachKg + m.centralKg;
    expect(modeledMass).toBeCloseTo(1.94, 8);
    expect(AER_DERIVED_INERTIA[0]).toBeCloseTo(0.0247, 3);
    expect(AER_DERIVED_INERTIA[1]).toBeCloseTo(0.0249, 3);
    expect(AER_DERIVED_INERTIA[2]).toBeCloseTo(0.0491, 3);
    expect(AIRCRAFT_PROFILES['aer-elite-11'].params.inertia).toEqual(AER_DERIVED_INERTIA);
  });

  it('runs every aircraft physics integration on every 8 kHz FC tick', () => {
    for (const profile of AIRCRAFT_PROFILE_LIST) {
      expect(profile.params.physicsRateHz).toBe(8000);
      expect(profile.params.physicsRateHz).toBe(profile.params.sitlRateHz);
    }
  });
});
