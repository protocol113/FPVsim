/**
 * Closed-loop lockstep coupling: physics ⇄ Betaflight SITL.
 *
 * Rate architecture (SPEC "Gyro synthesis and rate architecture"):
 *   physics integrates at physicsRateHz (default 2 kHz, dt=500 µs);
 *   SITL steps at sitlRateHz (default 8 kHz, 125 µs) — 4 SITL ticks per
 *   physics step, gyro held from the last physics state (Phase 4 replaces
 *   the hold with analytic vibration synthesis evaluated per SITL tick).
 *
 * RC frames are delivered at EXACTLY rcFrameIntervalUs of virtual time —
 * rc_smoothing trains on inter-frame consistency (see DECISIONS.md).
 */

import { Betaflight, StateIndex } from '../fc/betaflight';
import { QuadDynamics } from '../physics/quad';
import { PhysicsParams } from '../physics/params';

export class SimLoop {
  readonly bf: Betaflight;
  readonly quad: QuadDynamics;
  private params: PhysicsParams;

  /** Virtual time in µs since loop start. */
  virtualUs = 0;
  private nextRcFrameUs = 0;
  private sitlTicksPerPhysicsStep: number;
  private sitlDtUs: number;
  private physicsDtS: number;

  constructor(bf: Betaflight, params: PhysicsParams) {
    this.bf = bf;
    this.params = params;
    this.quad = new QuadDynamics(params);
    this.sitlDtUs = Math.round(1e6 / params.sitlRateHz);
    this.physicsDtS = 1 / params.physicsRateHz;
    this.sitlTicksPerPhysicsStep = Math.round(params.sitlRateHz / params.physicsRateHz);
  }

  applyParams(params: PhysicsParams): void {
    this.params = params;
    this.quad.applyParams(params);
    this.sitlDtUs = Math.round(1e6 / params.sitlRateHz);
    this.physicsDtS = 1 / params.physicsRateHz;
    this.sitlTicksPerPhysicsStep = Math.round(params.sitlRateHz / params.physicsRateHz);
  }

  /** Write current quad state into the FC state buffer (held between physics steps). */
  private pushStateToFC(): void {
    const st = this.bf.state;
    const q = this.quad.s;
    st[StateIndex.GYRO_ROLL] = q.omega[0];
    st[StateIndex.GYRO_PITCH] = q.omega[1];
    st[StateIndex.GYRO_YAW] = q.omega[2];
    st[StateIndex.ACC_X] = this.quad.out.accBody[0];
    st[StateIndex.ACC_Y] = this.quad.out.accBody[1];
    st[StateIndex.ACC_Z] = this.quad.out.accBody[2];
    st[StateIndex.QUAT_W] = q.quat[0];
    st[StateIndex.QUAT_X] = q.quat[1];
    st[StateIndex.QUAT_Y] = q.quat[2];
    st[StateIndex.QUAT_Z] = q.quat[3];
    // barometric pressure from NED altitude (ISA-ish, plenty for MVP)
    st[StateIndex.BARO_PA] = 101325 * Math.exp(-(-q.position[2]) / 8434);
  }

  /** Advance the closed loop by one physics step (all SITL ticks included). */
  stepPhysics(): void {
    this.pushStateToFC();
    for (let t = 0; t < this.sitlTicksPerPhysicsStep; t++) {
      if (this.virtualUs >= this.nextRcFrameUs) {
        this.bf.rcFrame();
        this.nextRcFrameUs += this.params.rcFrameIntervalUs;
      }
      this.bf.step(this.sitlDtUs);
      this.virtualUs += this.sitlDtUs;
    }
    this.quad.step(this.bf.motors, this.physicsDtS);
  }

  /** Advance `ms` of virtual time. */
  run(ms: number): void {
    const steps = Math.round((ms / 1000) * this.params.physicsRateHz);
    for (let i = 0; i < steps; i++) {
      this.stepPhysics();
    }
  }

  /** Set RC channels (raw 1000..2000, AETR + AUX order). */
  setRC(roll: number, pitch: number, throttle: number, yaw: number, aux1: number): void {
    this.bf.rc[0] = roll;
    this.bf.rc[1] = pitch;
    this.bf.rc[2] = throttle;
    this.bf.rc[3] = yaw;
    this.bf.rc[4] = aux1;
    for (let i = 5; i < 16; i++) this.bf.rc[i] = 1000;
    // NOTE: no rcFrame() here — frames are delivered on the periodic
    // virtual-time schedule inside stepPhysics() to keep rc_smoothing sane.
  }
}
