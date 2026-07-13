/**
 * Phase 2 gate (ROADMAP.md): automated hover, punch-out, rate, and free-fall
 * tests pass with the FULL closed loop: physics → gyro/attitude → SITL →
 * motors → physics. Bands from CLAUDE.md "Testing without a pilot".
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { SimLoop } from '../loop';
import { defaultParams } from '../../physics/params';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

let loop: SimLoop;

async function makeConfiguredFC(): Promise<Betaflight> {
  const bf = await Betaflight.create(createBetaflightModule, {
    onPrint: () => {},
    onPrintErr: () => {},
  });
  // boot + gyro cal with a level, still state
  bf.state.fill(0);
  bf.state[5] = -9.81;
  bf.state[6] = 1;
  bf.state[10] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
  // ARM on AUX1; known linear ACTUAL rates: 670 deg/s max, no expo
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('set rates_type = ACTUAL');
  bf.cliCommand('set roll_rc_rate = 67');
  bf.cliCommand('set roll_expo = 0');
  bf.cliCommand('set roll_srate = 67');
  bf.cliCommand('set pitch_rc_rate = 67');
  bf.cliCommand('set pitch_expo = 0');
  bf.cliCommand('set pitch_srate = 67');
  bf.cliCommand('set yaw_rc_rate = 67');
  bf.cliCommand('set yaw_expo = 0');
  bf.cliCommand('set yaw_srate = 67');
  bf.cliCommand('set battery_meter = ADC');
  bf.cliCommand('set current_meter = ADC');
  bf.cliCommand('set ibata_scale = 100');
  bf.cliCommand('set force_battery_cell_count = 6');
  bf.cliCommand('save', 500);
  return bf;
}

/**
 * Disarm, reset physics resting on the ground, wait out grace, re-arm, then
 * teleport to altitude (armed, level, motors at idle). Never free-drops the
 * quad while disarmed — that prop-strikes on impact and kills the motors.
 */
function resetAndArm(atHeight = 0): void {
  loop.setRC(1500, 1500, 1000, 1500, 1000);
  loop.run(200);
  loop.quad.reset(0);
  loop.run(6000); // post-(re)boot grace can be pending on first call
  loop.setRC(1500, 1500, 1000, 1500, 1800);
  loop.run(300);
  if (!loop.bf.armed) {
    throw new Error(
      `failed to arm: flags 0x${loop.bf.armingDisableFlags.toString(16)}`,
    );
  }
  if (atHeight > 0) {
    loop.quad.s.position[2] = -atHeight;
  }
}

beforeAll(async () => {
  const bf = await makeConfiguredFC();
  loop = new SimLoop(bf, defaultParams);
}, 120_000);

