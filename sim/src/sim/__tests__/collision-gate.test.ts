/**
 * Course-collision gate: Rapier static colliders from COURSE are live in the
 * physics loop. Flying through a gate APERTURE is free; clipping a gate FRAME
 * member is a crash (prop strike: motors die, crashed flag); the custom
 * ground plane far from objects is untouched.
 *
 * Geometry under test — gate(0, -30, 0): three.js (0, 0, -30), yaw 0,
 * aperture a = 1.7 m centered 2.2 m up, tube t = 0.11 m. In NED
 * (ned = [-three_z, three_x, -three_y]):
 *   aperture center  [30, 0, -2.2], flight axis +n
 *   top frame member [30, 0, -3.105], spans e ±0.96, d -3.16..-3.05
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { Betaflight } from '../../fc/betaflight';
import { SimLoop } from '../loop';
import { defaultParams } from '../../physics/params';
import { initCollision, CollisionWorld } from '../../physics/collision';
import { Quat } from '../../physics/math3d';
import { gate } from '../../map/course';
import { localToWorld } from '../../map/course-transform';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - no types for the emscripten module
import createBetaflightModule from '../../../public/bf/bf_sitl.mjs';

let loop: SimLoop;
let cw: CollisionWorld;

const QUAT_LEVEL: Quat = [1, 0, 0, 0];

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
  bf.cliEnter();
  bf.cliCommand('aux 0 0 0 1700 2100 0 0');
  bf.cliCommand('save', 500);
  return bf;
}

/**
 * Disarm, reset physics resting on the ground (origin — far from all course
 * objects), wait out the post-boot grace, re-arm. Same pattern as the
 * phase2 gate.
 */
function resetAndArm(): void {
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
}

/** Teleport the armed, level quad to a NED pose with a NED velocity. */
function placeQuad(pos: [number, number, number], vel: [number, number, number]): void {
  const s = loop.quad.s;
  s.position[0] = pos[0];
  s.position[1] = pos[1];
  s.position[2] = pos[2];
  s.velocity[0] = vel[0];
  s.velocity[1] = vel[1];
  s.velocity[2] = vel[2];
}

beforeAll(async () => {
  const bf = await makeConfiguredFC();
  loop = new SimLoop(bf, defaultParams);
  cw = await initCollision();
  loop.quad.setCollisionWorld(cw);
}, 120_000);

