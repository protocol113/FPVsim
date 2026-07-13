/**
 * Brownout gate: a collapsing pack takes the FC down with it.
 *
 * Owner report 2026-07-13: the pack bottomed near 5.65 V and the quad kept
 * flying. Real behavior: below ~6 V the FC's 5 V regulator is marginal and
 * below 5 V it is gone — motors cut, the quad falls, and when the unloaded
 * pack floats back up the REAL firmware cold-boots and refuses to re-arm
 * until the arm switch is cycled (NOT_DISARMED latch).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { SimLoop } from '../loop';
import { defaultParams } from '../../physics/params';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

let loop: SimLoop;

beforeAll(async () => {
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
  bf.cliCommand('set rc_smoothing = OFF');
  bf.cliCommand('save', 500);

  loop = new SimLoop(bf, defaultParams);
  loop.quad.crashEnabled = false;
  loop.setRC(1500, 1500, 1000, 1500, 1000);
  loop.run(8000); // boot grace
}, 120_000);

describe('brownout gate: dying pack kills and reboots the real FC', () => {
  it('WOT on a nearly-dead pack browns the FC out, drops the quad, then cold-boots disarmed', () => {
    // airborne, armed, pack almost done
    loop.quad.reset(60);
    loop.setRC(1500, 1500, 1000, 1500, 1800);
    loop.run(400);
    expect(loop.bf.armed).toBe(true);
    loop.quad.s.batterySoC = 0.05;
    const rebootsBefore = loop.bf.rebootCount;

    // hammer it until the rail dies (bounded). The outage can be brief —
    // unloading the pack snaps the ohmic sag back within milliseconds — so
    // detect the power loss at tick resolution, not at sampling boundaries.
    loop.setRC(1500, 1500, 2000, 1500, 1800);
    let vAtTrip = -1;
    loop.onSitlTick = () => {
      if (!loop.fcPowered && vAtTrip < 0) vAtTrip = loop.quad.s.batteryVterm;
    };
    let brownoutAtMs = -1;
    for (let ms = 0; ms < 40_000; ms += 100) {
      loop.run(100);
      if (vAtTrip >= 0) {
        brownoutAtMs = ms;
        break;
      }
    }
    loop.onSitlTick = null;
    // eslint-disable-next-line no-console
    console.log(`brownout after ${brownoutAtMs} ms at ${vAtTrip.toFixed(2)} V`);
    expect(brownoutAtMs).toBeGreaterThanOrEqual(0);
    expect(vAtTrip).toBeLessThan(6.0);

    // the rail comes back on the unloaded pack and the REAL firmware
    // cold-boots — never into an armed state (armingFlags cleared like RAM)
    let rebooted = false;
    for (let ms = 0; ms < 30_000 && !rebooted; ms += 250) {
      loop.quad.s.position[2] = -60;
      loop.quad.s.velocity[0] = loop.quad.s.velocity[1] = loop.quad.s.velocity[2] = 0;
      loop.run(250);
      rebooted = loop.fcPowered && loop.bf.rebootCount > rebootsBefore;
    }
    expect(rebooted).toBe(true);

    // disarmed after boot with the switch still high, motors dead, falling
    loop.quad.s.position[2] = -60;
    loop.run(6000); // boot + gyro cal + grace
    expect(loop.fcPowered).toBe(true);
    expect(loop.bf.armed).toBe(false);
    loop.quad.s.position[2] = -60;
    loop.run(700);
    const totalThrust = [0, 1, 2, 3].reduce((a, i) => a + loop.quad.out.thrust[i], 0);
    expect(totalThrust).toBeLessThan(0.5);
    expect(loop.quad.s.velocity[2]).toBeGreaterThan(2); // falling (NED +down)

    // no reboot storm: the dead pack idles disarmed, it does not cycle
    const rebootsSettled = loop.bf.rebootCount;
    loop.quad.s.position[2] = -60;
    loop.run(5000);
    expect(loop.bf.rebootCount).toBe(rebootsSettled);
  }, 120_000);

  it('a guaranteed-dead rail (<5 V) trips within tens of milliseconds', () => {
    loop.setRC(1500, 1500, 1000, 1500, 1000);
    loop.run(500);
    loop.quad.s.batterySoC = -0.05; // fully over-discharged
    loop.quad.s.batteryVrc1 = 6; // deep polarization: vTerm pinned < 5 V
    let tripped = false;
    loop.onSitlTick = () => {
      if (!loop.fcPowered) tripped = true;
    };
    let ms = 0;
    while (!tripped && ms < 500) {
      loop.run(10);
      ms += 10;
    }
    loop.onSitlTick = null;
    // eslint-disable-next-line no-console
    console.log(`hard-dead rail tripped in ${ms} ms`);
    expect(tripped).toBe(true);
    expect(ms).toBeLessThanOrEqual(100);
  });
});