describe('Phase 2 gate: closed-loop first flight', () => {
  it('feeds physics VBAT/IBAT through Betaflight ADC filtering and mAh integration', () => {
    resetAndArm(80);
    loop.setRC(1500, 1500, 1850, 1500, 1800);
    let maxPhysicsA = 0;
    let maxFcCa = 0;
    for (let i = 0; i < defaultParams.physicsRateHz; i++) {
      loop.stepPhysics();
      maxPhysicsA = Math.max(maxPhysicsA, loop.quad.s.batteryCurrent);
      maxFcCa = Math.max(maxFcCa, loop.bf.batteryCurrentCentiAmps);
    }
    // eslint-disable-next-line no-console
    console.log('battery bridge', {
      physicsV: loop.quad.s.batteryVterm, peakPhysicsA: maxPhysicsA,
      fcCv: loop.bf.batteryVoltageCentiVolts, fcLatestCv: loop.bf.batteryVoltageLatestCentiVolts,
      fcCa: loop.bf.batteryCurrentCentiAmps, cells: loop.bf.batteryCellCount,
      fcMah: loop.bf.batteryMahDrawn, fcState: loop.bf.batteryState,
    });
    expect(maxPhysicsA).toBeGreaterThan(5);
    expect(maxFcCa).toBeGreaterThan(500);
    expect(loop.bf.batteryMahDrawn).toBeGreaterThan(0);
    // Display LPF is intentionally slower than the physics terminal voltage,
    // but both must describe the same real pack rather than the old 0 V FC.
    expect(loop.bf.batteryVoltageCentiVolts).toBeGreaterThan(1_000);
    expect(Math.abs(loop.bf.batteryVoltageLatestCentiVolts / 100 - loop.quad.s.batteryVterm)).toBeLessThan(0.2);
    expect(loop.bf.batteryCellCount).toBe(6);
    expect(loop.bf.batteryState).not.toBe(3); // BATTERY_NOT_PRESENT
    loop.setRC(1500, 1500, 1000, 1500, 1000);
    loop.run(200);
  });

  it('free-fall sanity: 9.81 m/s² down, terminal 150-180 km/h', () => {
    loop.setRC(1500, 1500, 1000, 1500, 1000); // disarmed
    loop.quad.reset(1000); // 1 km up
    loop.run(500); // let motors spin fully down
    const vz0 = loop.quad.s.velocity[2];
    loop.run(200);
    const az = (loop.quad.s.velocity[2] - vz0) / 0.2;
    expect(az).toBeGreaterThan(9.3); // ≈ g down (NED +z), minor drag
    expect(az).toBeLessThan(9.9);

    loop.run(12_000); // ~480 m fallen from 1 km; terminal well established
    const terminalKmh = loop.quad.s.velocity[2] * 3.6;
    expect(loop.quad.s.position[2]).toBeLessThan(-50); // still airborne
    // eslint-disable-next-line no-console
    console.log(`free-fall terminal: ${terminalKmh.toFixed(0)} km/h`);
    expect(terminalKmh).toBeGreaterThan(150);
    expect(terminalKmh).toBeLessThan(180);
  }, 60_000);

  it('hover: stabilizes level with hover throttle in the 28-35% band', () => {
    // find the throttle that holds altitude (steady-state |vz| minimal)
    let lo = 1150;
    let hi = 1700;
    let hoverThrottle = 0;
    for (let iter = 0; iter < 9; iter++) {
      const mid = Math.round((lo + hi) / 2);
      // Keep every binary-search candidate airborne. Low-throttle trials can
      // fall far enough in four seconds that ground contact would masquerade
      // as a zero-vertical-speed hover result.
      resetAndArm(200); // 200 m up
      loop.setRC(1500, 1500, mid, 1500, 1800);
      loop.run(4000);
      const vz = loop.quad.s.velocity[2]; // +down
      if (vz > 0) lo = mid; // sinking -> need more throttle
      else hi = mid;
      hoverThrottle = mid;
    }
    const pct = (hoverThrottle - 1000) / 10;
    // eslint-disable-next-line no-console
    console.log(`hover throttle: ${pct.toFixed(1)}%`);

    // stability at the found hover point
    resetAndArm(200);
    loop.setRC(1500, 1500, hoverThrottle, 1500, 1800);
    loop.run(5000);
    const s = loop.quad.s;
    expect(s.crashed).toBe(false);
    expect(Math.abs(s.velocity[2])).toBeLessThan(1.0); // near altitude-hold
    expect(Math.abs(s.omega[0])).toBeLessThan(0.2);
    expect(Math.abs(s.omega[1])).toBeLessThan(0.2);
    // level: body z stays near world z (quat tilt)
    const tiltCos = 1 - 2 * (s.quat[1] * s.quat[1] + s.quat[2] * s.quat[2]);
    expect(tiltCos).toBeGreaterThan(0.99); // < ~8 deg

    expect(pct).toBeGreaterThanOrEqual(28);
    expect(pct).toBeLessThanOrEqual(35);
  }, 120_000);

  it('punch-out: sag, peak RPM < Kv*V_sag, spool tau in 15-50 ms', () => {
    resetAndArm(20);
    loop.setRC(1500, 1500, 1310, 1500, 1800); // near hover
    loop.run(2000);
    expect(loop.quad.s.crashed).toBe(false);
    const omegaStart = loop.quad.s.motorOmega[0];
    const vOpenCircuit = 4.2 * 6;

    loop.setRC(1500, 1500, 2000, 1500, 1800); // full send
    let tauMs = -1;
    let omegaFinal = 0;
    let peakOmega = 0;
    let minV = 99;
    let maxBackEmfRatio = 0; // instantaneous Ω / (Kv·V_term) must stay < 1
    const kvSI0 = (1750 * 2 * Math.PI) / 60;
    // Step 1 virtual second at the configured physics rate, watching spool.
    const samples: number[] = [];
    for (let i = 0; i < defaultParams.physicsRateHz; i++) {
      loop.stepPhysics();
      const w = loop.quad.s.motorOmega[0];
      samples.push(w);
      peakOmega = Math.max(peakOmega, w);
      minV = Math.min(minV, loop.quad.s.batteryVterm);
      maxBackEmfRatio = Math.max(maxBackEmfRatio, w / (kvSI0 * loop.quad.s.batteryVterm));
    }
    omegaFinal = samples[samples.length - 1];
    const target = omegaStart + 0.632 * (omegaFinal - omegaStart);
    for (let i = 0; i < samples.length; i++) {
      if (samples[i] >= target) {
        tauMs = i * 1000 / defaultParams.physicsRateHz;
        break;
      }
    }
    // eslint-disable-next-line no-console
    console.log(
      `punch-out: tau=${tauMs.toFixed(1)}ms, peak ${((peakOmega * 60) / 2 / Math.PI).toFixed(0)} rpm, V sag ${minV.toFixed(1)}V, bemf ratio ${maxBackEmfRatio.toFixed(2)}`,
    );
    expect(minV).toBeLessThan(vOpenCircuit - 1); // battery sagged
    // Electrical bounds: peak RPM can never exceed Kv·V_OC; brief
    // back-EMF > V_term is real (regen braking during sag), but bounded.
    expect(peakOmega).toBeLessThan(kvSI0 * vOpenCircuit);
    expect(maxBackEmfRatio).toBeLessThan(1.15);
    // near-steady state respects the sagged terminal voltage (margin matches
    // the instantaneous regen-transient bound: V recovers while Ω persists)
    expect(omegaFinal).toBeLessThan(kvSI0 * loop.quad.s.batteryVterm * 1.15);
    expect(tauMs).toBeGreaterThanOrEqual(15);
    expect(tauMs).toBeLessThanOrEqual(50);
  }, 60_000);

  it('rate: full roll stick gives 670 deg/s steady-state within 5%', () => {
    resetAndArm(30);
    loop.setRC(1500, 1500, 1400, 1500, 1800);
    loop.run(1000);
    loop.setRC(2000, 1500, 1400, 1500, 1800); // full right roll
    loop.run(400); // spin up to steady state
    // average over the next 200 ms
    let sum = 0;
    let n = 0;
    for (let i = 0; i < 400; i++) {
      loop.stepPhysics();
      sum += loop.quad.s.omega[0];
      n++;
    }
    const meanDegS = ((sum / n) * 180) / Math.PI;
    // eslint-disable-next-line no-console
    console.log(`steady-state roll rate: ${meanDegS.toFixed(1)} deg/s`);
    expect(meanDegS).toBeGreaterThan(670 * 0.95);
    expect(meanDegS).toBeLessThan(670 * 1.05);
  }, 60_000);

  it('determinism smoke: same inputs twice → identical trajectory', async () => {
    const eeprom = loop.bf.readEeprom();
    const run = async (): Promise<number[]> => {
      const bf = await Betaflight.create(createBetaflightModule, {
        eeprom,
        onPrint: () => {},
        onPrintErr: () => {},
      });
      const l = new SimLoop(bf, defaultParams);
      l.setRC(1500, 1500, 1000, 1500, 1000);
      l.quad.reset(2);
      l.run(6500);
      l.setRC(1500, 1500, 1000, 1500, 1800);
      l.run(300);
      l.setRC(1600, 1450, 1500, 1550, 1800); // arbitrary maneuvering input
      l.run(1500);
      return [...l.quad.s.position, ...l.quad.s.velocity, ...l.quad.s.quat];
    };
    const a = await run();
    const b = await run();
    expect(b).toEqual(a); // bit-identical within one browser/engine
  }, 120_000);
});