describe('collision gate: course objects are solid', () => {
  it('places a pitched and rolled frame at the exact shared visual transform', async () => {
    const item = gate(4, -9, 0);
    item.position[1] = 5;
    item.rotation = [0.23911762, 0.36964381, -0.09904576, 0.8923991];
    const tilted = await initCollision([item]);
    const nedFromWorld = ([x, y, z]: readonly number[]): [number, number, number] => [-z, x, -y];
    expect(tilted.query(nedFromWorld(localToWorld(item, [0, 2.2, 0])), QUAT_LEVEL)).toBe(0);
    expect(tilted.query(nedFromWorld(localToWorld(item, item.colliders[0].center)), QUAT_LEVEL)).toBeGreaterThan(0);
  });

  it('phantom checkpoints never enter the physics world (pass-through triggers)', async () => {
    const nedFromWorld = ([x, y, z]: readonly number[]): [number, number, number] => [-z, x, -y];
    // A solid box at a known spot collides; the SAME geometry flagged phantom
    // (a VelociDrone invisible direction checkpoint) does not. A 3 m box is
    // used so contact is unambiguous — the phantom flag is the only variable.
    const collider = { kind: 'box' as const, center: [0, 2, 0] as [number, number, number], size: [3, 3, 3] as [number, number, number] };
    const base = { type: 'gate' as const, position: [0, 0, -50] as [number, number, number], yaw: 0, size: 4, colliders: [collider] };
    const at = nedFromWorld(localToWorld(base, collider.center));

    const solid = await initCollision([base]);
    expect(solid.query(at, QUAT_LEVEL)).toBeGreaterThan(0);

    const phantom = await initCollision([{ ...base, phantom: true }]);
    expect(phantom.query(at, QUAT_LEVEL)).toBe(0);
  }, 60_000);

  it('translates the course collider from the CG by the aircraft hull offset', async () => {
    const plate = await initCollision([{
      type: 'wall', position: [0, 0, 0], yaw: 0, size: 3,
      colliders: [{ kind: 'box', center: [0, 0, 0], size: [3, 0.02, 3] }],
    }]);
    const center: [number, number, number] = [0, 0, -0.06];
    expect(plate.query(center, QUAT_LEVEL)).toBe(0);
    expect(plate.query(center, QUAT_LEVEL, [0, 0, 0.04])).toBeGreaterThan(0);
  });

  it('static geometry sanity: aperture free, frame solid, poles vertical', () => {
    // aperture center of gate(0,-30): free air
    expect(cw.query([30, 0, -2.2], QUAT_LEVEL)).toBe(0);
    // Approach the top member from the near face: solid, with its face normal
    // horizontal (gate plane ⊥ n). At the member's exact center Rapier may
    // legitimately choose the equally shallow vertical separation axis.
    const nHits = cw.query([29.9, 0.1, -3.105], QUAT_LEVEL);
    expect(nHits).toBeGreaterThan(0);
    expect(Math.abs(cw.contacts[0].normal[2])).toBeLessThan(0.5);
    // flag(-20,-35) pole (cylinder axis must map to NED vertical):
    // mid-pole overlap hits, just above the 3 m tip misses
    expect(cw.query([35, -20.05, -1.5], QUAT_LEVEL)).toBeGreaterThan(0);
    expect(cw.query([35, -20, -3.5], QUAT_LEVEL)).toBe(0);

    // 4 m big-quad practice gate at three.js (130, 0, -10): its center is
    // clear and its collider-matched top member is solid.
    expect(cw.query([10, 130, -3.2], QUAT_LEVEL)).toBe(0);
    expect(cw.query([9.9, 130.1, -5.255], QUAT_LEVEL)).toBeGreaterThan(0);
  });

  it('query perf: far-from-everything case well under 50 us', () => {
    const N = 200_000;
    const t0 = performance.now();
    let total = 0;
    for (let i = 0; i < N; i++) {
      total += cw.query([0, 0, -1], QUAT_LEVEL);
    }
    const usPerQuery = ((performance.now() - t0) / N) * 1000;
    // eslint-disable-next-line no-console
    console.log(`collision query (no nearby object): ${usPerQuery.toFixed(3)} us`);
    expect(total).toBe(0);
    expect(usPerQuery).toBeLessThan(50);
  });

  it('flying through the gate aperture center does not crash', () => {
    resetAndArm();
    loop.setRC(1500, 1500, 1310, 1500, 1800); // ~hover throttle, sticks centered
    placeQuad([26.5, 0, -2.2], [10, 0, 0]); // 3.5 m before the gate, 10 m/s in
    loop.run(600); // ~5+ m traveled: through the gate plane and out the far side
    const s = loop.quad.s;
    expect(s.position[0]).toBeGreaterThan(30.5); // actually crossed the plane
    expect(s.crashed).toBe(false);
    expect(s.motorAlive).toEqual([true, true, true, true]);
    expect(s.velocity[0]).toBeGreaterThan(5); // never hit anything
  }, 60_000);

  it('clipping a gate frame member is a crash: motors die, crashed flag', () => {
    resetAndArm();
    loop.setRC(1500, 1500, 1310, 1500, 1800);
    placeQuad([28.5, 0, -3.105], [10, 0, 0]); // dead-on at the top tube, 10 m/s
    loop.run(400);
    const s = loop.quad.s;
    expect(s.crashed).toBe(true);
    expect(s.motorAlive).toEqual([false, false, false, false]);
    expect(s.position[0]).toBeLessThan(30.5); // stopped/bounced at the frame
  }, 60_000);

  it('debug bounce mode preserves collision response without killing motors', () => {
    resetAndArm();
    loop.quad.crashEnabled = false;
    loop.setRC(1500, 1500, 1310, 1500, 1800);
    placeQuad([28.5, 0, -3.105], [10, 0, 0]);
    loop.run(400);
    const s = loop.quad.s;
    const result = {
      crashed: s.crashed,
      motorAlive: [...s.motorAlive],
      positionN: s.position[0],
    };
    loop.quad.crashEnabled = true;
    expect(result.crashed).toBe(false);
    expect(result.motorAlive).toEqual([true, true, true, true]);
    expect(result.positionN).toBeLessThan(30.5); // still contacted/bounced
  }, 60_000);

  it('feeds a nonlethal front-arm catch to Betaflight for active recovery', () => {
    resetAndArm();
    loop.quad.crashEnabled = true;
    loop.setRC(1500, 1500, 1500, 1500, 1800);
    placeQuad([0, 0, -1], [0, 0, 0]);
    loop.stepPhysics(); // clear the resting-ground contact episode
    placeQuad([0, 0, 0], [12, 0, 0.3]);
    loop.stepPhysics();
    expect(loop.quad.s.crashed).toBe(false);
    expect(Math.abs(loop.quad.s.omega[1])).toBeGreaterThan(1);
    loop.run(20);
    const motors = Array.from(loop.bf.motors.slice(0, 4));
    expect(Math.max(...motors) - Math.min(...motors)).toBeGreaterThan(0.05);
    expect(loop.quad.s.motorAlive).toEqual([true, true, true, true]);
    loop.run(80);
    expect(loop.quad.s.position[0]).toBeGreaterThan(0.1);
  }, 60_000);

  it('turns a glancing single-arm flag clip into a nonlethal yaw spin', () => {
    resetAndArm();
    loop.quad.crashEnabled = true;
    loop.setRC(1500, 1500, 1400, 1500, 1800);
    // Skim the flag at NED [35,-20,-1.5]: small normal speed stays below
    // prop-strike threshold while large tangential speed catches one arm.
    placeQuad([35.07, -19.95, -1.5], [-0.3, 10, 0]);
    loop.stepPhysics();
    expect(loop.quad.out.contact).toBe(true);
    expect(loop.quad.s.crashed).toBe(false);
    expect(loop.quad.s.motorAlive).toEqual([true, true, true, true]);
    expect(Math.abs(loop.quad.s.omega[2])).toBeGreaterThan(3);
    expect(Math.min(...loop.quad.s.motorOmega)).toBeLessThan(Math.max(...loop.quad.s.motorOmega) * 0.8);
  }, 60_000);

  it('a throttle blip gives Betaflight more authority to arrest yaw spin', () => {
    const arrest = (blip: boolean): { residual: number; zeroCrossMs: number } => {
      resetAndArm();
      loop.quad.setCollisionWorld(null);
      loop.quad.s.position[2] = -100;
      loop.setRC(1500, 1500, 1150, 1500, 1800);
      loop.run(250);
      loop.quad.s.omega[2] = 4;
      if (blip) loop.setRC(1500, 1500, 1750, 1500, 1800);
      let zeroCrossMs = 80;
      for (let ms = 1; ms <= 80; ms++) {
        loop.run(1);
        if (zeroCrossMs === 80 && loop.quad.s.omega[2] <= 0) zeroCrossMs = ms;
      }
      loop.quad.setCollisionWorld(cw);
      return { residual: loop.quad.s.omega[2], zeroCrossMs };
    };
    const lowThrottle = arrest(false);
    const blip = arrest(true);
    expect(blip.zeroCrossMs).toBeLessThan(lowThrottle.zeroCrossMs);
    expect(4 - blip.residual).toBeGreaterThan((4 - lowThrottle.residual) * 1.05);
    expect(Math.abs(blip.residual)).toBeLessThan(1);
  }, 60_000);

  it('resting on the ground far from objects: ground plane unaffected', () => {
    loop.setRC(1500, 1500, 1000, 1500, 1000); // disarmed
    loop.quad.reset(0.05);
    loop.run(1000);
    const s = loop.quad.s;
    expect(cw.query(s.position, s.quat)).toBe(0); // no course contacts at origin
    expect(s.crashed).toBe(false);
    expect(s.position[2]).toBeGreaterThanOrEqual(-0.1); // oriented support settled on z=0
    expect(s.position[2]).toBeLessThanOrEqual(0);
    expect(Math.abs(s.velocity[2])).toBeLessThan(0.1);
  }, 60_000);
});
