import { describe, expect, it } from 'vitest';
import { Betaflight, StateIndex } from '../../fc/betaflight';
import { AIRCRAFT_PROFILES, AER_OFFICIAL_FC_TUNE } from '../../physics/aircraft';
import { mergeParams } from '../../physics/params';
import { SimLoop } from '../loop';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore Emscripten module has no declaration file
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

interface SnapMetric { rotorInertia: number; peakAfter: number; lateRms: number; zeroCrossings: number }

async function runSnap(rotorInertia: number, stickDeflection = 500): Promise<SnapMetric> {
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
  bf.cliCommand('set motor_kv = 700');
  bf.cliCommand('set rpm_limit = ON');
  bf.cliCommand('set rpm_limit_value = 10400');
  for (const [name, value] of Object.entries(AER_OFFICIAL_FC_TUNE)) bf.cliCommand(`set ${name} = ${value}`);
  bf.cliCommand('save', 500);

  const params = mergeParams(AIRCRAFT_PROFILES['aer-elite-11'].params, { rotorInertia });
  const loop = new SimLoop(bf, params);
  loop.setRC(1500, 1500, 1000, 1500, 1000);
  loop.run(6500);
  loop.setRC(1500, 1500, 1000, 1500, 1800);
  loop.run(300);
  expect(loop.bf.armed).toBe(true);
  loop.quad.s.position[2] = -200;
  loop.setRC(1500, 1500, 2000, 1500, 1800);
  loop.run(800); // settle at the FC's RPM-limited full throttle

  for (let snap = 0; snap < 8; snap++) {
    loop.setRC(1500 + (snap % 2 === 0 ? stickDeflection : -stickDeflection), 1500, 2000, 1500, 1800);
    loop.run(70);
  }
  loop.setRC(1500, 1500, 2000, 1500, 1800);
  const samples: number[] = [];
  for (let i = 0; i < params.physicsRateHz * 0.6; i++) {
    loop.stepPhysics();
    samples.push(loop.quad.s.omega[0]);
  }
  const peakAfter = Math.max(...samples.map(Math.abs));
  const late = samples.slice(params.physicsRateHz * 0.3);
  const lateRms = Math.sqrt(late.reduce((sum, v) => sum + v * v, 0) / late.length);
  let zeroCrossings = 0;
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] * samples[i] < 0) zeroCrossings++;
  return { rotorInertia, peakAfter, lateRms, zeroCrossings };
}

describe('AER full-throttle snap transient', () => {
  it('official tune settles cleanly after rapid alternating roll snaps', async () => {
    const result = await runSnap(AIRCRAFT_PROFILES['aer-elite-11'].params.rotorInertia);
    // eslint-disable-next-line no-console
    console.log('AER snap metric', result);
    // Powered-disk drag adds a small, non-oscillatory release transient while
    // the strict late-RMS gate below continues to catch the original fault.
    expect(result.peakAfter).toBeLessThan(4.1);
    expect(result.lateRms).toBeLessThan(0.02);
  }, 120_000);

  it('characterizes quarter-stick roll reversals at full throttle', async () => {
    const result = await runSnap(AIRCRAFT_PROFILES['aer-elite-11'].params.rotorInertia, 125);
    // eslint-disable-next-line no-console
    console.log('AER quarter-stick snap metric', result);
    expect(result.peakAfter).toBeGreaterThan(0.05);
    expect(result.peakAfter).toBeLessThan(2.0);
    expect(result.lateRms).toBeLessThan(0.02);
  }, 120_000);
});
