/**
 * Phase 5 gate: feel layer.
 *  - drop test (CLAUDE.md): propwash disturbance appears in the gyro trace
 *    only when V_d/v_h > 0.7
 *  - CLI diff paste applies: a rates change measurably alters flight
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { SimLoop } from '../loop';
import { defaultParams } from '../../physics/params';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

let loop: SimLoop;

async function makeLoop(): Promise<SimLoop> {
  const bf = await Betaflight.create(createBetaflightModule, {
    onPrint: () => {},
    onPrintErr: () => {},
  });
  bf.state.fill(0);
  bf.state[5] = -9.81;
  bf.state[6] = 1;
  bf.state[10] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('set motor_poles = 14');
  bf.cliCommand('set dshot_bidir = ON');
  bf.cliCommand('set rates_type = ACTUAL');
  bf.cliCommand('set roll_rc_rate = 67');
  bf.cliCommand('set roll_expo = 0');
  bf.cliCommand('set roll_srate = 67');
  bf.cliCommand('save', 500);
  return new SimLoop(bf, defaultParams);
}

function armAt(l: SimLoop, height: number): void {
  l.setRC(1500, 1500, 1000, 1500, 1000);
  l.quad.reset(0);
  l.run(6000);
  l.setRC(1500, 1500, 1000, 1500, 1800);
  l.run(300);
  if (!l.bf.armed) throw new Error(`arm failed 0x${l.bf.armingDisableFlags.toString(16)}`);
  l.quad.s.position[2] = -height;
}

/** RMS of roll-gyro deviation over `ms`, plus mean propwash descent ratio. */
function gyroRms(l: SimLoop, ms: number): { rms: number; maxLevel: number } {
  const steps = Math.round((ms / 1000) * 2000);
  let sum = 0;
  let maxLevel = 0;
  for (let i = 0; i < steps; i++) {
    l.stepPhysics();
    sum += l.quad.s.omega[0] * l.quad.s.omega[0];
    maxLevel = Math.max(maxLevel, l.quad.propwashLevel);
  }
  return { rms: Math.sqrt(sum / steps), maxLevel };
}

beforeAll(async () => {
  loop = await makeLoop();
}, 120_000);

describe('Phase 5 gate: feel layer', () => {
  it('drop test: propwash disturbs the gyro only in fast descent (V_d/v_h > 0.7)', () => {
    // stable hover: no propwash
    armAt(loop, 120);
    loop.setRC(1500, 1500, 1314, 1500, 1800);
    loop.run(2500);
    const hover = gyroRms(loop, 800);
    // eslint-disable-next-line no-console
    console.log(`hover: gyro RMS ${((hover.rms * 180) / Math.PI).toFixed(2)} deg/s, propwash ${hover.maxLevel.toFixed(2)}`);
    expect(hover.maxLevel).toBe(0);

    // fast descent at low throttle: V_d/v_h must exceed 0.7 and shake the quad
    loop.setRC(1500, 1500, 1120, 1500, 1800);
    loop.run(2500); // build descent rate
    const drop = gyroRms(loop, 800);
    // eslint-disable-next-line no-console
    console.log(`drop: gyro RMS ${((drop.rms * 180) / Math.PI).toFixed(2)} deg/s, propwash ${drop.maxLevel.toFixed(2)}, vz ${loop.quad.s.velocity[2].toFixed(1)} m/s`);
    expect(drop.maxLevel).toBeGreaterThan(0.05);
    expect(drop.rms).toBeGreaterThan(hover.rms * 3); // clearly visible in gyro trace

    // recover
    loop.setRC(1500, 1500, 1000, 1500, 1000);
    loop.run(400);
  }, 120_000);

  it('CLI diff paste changes flight behavior (rates cut in half → rate halves)', async () => {
    // measure full-stick roll rate at configured 670 deg/s
    armAt(loop, 60);
    loop.setRC(1500, 1500, 1350, 1500, 1800);
    loop.run(800);
    loop.setRC(2000, 1500, 1350, 1500, 1800);
    loop.run(500);
    let sum = 0;
    for (let i = 0; i < 300; i++) {
      loop.stepPhysics();
      sum += loop.quad.s.omega[0];
    }
    const before = ((sum / 300) * 180) / Math.PI;

    // paste a diff exactly like the UI does (multi-line CLI, ends with save)
    loop.setRC(1500, 1500, 1000, 1500, 1000); // disarm for save
    loop.run(400);
    // NB: ACTUAL rates use max(rc_rate, srate) — both must drop to halve the rate
    const diff = ['set roll_rc_rate = 33', 'set roll_srate = 33', 'save'];
    loop.bf.cliEnter();
    for (const line of diff) loop.bf.cliCommand(line, 200);
    loop.run(2000); // reboot + settle

    armAt(loop, 60);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    console.log('live srate at measure time:', ((loop.bf as any).mod ?? (loop.bf as never))._bf_dbg_live_rates?.(0) ?? 'n/a');
    loop.setRC(1500, 1500, 1350, 1500, 1800);
    loop.run(800);
    loop.setRC(2000, 1500, 1350, 1500, 1800);
    loop.run(500);
    sum = 0;
    for (let i = 0; i < 300; i++) {
      loop.stepPhysics();
      sum += loop.quad.s.omega[0];
    }
    const after = ((sum / 300) * 180) / Math.PI;
    // eslint-disable-next-line no-console
    console.log(`roll rate before diff: ${before.toFixed(0)} deg/s, after 'set roll_srate=33': ${after.toFixed(0)} deg/s`);
    expect(before).toBeGreaterThan(600);
    expect(after).toBeLessThan(before * 0.6);
    expect(after).toBeGreaterThan(250); // ≈330 expected
  }, 120_000);
});
