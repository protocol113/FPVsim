import { describe, expect, it } from 'vitest';
import { Betaflight, StateIndex } from '../../fc/betaflight';
import {
  AER_OFFICIAL_FC_TUNE,
  AIRCRAFT_PROFILE_LIST,
  AircraftProfile,
} from '../../physics/aircraft';
import { SimLoop } from '../loop';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore Emscripten module has no declaration file
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

interface SpeedResult {
  id: string;
  maxKmh: number;
  finalKmh: number;
  finalAccelMs2: number;
  maxRpm: number;
  minVbat: number;
  pitchDeg: number;
}

const VELOCIDRONE_REFERENCE_KMH: Readonly<Partial<Record<AircraftProfile['id'], number>>> = {
  'justin-5': 87 * 1.609344,
  'multigp-pro-7': 71 * 1.609344,
  'aer-elite-11': 76 * 1.609344,
};

async function configure(profile: AircraftProfile): Promise<SimLoop> {
  const bf = await Betaflight.create(createBetaflightModule, { onPrint: () => {}, onPrintErr: () => {} });
  bf.state.fill(0);
  bf.state[StateIndex.ACC_Z] = -9.81;
  bf.state[StateIndex.QUAT_W] = 1;
  bf.state[StateIndex.BARO_PA] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('set motor_poles = 14');
  bf.cliCommand('set dshot_bidir = ON');
  bf.cliCommand(`set motor_kv = ${profile.fc.motorKv}`);
  bf.cliCommand(`set rpm_limit = ${profile.fc.rpmLimit > 0 ? 'ON' : 'OFF'}`);
  if (profile.fc.rpmLimit > 0) bf.cliCommand(`set rpm_limit_value = ${profile.fc.rpmLimit}`);
  if (profile.id === 'aer-elite-11') {
    for (const [name, value] of Object.entries(AER_OFFICIAL_FC_TUNE)) bf.cliCommand(`set ${name} = ${value}`);
  }
  bf.cliCommand('save', 500);
  const loop = new SimLoop(bf, profile.params);
  loop.setRC(1500, 1500, 1000, 1500, 1000);
  loop.run(6500);
  loop.setRC(1500, 1500, 1000, 1500, 1800);
  loop.run(300);
  expect(loop.bf.armed).toBe(true);
  return loop;
}

async function runLevelStraight(profile: AircraftProfile): Promise<SpeedResult> {
  const loop = await configure(profile);
  const p = profile.params;
  const q = loop.quad.s;
  q.position[2] = -200;
  q.velocity.fill(0);
  loop.setRC(1500, 1500, 2000, 1500, 1800);

  // Spool against an ideal stationary test stand before releasing into the
  // level lane. This removes launch/drop energy from the speed measurement.
  for (let i = 0; i < p.physicsRateHz * 0.6; i++) {
    loop.stepPhysics();
    q.position[2] = -200;
    q.velocity.fill(0);
    q.omega.fill(0);
    q.quat = [1, 0, 0, 0];
  }

  let maxSpeed = 0;
  let maxRpm = 0;
  let minVbat = Infinity;
  let pitch = 0;
  let speedOneSecondAgo = 0;
  const durationS = 10;
  for (let i = 0; i < p.physicsRateHz * durationS; i++) {
    const thrust = Math.max(loop.quad.out.thrust.reduce((sum, v) => sum + v, 0), p.mass * p.gravity);
    pitch = Math.acos(Math.min(Math.max((p.mass * p.gravity) / thrust, 0.04), 1));
    // Nose down into +N; the test's ideal pilot trims pitch only to balance
    // weight. Roll/yaw rates and all motor control remain real Betaflight.
    q.quat = [Math.cos(pitch / 2), 0, -Math.sin(pitch / 2), 0];
    q.omega.fill(0);
    loop.stepPhysics();
    // Level test lane: remove numerical/one-tick vertical trim residual only.
    q.position[2] = -200;
    q.velocity[2] = 0;
    q.velocity[1] = 0;
    const speed = Math.abs(q.velocity[0]);
    maxSpeed = Math.max(maxSpeed, speed);
    minVbat = Math.min(minVbat, q.batteryVterm);
    for (const omega of q.motorOmega) maxRpm = Math.max(maxRpm, omega * 60 / (2 * Math.PI));
    if (i === p.physicsRateHz * (durationS - 1)) speedOneSecondAgo = speed;
  }
  const finalSpeed = Math.abs(q.velocity[0]);
  return {
    id: profile.id,
    maxKmh: maxSpeed * 3.6,
    finalKmh: finalSpeed * 3.6,
    finalAccelMs2: (finalSpeed - speedOneSecondAgo),
    maxRpm,
    minVbat,
    pitchDeg: pitch * 180 / Math.PI,
  };
}

describe('full-throttle level straight-line speed characterization', () => {
  it('measures every aircraft without dive-speed contamination', async () => {
    const results: SpeedResult[] = [];
    for (const profile of AIRCRAFT_PROFILE_LIST) results.push(await runLevelStraight(profile));
    // eslint-disable-next-line no-console
    console.table(results);
    for (const result of results) {
      const reference = VELOCIDRONE_REFERENCE_KMH[result.id as AircraftProfile['id']];
      if (reference !== undefined) {
        expect(result.maxKmh).toBeGreaterThan(reference * 0.95);
        expect(result.maxKmh).toBeLessThan(reference * 1.05);
      }
      expect(result.finalKmh).toBeGreaterThan(20);
      expect(Number.isFinite(result.finalAccelMs2)).toBe(true);
    }
  }, 120_000);
});
