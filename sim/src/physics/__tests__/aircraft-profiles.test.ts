import { describe, expect, it } from 'vitest';
import {
  AIRCRAFT_PROFILE_LIST,
  AIRCRAFT_PROFILES,
  AER_DERIVED_INERTIA,
  AER_INERTIA_FEEL_SCALE,
  AER_MASS_MODEL,
  AER_OFFICIAL_FC_TUNE,
  AIRCRAFT_COMPONENTS,
  AIRCRAFT_LOADOUTS,
  FC_TUNE_SETTING_NAMES,
  aircraftFcConfigCommands,
  resolveAircraftParams,
} from '../aircraft';
import { QuadDynamics } from '../quad';

describe('aircraft profiles', () => {
  it('defines four complete independent parameter sets', () => {
    expect(AIRCRAFT_PROFILE_LIST.map((p) => p.id)).toEqual([
      'justin-5',
      'multigp-pro-7',
      'aer-elite-11',
      'ozr-5x',
    ]);
    const keys = Object.keys(AIRCRAFT_PROFILES['justin-5'].params).sort();
    for (const p of AIRCRAFT_PROFILE_LIST) {
      expect(Object.keys(p.params).sort()).toEqual(keys);
      expect(p.params.mass).toBeGreaterThan(0);
      expect(p.params.cT).toBeGreaterThan(0);
      expect(p.params.inertia.every((v) => v > 0)).toBe(true);
    }
  });

  it('fingerprints every proven runtime baseline exactly', () => {
    const hash = (value: string): string => {
      let result = 0xcbf29ce484222325n;
      for (let i = 0; i < value.length; i++) {
        result ^= BigInt(value.charCodeAt(i));
        result = BigInt.asUintN(64, result * 0x100000001b3n);
      }
      return result.toString(16).padStart(16, '0');
    };
    expect(hash(JSON.stringify(AIRCRAFT_PROFILES['justin-5'].params))).toBe('c1ad86eda2a9ec2d');
    expect(hash(JSON.stringify(AIRCRAFT_PROFILES['multigp-pro-7'].params))).toBe('092afcda5ecc5276');
    expect(hash(JSON.stringify(AIRCRAFT_PROFILES['aer-elite-11'].params))).toBe('abe47d8a9c358e4f');
  });

  it('resolves each model from reusable component references with provenance', () => {
    for (const profile of AIRCRAFT_PROFILE_LIST) {
      const loadout = AIRCRAFT_LOADOUTS[profile.id];
      expect(AIRCRAFT_COMPONENTS.worlds[loadout.components.world].evidence.reference).toBeTruthy();
      expect(AIRCRAFT_COMPONENTS.frames[loadout.components.frame].evidence.reference).toBeTruthy();
      expect(AIRCRAFT_COMPONENTS.motors[loadout.components.motor].evidence.reference).toBeTruthy();
      expect(AIRCRAFT_COMPONENTS.props[loadout.components.prop].evidence.reference).toBeTruthy();
      expect(AIRCRAFT_COMPONENTS.escs[loadout.components.esc].evidence.reference).toBeTruthy();
      expect(AIRCRAFT_COMPONENTS.batteries[loadout.components.battery].evidence.reference).toBeTruthy();
      expect(profile.fingerprint).toMatch(/^loadout-v1-[0-9a-f]{16}$/);
    }
  });

  it('keeps extracted OZR contradictions explicit and uses duplicated numeric values', () => {
    const ozr = AIRCRAFT_PROFILES['ozr-5x'];
    expect(ozr.components).toEqual({
      world: 'earth-standard', frame: 'velocidrone-frame-501', motor: 'vd-emax-mt2204', prop: 'vd-gemfan-5045',
      esc: 'vd-simonk-12a', battery: 'vd-cnhl-4s-1300',
    });
    expect(ozr.params.batteryCells).toBe(4);
    expect(ozr.params.batteryCapacityAh).toBe(1.3);
    expect(ozr.params.motorKvRpmPerVolt).toBe(2500);
    expect(ozr.params.propRadius).toBeCloseTo(0.0635);
    expect(ozr.fc.batteryCells).toBe(4);
    expect(aircraftFcConfigCommands('ozr-5x')).toContain('set force_battery_cell_count = 4');
    expect(aircraftFcConfigCommands('justin-5')).toContain('set force_battery_cell_count = 6');
    expect(ozr.description).toContain('provisional');
  });

  it('keeps profile arrays isolated and applies tuning overrides last', () => {
    const resolved = resolveAircraftParams('multigp-pro-7', { mass: 1.1 });
    expect(resolved.mass).toBe(1.1);
    expect(resolved.propRadius).toBeCloseTo(0.0889);
    resolved.inertia[0] = 99;
    expect(AIRCRAFT_PROFILES['multigp-pro-7'].params.inertia[0]).toBe(0.0095);
    expect(AIRCRAFT_PROFILES['justin-5'].params.inertia[0]).toBe(0.001104);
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

  it('models AER tube arms and brittle carbon-filled props distinctly', () => {
    const aer = AIRCRAFT_PROFILES['aer-elite-11'].params;
    const five = AIRCRAFT_PROFILES['justin-5'].params;
    expect(aer.armDelaminationThreshold).toBeGreaterThan(five.armDelaminationThreshold * 2);
    expect(aer.armDelaminationGain).toBeLessThan(five.armDelaminationGain * 0.2);
    expect(aer.propBrittleness).toBe(1);
    expect(aer.propBendGain).toBeLessThan(five.propBendGain * 0.1);
    expect(aer.propBladeBreakThreshold).toBeLessThan(five.propBladeBreakThreshold);
    expect(aer.propCrumpleThreshold).toBeGreaterThan(five.propCrumpleThreshold * 4);
  });

  it('models tri-blade racers as laterally grippier than the AER bi-blade', () => {
    const aerGrip = AIRCRAFT_PROFILES['aer-elite-11'].params.rotorDragCoeff[0];
    expect(AIRCRAFT_PROFILES['justin-5'].params.rotorDragCoeff[0]).toBeGreaterThan(aerGrip * 2);
    expect(AIRCRAFT_PROFILES['multigp-pro-7'].params.rotorDragCoeff[0]).toBeGreaterThan(aerGrip * 1.5);
  });

  it('uses prop unloading rather than powered axial braking for every aircraft', () => {
    for (const profile of AIRCRAFT_PROFILE_LIST) {
      expect(profile.params.poweredDiskDragCdA).toBe(0);
      expect(profile.params.cV).toBeGreaterThan(0);
    }
  });

  it('derives AER inertia from a component model totaling the measured AUW', () => {
    const m = AER_MASS_MODEL;
    const modeledMass = 4 * m.motorEachKg + 4 * m.propEachKg +
      4 * m.armEachKg + 2 * m.batteryEachKg + m.centralKg;
    expect(modeledMass).toBeCloseTo(1.94, 8);
    expect(AER_DERIVED_INERTIA[0]).toBeCloseTo(0.0247, 3);
    expect(AER_DERIVED_INERTIA[1]).toBeCloseTo(0.0249, 3);
    expect(AER_DERIVED_INERTIA[2]).toBeCloseTo(0.0491, 3);
    expect(AIRCRAFT_PROFILES['aer-elite-11'].params.inertia).toEqual(
      AER_DERIVED_INERTIA.map((value) => value * AER_INERTIA_FEEL_SCALE),
    );
  });

  it('runs every aircraft physics integration on every 8 kHz FC tick', () => {
    for (const profile of AIRCRAFT_PROFILE_LIST) {
      expect(profile.params.physicsRateHz).toBe(8000);
      expect(profile.params.physicsRateHz).toBe(profile.params.sitlRateHz);
    }
  });

  it('does not let powered-disk drag erase an AER descent while still pitched forward', () => {
    const p = AIRCRAFT_PROFILES['aer-elite-11'].params;
    const quad = new QuadDynamics(p);
    quad.reset(200);
    const dt = 1 / p.physicsRateHz;
    for (let i = 0; i < p.physicsRateHz * 0.5; i++) {
      quad.step([1, 1, 1, 1], dt);
      quad.s.position[2] = -200;
      quad.s.velocity.fill(0);
    }
    const pitch = 80 * Math.PI / 180;
    const heldPitch: [number, number, number, number] = [Math.cos(pitch / 2), 0, -Math.sin(pitch / 2), 0];
    quad.s.quat = [...heldPitch];
    quad.s.velocity = [25, 0, 15]; // fast forward line with 15 m/s downward momentum
    const limitedOmega = p.motorRpmLimit * 2 * Math.PI / 60;
    for (let i = 0; i < p.physicsRateHz * 0.4; i++) {
      quad.s.quat = [...heldPitch];
      quad.s.omega.fill(0);
      quad.s.motorOmega.fill(limitedOmega);
      quad.step([0, 0, 0, 0], dt);
    }
    // At 80° pitch the thrust vector may slow the descent, but must not erase
    // it in 0.4 s. Retain at least half the initial downward vector.
    expect(quad.s.velocity[2]).toBeGreaterThan(7.5);
  });

  it('models AER resting CG/camera height and arm-first ground support', () => {
    const p = AIRCRAFT_PROFILES['aer-elite-11'].params;
    const quad = new QuadDynamics(p);
    quad.reset(0);
    expect(-quad.s.position[2]).toBeCloseTo(0.065);
    expect(-quad.s.position[2] - p.cameraOffsetBody[2]).toBeCloseTo(0.12);
    const a = Math.PI / 8;
    quad.s.quat = [Math.cos(a), Math.sin(a), 0, 0]; // 45° roll
    quad.s.position[2] = 0;
    quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
    expect(-quad.s.position[2]).toBeGreaterThan(0.16);
  });

  it('turns a fast shallow front-arm ground catch into a recoverable tumble', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(0);
    quad.s.motorOmega.fill(1000);
    quad.s.position[2] = 0; // force contact on this step
    quad.s.velocity = [12, 0, 0.3];
    quad.step([0.4, 0.4, 0.4, 0.4], 1 / p.physicsRateHz);
    expect(quad.out.contact).toBe(true);
    expect(quad.s.crashed).toBe(false);
    expect(quad.s.motorAlive).toEqual([true, true, true, true]);
    expect(Math.min(...quad.s.motorOmega)).toBeLessThan(Math.max(...quad.s.motorOmega) * 0.8);
    expect(Math.abs(quad.s.omega[1])).toBeGreaterThan(10);
    expect(quad.s.velocity[0]).toBeGreaterThan(4);
  });

  it('slows a grounded skate without forcing the low-CG racer to flip', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(0);
    quad.s.velocity = [10, 0, 0.1];
    quad.s.position[2] = 0;
    quad.step([0, 0, 0, 0], 1 / p.physicsRateHz); // initial impact episode
    let maxRoughnessTumble = 0;
    for (let i = 0; i < p.physicsRateHz * 0.15; i++) {
      quad.s.position[2] = 0;
      quad.s.velocity[2] = 0.01;
      quad.s.omega.fill(0);
      quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
      maxRoughnessTumble = Math.max(maxRoughnessTumble, Math.abs(quad.s.omega[1]));
    }
    expect(quad.s.velocity[0]).toBeGreaterThan(0);
    expect(quad.s.velocity[0]).toBeLessThan(1);
    expect(maxRoughnessTumble).toBeGreaterThan(0.05);
    expect(maxRoughnessTumble).toBeLessThan(2);
  });

  it('derives end-over-end, cartwheel, and diagonal tumble axes from impact direction', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const strike = (vx: number, vy: number): { omega: number[]; energyRatio: number } => {
      const quad = new QuadDynamics(p);
      quad.crashEnabled = false;
      quad.reset(0);
      quad.s.position[2] = 0;
      quad.s.velocity = [vx, vy, 0.3];
      const beforeEnergy = 0.5 * p.mass * (vx * vx + vy * vy + 0.3 ** 2);
      quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
      const v = quad.s.velocity;
      const w = quad.s.omega;
      const afterEnergy = 0.5 * p.mass * (v[0] ** 2 + v[1] ** 2 + v[2] ** 2)
        + 0.5 * (p.inertia[0] * w[0] ** 2 + p.inertia[1] * w[1] ** 2 + p.inertia[2] * w[2] ** 2);
      return { omega: [...w], energyRatio: afterEnergy / beforeEnergy };
    };
    const forward = strike(12, 0);
    const lateral = strike(0, 12);
    const diagonal = strike(8.5, 8.5);
    expect(Math.abs(forward.omega[1])).toBeGreaterThan(Math.abs(forward.omega[0]) * 3);
    expect(Math.abs(lateral.omega[0])).toBeGreaterThan(Math.abs(lateral.omega[1]) * 3);
    expect(Math.abs(diagonal.omega[0])).toBeGreaterThan(5);
    expect(Math.abs(diagonal.omega[1])).toBeGreaterThan(5);
    expect(forward.energyRatio).toBeLessThan(1);
    expect(lateral.energyRatio).toBeLessThan(1);
    expect(diagonal.energyRatio).toBeLessThan(1);
  });

  it('settles a disarmed ground tumble instead of rolling forever', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.crashEnabled = false;
    quad.reset(0);
    quad.s.position[2] = 0;
    quad.s.velocity = [2, 0, 0.2];
    quad.s.omega = [0, 12, 0];
    for (let i = 0; i < p.physicsRateHz * 2; i++) {
      quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
    }
    expect(Math.hypot(...quad.s.omega)).toBeLessThan(1);
  });

  it('makes underslung 5-inch packs physically favor upright resting attitudes', () => {
    const lowCg = AIRCRAFT_PROFILES['justin-5'].params;
    const ozr = AIRCRAFT_PROFILES['ozr-5x'].params;
    expect(lowCg.collisionCenterOffsetBody).toEqual([0, 0, -0.016]);
    expect(ozr.collisionCenterOffsetBody).toEqual([0, 0, -0.014]);
    expect(AIRCRAFT_PROFILES['multigp-pro-7'].params.collisionCenterOffsetBody).toEqual([0, 0, 0]);
    expect(AIRCRAFT_PROFILES['aer-elite-11'].params.collisionCenterOffsetBody).toEqual([0, 0, 0]);

    const uprightSupport = lowCg.groundHalfExtents[2] + lowCg.collisionCenterOffsetBody[2];
    const invertedSupport = lowCg.groundHalfExtents[2] - lowCg.collisionCenterOffsetBody[2];
    expect(uprightSupport).toBeLessThan(invertedSupport * 0.25);

    const settle = (rollDeg: number, offsetZ: number): number => {
      const quad = new QuadDynamics({
        ...lowCg,
        collisionCenterOffsetBody: [0, 0, offsetZ],
      });
      quad.crashEnabled = false;
      quad.reset(0);
      const roll = rollDeg * Math.PI / 180;
      quad.s.quat = [Math.cos(roll / 2), Math.sin(roll / 2), 0, 0];
      quad.s.position[2] = 0;
      quad.s.velocity = [0.7, 0.2, 0.3];
      quad.s.omega = [3, 1.5, 0.5];
      for (let i = 0; i < lowCg.physicsRateHz * 2; i++) {
        quad.step([0, 0, 0, 0], 1 / lowCg.physicsRateHz);
      }
      return 1 - 2 * (quad.s.quat[1] ** 2 + quad.s.quat[2] ** 2);
    };

    const starts = [110, 130, 150, 230, 250, 290];
    const centered = starts.map((roll) => settle(roll, 0));
    const underslung = starts.map((roll) => settle(roll, lowCg.collisionCenterOffsetBody[2]));
    expect(underslung.filter((alignment) => alignment > 0.3).length).toBeGreaterThanOrEqual(4);
    expect(underslung.reduce((sum, alignment) => sum + alignment, 0))
      .toBeGreaterThan(centered.reduce((sum, alignment) => sum + alignment, 0) + 2);
  });

  it('permanently bends only an exposed prop during a recoverable impact', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.crashEnabled = false;
    quad.reset(0);
    quad.s.position[2] = 0;
    quad.s.velocity = [20, 0, 0.5];
    quad.s.motorOmega.fill(1200);
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz);
    const damaged = Array.from(quad.s.propBend).filter((bend) => Math.abs(bend) > 0.01);
    expect(damaged).toHaveLength(1);
    expect(quad.s.motorAlive).toEqual([true, true, true, true]);
    const bendAfter = [...quad.s.propBend];
    for (let i = 0; i < 100; i++) quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
    expect([...quad.s.propBend]).toEqual(bendAfter);
  });

  it('shatters an exposed AER blade without flexible-prop or plate-arm damage', () => {
    const p = AIRCRAFT_PROFILES['aer-elite-11'].params;
    const quad = new QuadDynamics(p);
    quad.crashEnabled = false;
    quad.reset(0);
    quad.s.position[2] = 0;
    quad.s.velocity = [20, 0, 0.5];
    quad.s.motorOmega.fill(700);
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz);
    expect(Math.max(...quad.s.propChunkLoss)).toBeGreaterThan(0.2);
    expect(Math.max(...Array.from(quad.s.propBend, Math.abs))).toBeLessThan(0.02);
    expect(Math.max(...quad.s.propCrumple)).toBe(0);
    expect(Math.max(...quad.s.armDelamination)).toBe(0);
  });

  it('bent props lose local thrust and a severe downward bend binds', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(100);
    quad.s.motorOmega.fill(1500);
    quad.s.propBend[0] = 0.6;
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz);
    expect(quad.out.thrust[0]).toBeLessThan(quad.out.thrust[1] * 0.8);

    quad.s.propBend[0] = -1;
    quad.s.propBound[0] = true;
    quad.step([1, 1, 1, 1], 1 / p.physicsRateHz);
    expect(quad.s.motorOmega[0]).toBe(0);
    expect(quad.out.thrust[0]).toBe(0);
    expect(quad.s.motorAlive[0]).toBe(true);
    quad.reset(100);
    expect([...quad.s.propBend]).toEqual([0, 0, 0, 0]);
    expect(quad.s.propBound).toEqual([false, false, false, false]);
  });

  it('missing and crumpled blades produce distinct thrust loss and reset cleanly', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(100);
    quad.s.motorOmega.fill(1500);
    quad.s.propBladesMissing[0] = 1;
    quad.s.propCrumple[1] = 0.8;
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz);
    expect(quad.out.thrust[0]).toBeLessThan(quad.out.thrust[2] * 0.72);
    expect(quad.out.thrust[1]).toBeLessThan(quad.out.thrust[2] * 0.58);
    expect(quad.out.thrust[0]).toBeGreaterThan(0);
    expect(quad.out.thrust[1]).toBeGreaterThan(0);
    quad.s.propChunkLoss[2] = 0.7;
    quad.s.motorOmega.fill(1500);
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz);
    expect(quad.out.thrust[2]).toBeLessThan(quad.out.thrust[3]);
    quad.s.armDelamination[2] = 0.7;
    quad.s.lensCrackSeverity = 0.8;
    quad.s.cameraDefocus = 0.6;
    quad.reset(100);
    expect([...quad.s.propBladesMissing]).toEqual([0, 0, 0, 0]);
    expect([...quad.s.propChunkLoss]).toEqual([0, 0, 0, 0]);
    expect([...quad.s.propCrumple]).toEqual([0, 0, 0, 0]);
    expect([...quad.s.armDelamination]).toEqual([0, 0, 0, 0]);
    expect(quad.s.lensCrackSeverity).toBe(0);
    expect(quad.s.cameraDefocus).toBe(0);
  });

  it('severe prop damage physically shakes the rigid body after gyro filtering', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(100);
    quad.s.propBladesMissing[0] = 1;
    let peakRate = 0;
    let peakLateralSpeed = 0;
    for (let i = 0; i < p.physicsRateHz * 0.05; i++) {
      quad.s.motorOmega.fill(1800);
      quad.step([0, 0, 0, 0], 1 / p.physicsRateHz);
      peakRate = Math.max(peakRate, Math.hypot(...quad.s.omega));
      peakLateralSpeed = Math.max(peakLateralSpeed, Math.hypot(quad.s.velocity[0], quad.s.velocity[1]));
    }
    // This must be pilot-visible physical motion, not merely a non-zero
    // floating-point disturbance that Betaflight can erase completely.
    expect(peakRate).toBeGreaterThan(0.06);
    expect(peakLateralSpeed).toBeGreaterThan(0.008);
  });

  it('tall grass stalls props until real turtle-mode drive clears them', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.reset(0);
    // Center of shared three.js patch (12, -42) -> NED (42, 12).
    quad.s.position[0] = 42;
    quad.s.position[1] = 12;
    quad.s.motorOmega.fill(100);
    quad.step([0.5, 0.5, 0.5, 0.5], 1 / p.physicsRateHz, false);
    expect(quad.s.grassSnagged).toEqual([true, true, true, true]);
    for (let i = 0; i < p.physicsRateHz * 0.15; i++) {
      quad.step([1, 0, 0, 0], 1 / p.physicsRateHz, true);
    }
    expect(quad.s.grassSnagged[0]).toBe(false);
    expect(quad.s.grassSnagged.slice(1)).toEqual([true, true, true]);
    expect(quad.s.motorOmega[0]).toBeGreaterThan(0);
  });

  it('turtle mode gives bounded reverse authority without launching the quad', () => {
    const p = AIRCRAFT_PROFILES['justin-5'].params;
    const quad = new QuadDynamics(p);
    quad.crashEnabled = false;
    quad.reset(0);
    let peakRate = 0;
    for (let i = 0; i < p.physicsRateHz * 0.2; i++) {
      quad.step([1, 0, 0, 0], 1 / p.physicsRateHz, true);
      peakRate = Math.max(peakRate, Math.hypot(...quad.s.omega));
    }
    // It must create enough off-axis torque to roll the frame, but turtle
    // thrust points into the ground and must never behave like flight thrust.
    expect(peakRate).toBeGreaterThan(1);
    expect(peakRate).toBeLessThan(20);
    expect(-quad.s.position[2]).toBeLessThan(0.3);
  });
});
