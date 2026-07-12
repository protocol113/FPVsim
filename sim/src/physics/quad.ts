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
import type { CollisionWorld } from './collision';
import { tallGrassHeightAtThree } from '../map/grass';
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
  vDot,
  vZero,
  qRotate,
  qRotateInv,
  qIntegrate,
  qSet,
} from './math3d';

const MOTOR_COUNT = 4;

/** Deterministic PRNG (mulberry32) — keeps the determinism gate honest. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** RBJ biquad bandpass (constant peak gain), stepped at the physics rate. */
class BandpassChannel {
  private b0 = 0;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  configure(lowHz: number, highHz: number, sampleHz: number): void {
    const fc = Math.sqrt(Math.max(lowHz, 0.1) * Math.max(highHz, lowHz + 0.1));
    const bw = Math.max(highHz - lowHz, 0.1);
    const q = fc / bw;
    const w = (2 * Math.PI * fc) / sampleHz;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = alpha / a0;
    this.b1 = 0;
    this.b2 = -alpha / a0;
    this.a1 = (-2 * Math.cos(w)) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  step(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}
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
  grassSnagged: boolean[]; // tall grass wrapped around each prop/motor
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
  /** Debug flight aid: retain collision response but suppress prop-strike state. */
  crashEnabled = true;

  // propwash state
  private pwRand = mulberry32(0x9e377);
  private pwRoll = new BandpassChannel();
  private pwPitch = new BandpassChannel();
  private pwThrust = new BandpassChannel();
  /** Last computed propwash intensity 0..1 (telemetry/tests). */
  propwashLevel = 0;

  private fWorldPropwashZ = 0;

  /** Course-object collision world (Rapier). Optional: null = ground only. */
  private collisionWorld: CollisionWorld | null = null;

  // scratch (allocation-free stepping)
  private fWorld = v3();
  private tauBody = v3();
  private vBody = v3();
  private tmp = v3();
  private tmp2 = v3();
  private groundContactBody = v3();
  private groundImpulseBody = v3();
  private motorArm: Vec3[] = [v3(), v3(), v3(), v3()];
  private motorWorld: Vec3[] = [v3(), v3(), v3(), v3()];
  private grassClearTime = new Float64Array(MOTOR_COUNT);
  private grassCleared = [false, false, false, false];
  private groundContactActive = false;
  private groundSkimTravel = 0;
  private groundCatchCooldownRemaining = 0;

  /** A glancing arm/prop contact sheds RPM from the nearest rotor without
   * permanently killing it. Normal motor torque then governs recovery. */
  private disturbNearestProp(contactBody: Vec3, impulseBody: Vec3): void {
    const p = this.p;
    const equivalentDeltaSpeed = Math.hypot(impulseBody[0], impulseBody[1], impulseBody[2]) / p.mass;
    if (equivalentDeltaSpeed < 0.25) return;
    let nearest = 0;
    let nearestDist2 = Infinity;
    for (let i = 0; i < MOTOR_COUNT; i++) {
      const dx = this.motorArm[i][0] - contactBody[0];
      const dy = this.motorArm[i][1] - contactBody[1];
      const dist2 = dx * dx + dy * dy;
      if (dist2 < nearestDist2) {
        nearestDist2 = dist2;
        nearest = i;
      }
    }
    const rpmLoss = Math.min(equivalentDeltaSpeed * p.recoverablePropStrikeScale, 0.9);
    this.s.motorOmega[nearest] *= 1 - rpmLoss;
  }

  constructor(params: PhysicsParams) {
    this.p = params;
    this.s = {
      position: v3(0, 0, 0),
      velocity: v3(),
      quat: q1(),
      omega: v3(),
      motorOmega: new Float64Array(MOTOR_COUNT),
      motorAlive: [true, true, true, true],
      grassSnagged: [false, false, false, false],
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

  /**
   * Attach the async-built Rapier course-collision world (sim.worker boots it
   * and injects it here). Defaults to null so the constructor stays sync and
   * ground-plane-only tests keep working.
   */
  setCollisionWorld(cw: CollisionWorld | null): void {
    this.collisionWorld = cw;
  }

  /** Recompute derived geometry after a params change (hot-apply safe). */
  applyParams(params: PhysicsParams): void {
    this.p = params;
    const d = params.armLength / Math.SQRT2;
    for (let i = 0; i < MOTOR_COUNT; i++) {
      vSet(this.motorArm[i], MOTOR_POS_SIGN[i][0] * d, MOTOR_POS_SIGN[i][1] * d, 0);
    }
    this.pwRoll.configure(params.propwashBandLowHz, params.propwashBandHighHz, params.physicsRateHz);
    this.pwPitch.configure(params.propwashBandLowHz, params.propwashBandHighHz, params.physicsRateHz);
    this.pwThrust.configure(params.propwashBandLowHz, params.propwashBandHighHz, params.physicsRateHz);
  }

  reset(heightAboveGround = 0.1): void {
    vSet(this.s.position, 0, 0, -Math.max(heightAboveGround, this.p.groundHalfExtents[2]));
    vZero(this.s.velocity);
    qSet(this.s.quat, 1, 0, 0, 0);
    vZero(this.s.omega);
    this.s.motorOmega.fill(0);
    this.s.motorAlive = [true, true, true, true];
    this.s.grassSnagged = [false, false, false, false];
    this.grassClearTime.fill(0);
    this.grassCleared.fill(false);
    this.s.crashed = false;
    this.groundContactActive = false;
    this.groundSkimTravel = 0;
    this.groundCatchCooldownRemaining = 0;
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
  step(motorCmd: ArrayLike<number>, dt: number, crashFlipActive = false): void {
    const p = this.p;
    const s = this.s;
    this.groundCatchCooldownRemaining = Math.max(0, this.groundCatchCooldownRemaining - dt);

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
      qRotate(this.motorWorld[i], s.quat, this.motorArm[i]);
      this.motorWorld[i][0] += s.position[0];
      this.motorWorld[i][1] += s.position[1];
      this.motorWorld[i][2] += s.position[2];
      const grassHeight = tallGrassHeightAtThree(this.motorWorld[i][1], -this.motorWorld[i][0]);
      const inTallGrass = grassHeight > 0.18 && -this.motorWorld[i][2] < grassHeight;
      if (!inTallGrass) this.grassCleared[i] = false;

      const alive = s.motorAlive[i];
      const requestedU = alive ? Math.min(Math.max(motorCmd[i] ?? 0, 0), 1) : 0;
      const omega = s.motorOmega[i];
      if (inTallGrass && !this.grassCleared[i] && !s.grassSnagged[i] && omega > 80) {
        s.grassSnagged[i] = true;
        s.motorOmega[i] = 0;
      }
      if (s.grassSnagged[i]) {
        if (crashFlipActive && requestedU > 0.12) {
          this.grassClearTime[i] += dt;
          if (this.grassClearTime[i] >= 0.12) {
            s.grassSnagged[i] = false;
            this.grassCleared[i] = true;
            this.grassClearTime[i] = 0;
          }
        } else {
          this.grassClearTime[i] = 0;
        }
      }
      const u = s.grassSnagged[i] ? 0 : requestedU;
      if (s.grassSnagged[i]) {
        s.motorOmega[i] = 0;
        this.out.thrust[i] = 0;
        continue;
      }

      // electrical torque with phase-current clamp (accel AND braking)
      let current = (vTerm * u - omega / kv) / p.motorResistance;
      if (current > p.maxPhaseCurrent) current = p.maxPhaseCurrent;
      if (current < -p.maxPhaseCurrent) current = -p.maxPhaseCurrent;
      const tauElec = kt * current;

      // Aero load torque + one-sided inflow correction. Climb/forward axial
      // inflow unloads the prop. Descent inflow is handled by VRS/propwash;
      // allowing the linear term to add thrust there creates a false cushion.
      const q = p.cQ * omega * omega;
      let thrust = p.cT * omega * omega - p.cV * omega * Math.max(vAxial, 0);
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
    // pitch-up term.
    tauX += p.aeroMomentCoeff[0] * this.vBody[1]; // roll from sideslip
    tauY += p.aeroMomentCoeff[1] * this.vBody[0]; // pitch from forward speed
    tauZ += p.aeroMomentCoeff[2] * this.vBody[1]; // yaw from sideslip

    // ---- propwash / VRS: descending into own wake (SPEC) ----
    // V_d = rotor-normal descent component (positive descending), v_h = hover
    // induced velocity. Band-limited noise on roll/pitch torque and thrust,
    // ramping in from onset and scaled by mean throttle.
    {
      const mg = p.mass * p.gravity;
      const vH = Math.sqrt(mg / MOTOR_COUNT / (2 * p.airDensity * Math.PI * p.propRadius * p.propRadius));
      const vD = -vAxial; // vAxial > 0 = inflow from above (climb)
      const ratio = vD / vH;
      let uMean = 0;
      for (let i = 0; i < MOTOR_COUNT; i++) uMean += Math.min(Math.max(motorCmd[i] ?? 0, 0), 1);
      uMean /= MOTOR_COUNT;
      const envelope =
        Math.min(Math.max((ratio - p.propwashOnset) / (1.05 - p.propwashOnset), 0), 1) * uMean;
      this.propwashLevel = envelope;
      // keep filters warm (state continuity), gate by envelope
      const nRoll = this.pwRoll.step(this.pwRand() * 2 - 1);
      const nPitch = this.pwPitch.step(this.pwRand() * 2 - 1);
      const nThrust = this.pwThrust.step(this.pwRand() * 2 - 1);
      if (envelope > 0) {
        // bandpass output RMS ≈ 0.1 for unit white noise; normalize ~10x
        const tauAmp = p.propwashGain * mg * p.armLength * envelope * 10;
        tauX += nRoll * tauAmp;
        tauY += nPitch * tauAmp;
        const fAmp = p.propwashGain * mg * envelope * 10;
        this.fWorldPropwashZ = nThrust * fAmp;
      } else {
        this.fWorldPropwashZ = 0;
      }
    }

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

    // thrust along -z_body in world (with propwash thrust fluctuation)
    vSet(this.tmp, 0, 0, -thrustTotalBody + this.fWorldPropwashZ);
    qRotate(this.tmp2, s.quat, this.tmp);
    vAdd(this.fWorld, this.fWorld, this.tmp2);

    // rotor drag: mass-normalized diag D applied to body velocity, scaled by
    // mean prop speed so it vanishes at motor stop (SPEC optional form —
    // required for the free-fall terminal-speed sanity band).
    let meanOmega = 0;
    for (let i = 0; i < MOTOR_COUNT; i++) meanOmega += s.motorOmega[i];
    meanOmega /= MOTOR_COUNT;
    const hoverOmega = Math.sqrt((p.mass * p.gravity) / MOTOR_COUNT / p.cT);
    // RPM-proportional air-brake: uncapped enough that a full-throttle blip
    // meaningfully bites (owner feel report — the old 1.5 cap saturated at
    // ~60% cruise throttle, so blipping did nothing extra)
    const dragScale = Math.min(meanOmega / hoverOmega, p.propDragScaleMax);
    const poweredDiskScale = p.propDragScaleMax > 0
      ? Math.min(dragScale / p.propDragScaleMax, 1)
      : 0;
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
      -0.5 * p.airDensity
        * (p.bodyDragCdA[2] + p.poweredDiskDragCdA * poweredDiskScale)
        * Math.abs(this.vBody[2]) * this.vBody[2],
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

    // ---- ground plane (z=0) contact, oriented airframe support response ----
    this.out.contact = false;
    const [qw, qx, qy, qz] = s.quat;
    // Down-world row of body→world rotation. Project the body-aligned contact
    // box onto world vertical: banking onto an arm/motor raises the CG.
    const r20 = 2 * (qx * qz - qw * qy);
    const r21 = 2 * (qy * qz + qw * qx);
    const r22 = 1 - 2 * (qx * qx + qy * qy);
    const gh = p.groundHalfExtents;
    const groundSupport = Math.abs(r20) * gh[0] + Math.abs(r21) * gh[1] + Math.abs(r22) * gh[2];
    const penetratingGround = s.position[2] > -groundSupport;
    const newGroundContact = penetratingGround && !this.groundContactActive;
    this.groundContactActive = penetratingGround;
    if (!penetratingGround) this.groundSkimTravel = 0;
    if (penetratingGround) {
      this.out.contact = true;
      s.position[2] = -groundSupport;
      if (s.velocity[2] > 0) {
        const vxBefore = s.velocity[0];
        const vyBefore = s.velocity[1];
        const vzBefore = s.velocity[2];
        const horizontalSpeedBefore = Math.hypot(vxBefore, vyBefore);
        if (!newGroundContact && horizontalSpeedBefore > 2) {
          this.groundSkimTravel += horizontalSpeedBefore * dt;
        }
        const roughnessCatch = !newGroundContact
          && this.groundCatchCooldownRemaining === 0
          && this.groundSkimTravel >= p.groundCatchSpacing;
        const catchEvent = newGroundContact || roughnessCatch;
        if (catchEvent) {
          this.groundSkimTravel = 0;
          this.groundCatchCooldownRemaining = p.groundCatchCooldown;
        }
        const impulse = -(1 + p.restitution) * s.velocity[2] * p.mass;
        s.velocity[2] = -p.restitution * s.velocity[2];
        // Tangential friction and arm-snag torque are impact events, not
        // continuous 8 kHz constraints. Applying them on every penetration
        // tick compounds into artificial glue, especially while armed.
        const fr = newGroundContact ? Math.max(0, 1 - p.friction) : 1;
        s.velocity[0] *= fr;
        s.velocity[1] *= fr;
        if (!newGroundContact && horizontalSpeedBefore > 1e-6) {
          const retained = Math.max(0, 1 - p.groundSlideDecel * dt / horizontalSpeedBefore);
          s.velocity[0] *= retained;
          s.velocity[1] *= retained;
        }
        // Couple the change in linear momentum at the leading lower edge into
        // body rotation. This lets a front arm catch during a fast shallow
        // touchdown and produces the recoverable nose-over seen on real race
        // quads instead of applying every ground impulse through the CG.
        vSet(this.tmp2, vxBefore, vyBefore, 0);
        qRotateInv(this.tmp, s.quat, this.tmp2);
        const horizontalBodySpeed = Math.hypot(this.tmp[0], this.tmp[1]);
        if (catchEvent && horizontalBodySpeed > 0.5) {
          this.groundContactBody[0] = gh[0] * this.tmp[0] / horizontalBodySpeed;
          this.groundContactBody[1] = gh[1] * this.tmp[1] / horizontalBodySpeed;
          this.groundContactBody[2] = gh[2];
          vSet(
            this.tmp2,
            -vxBefore * Math.max(p.friction, p.groundArmCatchGrip) * p.mass,
            -vyBefore * Math.max(p.friction, p.groundArmCatchGrip) * p.mass,
            (s.velocity[2] - vzBefore) * p.mass,
          );
          qRotateInv(this.groundImpulseBody, s.quat, this.tmp2);
          this.disturbNearestProp(this.groundContactBody, this.groundImpulseBody);
          vCross(this.tmp, this.groundContactBody, this.groundImpulseBody);
          for (let axis = 0; axis < 3; axis++) {
            const delta = p.groundArmCatchScale * this.tmp[axis] / p.inertia[axis];
            s.omega[axis] += Math.max(-15, Math.min(15, delta));
          }
        } else {
          // A near-vertical landing has no leading arm; retain the old mild
          // rotational damping for stable touchdowns.
          vScale(s.omega, s.omega, 0.5);
        }
        if (this.crashEnabled && impulse > p.propStrikeImpulse) {
          // prop strike: kill motors on hard impact, flag crash
          for (let i = 0; i < MOTOR_COUNT; i++) {
            s.motorAlive[i] = false;
            s.motorOmega[i] = 0;
          }
          s.crashed = true;
        }
      }
    }

    // ---- course-object contacts (Rapier static world), same impulse style ----
    // Contact normal points from the obstacle toward the quad (NED); the
    // custom ground plane above stays authoritative for z=0.
    const cw = this.collisionWorld;
    if (cw) {
      const nHits = cw.query(s.position, s.quat);
      for (let k = 0; k < nHits; k++) {
        this.out.contact = true;
        const hit = cw.contacts[k];
        const nrm = hit.normal;
        // push the quad out of penetration along the normal
        vAddScaled(s.position, s.position, nrm, hit.depth);
        const vn = vDot(s.velocity, nrm);
        if (vn < 0) {
          const vxBefore = s.velocity[0];
          const vyBefore = s.velocity[1];
          const vzBefore = s.velocity[2];
          // moving into the surface: restitution impulse along the normal
          const impulse = -(1 + p.restitution) * vn * p.mass;
          vAddScaled(s.velocity, s.velocity, nrm, -(1 + p.restitution) * vn);
          // friction: scale the tangential velocity, keep the normal part
          const fr = Math.max(0, 1 - p.friction);
          const vnAfter = vDot(s.velocity, nrm);
          s.velocity[0] = s.velocity[0] * fr + nrm[0] * vnAfter * (1 - fr);
          s.velocity[1] = s.velocity[1] * fr + nrm[1] * vnAfter * (1 - fr);
          s.velocity[2] = s.velocity[2] * fr + nrm[2] * vnAfter * (1 - fr);
          // Apply the complete normal+friction momentum change at Rapier's
          // actual quad-hull contact point. A one-arm clip therefore creates
          // the appropriate roll/pitch/yaw spin instead of damping attitude.
          vSet(
            this.tmp2,
            (s.velocity[0] - vxBefore) * p.mass,
            (s.velocity[1] - vyBefore) * p.mass,
            (s.velocity[2] - vzBefore) * p.mass,
          );
          qRotateInv(this.groundImpulseBody, s.quat, this.tmp2);
          vSet(
            this.tmp2,
            hit.quadPoint[0] - s.position[0],
            hit.quadPoint[1] - s.position[1],
            hit.quadPoint[2] - s.position[2],
          );
          qRotateInv(this.groundContactBody, s.quat, this.tmp2);
          this.disturbNearestProp(this.groundContactBody, this.groundImpulseBody);
          vCross(this.tmp, this.groundContactBody, this.groundImpulseBody);
          for (let axis = 0; axis < 3; axis++) {
            const delta = p.courseArmCatchScale * this.tmp[axis] / p.inertia[axis];
            s.omega[axis] += Math.max(-15, Math.min(15, delta));
          }
          if (this.crashEnabled && impulse > p.propStrikeImpulse) {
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
}
