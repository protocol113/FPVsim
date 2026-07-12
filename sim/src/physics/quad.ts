/**
 * First-principles quadrotor physics (SPEC.md "Physics model").
 *
 * Frames: NED body/earth matching the SITL packet convention.
 *   x forward, y right, z DOWN. Gravity is +z. Height above ground = -pos[2].
 *
 * Motor order and spin directions follow Betaflight QuadX (props-in):
 *   idx 0 REAR_R  (x<0, y>0)  spin +z (CW from top)
 *   idx 1 FRONT_R (x>0, y>0)  spin -z (CCW)
 *   idx 2 REAR_L  (x<0, y<0)  spin -z (CCW)
 *   idx 3 FRONT_L (x>0, y<0)  spin +z (CW)
 * Derived from the mixerQuadX table so FC motor outputs map 1:1.
 *
 * Integrator: semi-implicit (symplectic) Euler at params.physicsRateHz.
 */

import { PhysicsParams } from './params';
import {
  Vec3,
  Quat,
  v3,
  q1,
  vSet,
  vAdd,
  vAddScaled,
  vScale,
  vCross,
  vZero,
  qRotate,
  qRotateInv,
  qIntegrate,
  qSet,
} from './math3d';

const MOTOR_COUNT = 4;
/** [x, y] arm sign per motor (NED body, unit before arm scaling). */
const MOTOR_POS_SIGN: ReadonlyArray<readonly [number, number]> = [
  [-1, 1], // REAR_R
  [1, 1], // FRONT_R
  [-1, -1], // REAR_L
  [1, -1], // FRONT_L
];
/** Prop spin direction about body +z (NED down): +1 = CW viewed from top. */
const MOTOR_SPIN: ReadonlyArray<number> = [1, -1, -1, 1];

export interface QuadState {
  position: Vec3; // NED earth, m
  velocity: Vec3; // NED earth, m/s
  quat: Quat; // body -> earth
  omega: Vec3; // body rates rad/s
  motorOmega: Float64Array; // rad/s per motor
  motorAlive: boolean[]; // false after prop strike
  batterySoC: number; // 0..1
  batteryVrc: number; // RC-branch voltage
  batteryVterm: number; // last terminal voltage
  batteryCurrent: number; // last pack current
  mahDrawn: number;
  crashed: boolean;
}

export interface StepOutputs {
  /** Specific force in body frame (what an accelerometer reads), m/s². */
  accBody: Vec3;
  /** Ground contact happened this step. */
  contact: boolean;
  /** Thrust per motor, N (diagnostics/telemetry). */
  thrust: Float64Array;
}

export class QuadDynamics {
  p: PhysicsParams;
  s: QuadState;
  out: StepOutputs;

  // scratch (allocation-free stepping)
  private fWorld = v3();
  private tauBody = v3();
  private vBody = v3();
  private tmp = v3();
  private tmp2 = v3();
  private motorArm: Vec3[] = [v3(), v3(), v3(), v3()];

  constructor(params: PhysicsParams) {
    this.p = params;
    this.s = {
      position: v3(0, 0, 0),
      velocity: v3(),
      quat: q1(),
      omega: v3(),
      motorOmega: new Float64Array(MOTOR_COUNT),
      motorAlive: [true, true, true, true],
      batterySoC: 1.0,
      batteryVrc: 0,
      batteryVterm: 0,
      batteryCurrent: 0,
      mahDrawn: 0,
      crashed: false,
    };
    this.out = {
      accBody: v3(),
      contact: false,
      thrust: new Float64Array(MOTOR_COUNT),
    };
    this.applyParams(params);
    this.s.batteryVterm = this.openCircuitVoltage();
  }

  /** Recompute derived geometry after a params change (hot-apply safe). */
  applyParams(params: PhysicsParams): void {
    this.p = params;
    const d = params.armLength / Math.SQRT2;
    for (let i = 0; i < MOTOR_COUNT; i++) {
      vSet(this.motorArm[i], MOTOR_POS_SIGN[i][0] * d, MOTOR_POS_SIGN[i][1] * d, 0);
    }
  }

  reset(heightAboveGround = 0.1): void {
    vSet(this.s.position, 0, 0, -heightAboveGround);
    vZero(this.s.velocity);
    qSet(this.s.quat, 1, 0, 0, 0);
    vZero(this.s.omega);
    this.s.motorOmega.fill(0);
    this.s.motorAlive = [true, true, true, true];
    this.s.crashed = false;
    this.s.batterySoC = 1.0;
    this.s.batteryVrc = 0;
    this.s.batteryCurrent = 0;
    this.s.mahDrawn = 0;
    this.s.batteryVterm = this.openCircuitVoltage();
  }

  private openCircuitVoltage(): number {
    const p = this.p;
    const perCell =
      p.cellVoltageEmpty + (p.cellVoltageFull - p.cellVoltageEmpty) * this.s.batterySoC;
    return perCell * p.batteryCells;
  }

