import { beforeAll, describe, expect, it } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { AIRCRAFT_PROFILES } from '../../physics/aircraft';
import { defaultParams } from '../../physics/params';
import { SimLoop } from '../loop';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

let primary: Betaflight;
let standby: Betaflight;
let loop: SimLoop;

async function makeFC(): Promise<Betaflight> {
  const bf = await Betaflight.create(createBetaflightModule, { onPrint: () => {}, onPrintErr: () => {} });
  bf.state.fill(0);
  bf.state[5] = -9.81;
  bf.state[6] = 1;
  bf.state[10] = 101325;
  bf.rc.fill(1000);
  bf.rc[0] = bf.rc[1] = bf.rc[3] = 1500;
  bf.rcFrame();
  bf.run(4000);
  return bf;
}

beforeAll(async () => {
  [primary, standby] = await Promise.all([makeFC(), makeFC()]);
  loop = new SimLoop(primary, defaultParams, 'primary');
  loop.addFlightController('standby', standby);
}, 120_000);

describe('native flight-controller pool', () => {
  it('keeps every controller synchronized while gating output to the active one', () => {
    loop.setRCChannels([1410, 1590, 1320, 1510, 1800]);
    const primaryBefore = primary.taskRunCount(0);
    const standbyBefore = standby.taskRunCount(0);
    loop.run(20);
    expect([...primary.rc.slice(0, 5)]).toEqual([...standby.rc.slice(0, 5)]);
    expect(primary.taskRunCount(0)).toBeGreaterThan(primaryBefore);
    expect(standby.taskRunCount(0)).toBeGreaterThan(standbyBefore);
    expect(loop.flightControllerCount).toBe(2);
  });

  it('changes controller and airframe without resetting kinematics or battery charge', () => {
    [loop.quad.s.position[0], loop.quad.s.position[1], loop.quad.s.position[2]] = [12, -4, -18];
    [loop.quad.s.velocity[0], loop.quad.s.velocity[1], loop.quad.s.velocity[2]] = [22, 3, -1];
    [loop.quad.s.quat[0], loop.quad.s.quat[1], loop.quad.s.quat[2], loop.quad.s.quat[3]] = [0.98, 0.1, 0.05, -0.12];
    [loop.quad.s.omega[0], loop.quad.s.omega[1], loop.quad.s.omega[2]] = [1.2, -0.8, 0.4];
    loop.quad.s.motorOmega.fill(1800);
    loop.quad.s.batterySoC = 0.63;
    const position = [...loop.quad.s.position];
    const velocity = [...loop.quad.s.velocity];
    const quat = [...loop.quad.s.quat];
    const omega = [...loop.quad.s.omega];

    expect(loop.activateFlightController('standby')).toBe(true);
    loop.applyAircraftParams(AIRCRAFT_PROFILES['aer-elite-11'].params);

    expect(loop.bf).toBe(standby);
    expect([...loop.quad.s.position]).toEqual(position);
    expect([...loop.quad.s.velocity]).toEqual(velocity);
    expect([...loop.quad.s.quat]).toEqual(quat);
    expect([...loop.quad.s.omega]).toEqual(omega);
    expect(loop.quad.s.batterySoC).toBe(0.63);
    expect(loop.quad.s.motorOmega[0]).not.toBe(1800);
  });
});