  /** Kv in SI: rad/s per volt. */
  private kvSI(): number {
    return (this.p.motorKvRpmPerVolt * 2 * Math.PI) / 60;
  }

  /**
   * One physics step. `motorCmd` = normalized FC outputs [0,1] per motor
   * (Betaflight order). dt seconds.
   */
  step(motorCmd: ArrayLike<number>, dt: number): void {
    const p = this.p;
    const s = this.s;

    // ---- battery terminal voltage from last step's current (1-step lag) ----
    const vOC = this.openCircuitVoltage();
    let vTerm = vOC - s.batteryCurrent * p.batteryR0 - s.batteryVrc;
    if (vTerm < 0.1) vTerm = 0.1;
    s.batteryVterm = vTerm;

    // ---- rotor-normal inflow (body z component of airspeed) ----
    qRotateInv(this.vBody, s.quat, s.velocity);
    // v_axial: positive when air flows INTO the rotor disk from above
    // (climbing => body-z-up motion => vBody[2] < 0 in NED-down body frame).
    const vAxial = -this.vBody[2];

    // ---- motors: torque balance, thrust, reaction ----
    const kv = this.kvSI();
    const kt = 1 / kv;
    let packCurrent = 0;
    let thrustTotalBody = 0;
    let tauX = 0;
    let tauY = 0;
    let tauZ = 0;

    // ground effect multiplier (single knob applied to all rotors)
    let geMult = 1.0;
    if (p.groundEffectEnabled) {
      const z = Math.max(-s.position[2], 0.3 * p.propRadius); // height, clamped
      if (z < 4 * p.propRadius) {
        const r = p.propRadius / (4 * z);
        geMult = Math.min(1 / Math.max(1 - r * r, 1e-3), p.groundEffectMaxRatio);
      }
    }

    for (let i = 0; i < MOTOR_COUNT; i++) {
      const alive = s.motorAlive[i];
      const u = alive ? Math.min(Math.max(motorCmd[i] ?? 0, 0), 1) : 0;
      const omega = s.motorOmega[i];

      // electrical torque with phase-current clamp (accel AND braking)
      let current = (vTerm * u - omega / kv) / p.motorResistance;
      if (current > p.maxPhaseCurrent) current = p.maxPhaseCurrent;
      if (current < -p.maxPhaseCurrent) current = -p.maxPhaseCurrent;
      const tauElec = kt * current;

      // aero load torque + thrust with linear inflow correction
      const q = p.cQ * omega * omega;
      let thrust = p.cT * omega * omega - p.cV * omega * vAxial;
      if (thrust < 0) thrust = 0;
      thrust *= geMult;
      this.out.thrust[i] = thrust;

      // spool integration
      const domega = (tauElec - q) / p.rotorInertia;
      let newOmega = omega + domega * dt;
      if (newOmega < 0) newOmega = 0;
      s.motorOmega[i] = newOmega;

      // electrical power draw (only positive draw counted into the pack;
      // regen braking exists but the pack sees ~none of it net of losses)
      const pElec = vTerm * u * current;
      if (pElec > 0 && vTerm > 0.1) packCurrent += pElec / vTerm;

      // forces/torques on the frame: τ = r × F with F = (0,0,-thrust) body.
      // τx = ry·Fz = -arm_y·thrust  (left motors arm_y<0: boost → +roll ✓)
      // τy = -rx·Fz = +arm_x·thrust (rear motors arm_x<0: boost → nose-down ✓)
      thrustTotalBody += thrust;
      const arm = this.motorArm[i];
      tauX += -arm[1] * thrust;
      tauY += arm[0] * thrust;
      // reaction torque: prop spinning +z (CW from top) torques the frame -z
      tauZ += -MOTOR_SPIN[i] * q;
      // yaw reaction from rotor spool-up/down (I dΩ/dt)
      tauZ += -MOTOR_SPIN[i] * p.rotorInertia * domega;
    }

    // gyroscopic torque from spinning rotors: τ = -ω × H, H = Σ I_r Ω_i dir_i ẑ
    let hz = 0;
    for (let i = 0; i < MOTOR_COUNT; i++) {
      hz += p.rotorInertia * s.motorOmega[i] * MOTOR_SPIN[i];
    }
    // -ω × (0,0,hz) = (-ωy*hz*... ) : cross((wx,wy,wz),(0,0,hz)) = (wy*hz, -wx*hz, 0)
    tauX += -(s.omega[1] * hz);
    tauY += s.omega[0] * hz;

    // rate damping B·ω
    tauX -= p.rateDamping[0] * s.omega[0];
    tauY -= p.rateDamping[1] * s.omega[1];
    tauZ -= p.rateDamping[2] * s.omega[2];

    // lumped velocity-dependent aero moment A·Rᵀv — the forward-flight
    // pitch-up term. Coefficients fitted by feel in Phase 5; zero for now.
    tauX += p.aeroMomentCoeff[0] * this.vBody[1]; // roll from sideslip
    tauY += p.aeroMomentCoeff[1] * this.vBody[0]; // pitch from forward speed
    tauZ += p.aeroMomentCoeff[2] * this.vBody[1]; // yaw from sideslip

    // ---- battery integration ----
    s.batteryCurrent = packCurrent;
    const dVrc = -s.batteryVrc / (p.batteryR1 * p.batteryC1) + packCurrent / p.batteryC1;
    s.batteryVrc += dVrc * dt;
    s.batterySoC -= (packCurrent / (3600 * p.batteryCapacityAh)) * dt;
    if (s.batterySoC < 0) s.batterySoC = 0;
    s.mahDrawn += (packCurrent * dt * 1000) / 3600;

    // ---- linear dynamics ----
    // v̇ = g ẑ + (c/m) z_B + rotor drag + body drag   (NED: gravity +z)
    vZero(this.fWorld);
    this.fWorld[2] = p.gravity * p.mass;

    // thrust along -z_body in world
    vSet(this.tmp, 0, 0, -thrustTotalBody);
    qRotate(this.tmp2, s.quat, this.tmp);
    vAdd(this.fWorld, this.fWorld, this.tmp2);

    // rotor drag: mass-normalized diag D applied to body velocity, scaled by
    // mean prop speed so it vanishes at motor stop (SPEC optional form —
    // required for the free-fall terminal-speed sanity band).
    let meanOmega = 0;
    for (let i = 0; i < MOTOR_COUNT; i++) meanOmega += s.motorOmega[i];
    meanOmega /= MOTOR_COUNT;
    const hoverOmega = Math.sqrt((p.mass * p.gravity) / MOTOR_COUNT / p.cT);
    const dragScale = Math.min(meanOmega / hoverOmega, 1.5);
    vSet(
      this.tmp,
      -p.rotorDragCoeff[0] * this.vBody[0] * p.mass * dragScale,
      -p.rotorDragCoeff[1] * this.vBody[1] * p.mass * dragScale,
      -p.rotorDragCoeff[2] * this.vBody[2] * p.mass * dragScale,
    );
    qRotate(this.tmp2, s.quat, this.tmp);
    vAdd(this.fWorld, this.fWorld, this.tmp2);

    // quadratic body drag per body axis
    vSet(
      this.tmp,
      -0.5 * p.airDensity * p.bodyDragCdA[0] * Math.abs(this.vBody[0]) * this.vBody[0],
      -0.5 * p.airDensity * p.bodyDragCdA[1] * Math.abs(this.vBody[1]) * this.vBody[1],
      -0.5 * p.airDensity * p.bodyDragCdA[2] * Math.abs(this.vBody[2]) * this.vBody[2],
    );
    qRotate(this.tmp2, s.quat, this.tmp);
    vAdd(this.fWorld, this.fWorld, this.tmp2);

    // accelerometer = specific force (everything except gravity) in body frame
    vSet(this.tmp, this.fWorld[0], this.fWorld[1], this.fWorld[2] - p.gravity * p.mass);
    vScale(this.tmp, this.tmp, 1 / p.mass);
    qRotateInv(this.out.accBody, s.quat, this.tmp);

    // ---- angular dynamics: ω̇ = J⁻¹(τ − ω×Jω) ----
    vSet(this.tauBody, tauX, tauY, tauZ);
    vSet(
      this.tmp,
      p.inertia[0] * s.omega[0],
      p.inertia[1] * s.omega[1],
      p.inertia[2] * s.omega[2],
    );
    vCross(this.tmp2, s.omega, this.tmp);
    s.omega[0] += ((this.tauBody[0] - this.tmp2[0]) / p.inertia[0]) * dt;
    s.omega[1] += ((this.tauBody[1] - this.tmp2[1]) / p.inertia[1]) * dt;
    s.omega[2] += ((this.tauBody[2] - this.tmp2[2]) / p.inertia[2]) * dt;

    // ---- semi-implicit Euler: velocity first, then position/attitude ----
    vAddScaled(s.velocity, s.velocity, this.fWorld, dt / p.mass);
    vAddScaled(s.position, s.position, s.velocity, dt);
    qIntegrate(s.quat, s.omega, dt);

    // ---- ground plane (z=0) contact, simple impulse response ----
    this.out.contact = false;
    if (s.position[2] > 0) {
      this.out.contact = true;
      s.position[2] = 0;
      if (s.velocity[2] > 0) {
        const impulse = -(1 + p.restitution) * s.velocity[2] * p.mass;
        s.velocity[2] = -p.restitution * s.velocity[2];
        // friction: kill horizontal velocity proportionally
        const fr = Math.max(0, 1 - p.friction);
        s.velocity[0] *= fr;
        s.velocity[1] *= fr;
        // crude touchdown attitude damping
        vScale(s.omega, s.omega, 0.5);
        if (impulse > p.propStrikeImpulse) {
          // prop strike: kill motors on hard impact, flag crash
          for (let i = 0; i < MOTOR_COUNT; i++) {
            s.motorAlive[i] = false;
            s.motorOmega[i] = 0;
          }
          s.crashed = true;
        }
      }
    }
  }
}
