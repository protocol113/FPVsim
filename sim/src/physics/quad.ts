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
  DEFAULT_TERRAIN, TERRAIN_SURFACE_RESPONSE, TerrainField, type TerrainSettings,
} from '../map/terrain';
import { DAMAGE_PRESETS, sanitizeDamagePolicy, type DamagePolicy } from './damage-policy';
import { applyCameraImpact } from './camera-damage';
import { DEFAULT_WIND, WindField, type WindSettings } from './wind';
import {
  DEFAULT_BATTERY_MODE, LAP_TWO_BATTERY_SOC, LAP_TWO_SAG_SCALE,
  sanitizeBatteryMode, type BatteryMode,
} from './battery-mode';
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
  /** Signed permanent blade deformation: +up, -down toward the arm, -1..1. */
  propBend: Float64Array;
  /** True when a severely downward-bent prop mechanically binds its motor. */
  propBound: boolean[];
  /** Number of blades physically missing from each prop. */
  propBladesMissing: Uint8Array;
  /** Fraction of one blade's area lost as fractured chunks, 0..0.95. */
  propChunkLoss: Float64Array;
  /** Permanent folded/crumpled blade severity, 0..1. */
  propCrumple: Float64Array;
  /** Permanent local carbon-arm delamination/compliance, 0..1. */
  armDelamination: Float64Array;
  /** Persistent optical damage, repaired on reset. */
  lensCrackSeverity: number;
  lensCrackUvX: number;
  lensCrackUvY: number;
  lensCrackPattern: number;
  cameraDefocus: number;
  grassSnagged: boolean[]; // tall grass wrapped around each prop/motor
  batterySoC: number; // 0..1
  batteryVrc1: number; // charge-transfer polarization voltage (~1-2 s)
  batteryVrc2: number; // diffusion polarization voltage (tens of seconds)
  batteryVterm: number; // last terminal voltage
  batteryCurrent: number; // last raw pack current (per-step demand)
  batteryCurrentLp: number; // cap/inductance-smoothed current the pack sees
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
  /** Electrical/propwash diagnostics sampled by Physics Lab evidence traces. */
  readonly phaseCurrentA = new Float64Array(MOTOR_COUNT);
  readonly phaseCurrentClamped = new Uint8Array(MOTOR_COUNT);
  readonly propwashTorqueNm = new Float64Array(3);
  propwashThrustN = 0;

  private fWorldPropwashZ = 0;
  private windField = new WindField(DEFAULT_WIND);
  private windVelocityNed = v3();
  private windTimeS = 0;
  private propDamageForceBody = v3();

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
  private contactNormalBody = v3();
  private contactVelocityBody = v3();
  private contactTangentBody = v3();
  private contactCrossBody = v3();
  private contactImpulseWorld = v3();
  private groundNormalWorld = v3(0, 0, -1);
  private snagNormalWorld = v3();
  private motorArm: Vec3[] = [v3(), v3(), v3(), v3()];
  private motorWorld: Vec3[] = [v3(), v3(), v3(), v3()];
  private grassClearTime = new Float64Array(MOTOR_COUNT);
  private propAzimuth = new Float64Array(MOTOR_COUNT);
  private grassCleared = [false, false, false, false];
  private groundContactActive = false;
  private groundSkimTravel = 0;
  private groundCatchCooldownRemaining = 0;
  private impactDamageSequence = 0;
  private cameraDamageCooldownRemaining = 0;
  private damagePolicy: DamagePolicy = { ...DAMAGE_PRESETS.realistic };
  private terrain = new TerrainField(DEFAULT_TERRAIN);
  private batteryMode: BatteryMode = DEFAULT_BATTERY_MODE;

  setDamagePolicy(policy: DamagePolicy): void {
    this.damagePolicy = sanitizeDamagePolicy(policy);
    if (!this.damagePolicy.enabled || this.damagePolicy.severityScale === 0) this.repairDamage();
  }

  get activeBatteryMode(): BatteryMode { return this.batteryMode; }

  /** Switching modes starts a fresh instance of that pack without resetting flight. */
  setBatteryMode(mode: BatteryMode): void {
    this.batteryMode = sanitizeBatteryMode(mode);
    this.resetBatteryState();
  }

  repairDamage(): void {
    const s = this.s;
    s.propBend.fill(0); s.propCrumple.fill(0); s.propBladesMissing.fill(0);
    s.propChunkLoss.fill(0); s.armDelamination.fill(0); s.propBound.fill(false);
    s.lensCrackSeverity = 0; s.lensCrackUvX = 0.5; s.lensCrackUvY = 0.5;
    s.lensCrackPattern = 0; s.cameraDefocus = 0;
  }

  setTerrain(settings: TerrainSettings | TerrainField): void {
    this.terrain = settings instanceof TerrainField ? settings : new TerrainField(settings);
  }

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
    const policy = this.damagePolicy;
    if (!policy.enabled || policy.severityScale <= 0) return;
    const delaminationExcess = equivalentDeltaSpeed - p.armDelaminationThreshold * policy.thresholdScale;
    if (delaminationExcess > 0) {
      this.s.armDelamination[nearest] = Math.min(
        1,
        this.s.armDelamination[nearest] + delaminationExcess * p.armDelaminationGain * policy.severityScale,
      );
    }
    // A prop strike is phase-dependent: the disk can pass the obstacle while
    // the blades miss it. This deterministic azimuth test is the physical
    // source of "chance" and preserves replay determinism.
    const relX = contactBody[0] - this.motorArm[nearest][0];
    const relY = contactBody[1] - this.motorArm[nearest][1];
    const contactAngle = Math.atan2(relY, relX);
    const bladeAlignment = Math.abs(Math.cos(
      p.propBladeCount * (this.propAzimuth[nearest] - contactAngle),
    ));
    const excess = equivalentDeltaSpeed * bladeAlignment - p.propBendThreshold * policy.thresholdScale;
    if (excess <= 0) return;

    const impulseMag = Math.hypot(impulseBody[0], impulseBody[1], impulseBody[2]);
    // Force from below bends upward; force from above bends down toward the
    // arm. Side strikes twist either way according to the exposed blade.
    let direction: number;
    if (Math.abs(impulseBody[2]) > impulseMag * 0.3) {
      direction = impulseBody[2] < 0 ? 1 : -1;
    } else {
      direction = Math.sin(this.propAzimuth[nearest] - contactAngle) >= 0 ? 1 : -1;
    }
    const exposedSeverity = equivalentDeltaSpeed * bladeAlignment;
    const breakThreshold = p.propBladeBreakThreshold * policy.thresholdScale;
    const crumpleThreshold = p.propCrumpleThreshold * policy.thresholdScale;
    if (p.propBrittleness > 0 && exposedSeverity >= breakThreshold) {
      const fractureExcess = exposedSeverity - breakThreshold;
      const chunk = Math.min(0.95, (0.22 + fractureExcess * p.propChunkLossGain) * policy.severityScale);
      this.s.propChunkLoss[nearest] = Math.min(0.95, this.s.propChunkLoss[nearest] + chunk);
      // Brittle blades retain very little permanent flex after the impacted
      // material separates; the lost area is the lasting failure mode.
      this.s.propBend[nearest] *= 1 - p.propBrittleness;
      this.s.propCrumple[nearest] *= 1 - p.propBrittleness;
      return;
    }
    const delta = Math.min(excess * p.propBendGain * policy.severityScale, 0.7) * direction;
    this.s.propBend[nearest] = Math.max(-1, Math.min(1, this.s.propBend[nearest] + delta));
    this.s.propBound[nearest] = this.s.propBend[nearest] <= -p.propBindBend;
    if (exposedSeverity >= breakThreshold / Math.max(policy.severityScale, 0.08) && bladeAlignment > 0.82) {
      this.s.propBladesMissing[nearest] = Math.min(
        this.s.propBladesMissing[nearest] + 1,
        p.propBladeCount - 1,
      );
      this.s.propBend[nearest] *= 0.5;
    } else if (exposedSeverity >= crumpleThreshold) {
      this.s.propCrumple[nearest] = Math.min(
        1,
        this.s.propCrumple[nearest]
          + ((exposedSeverity - crumpleThreshold) * 0.16 + 0.25) * policy.severityScale,
      );
    }
  }

  /** Paper-equivalent classical reset (Gaucher & Zhang Eq. 2-3): contact
   * velocity includes ω×r; normal/tangent impulses use directional effective
   * mass; one impulse updates both linear and angular momentum. */
  private applyContactImpulse(
    contactBody: Vec3,
    normalWorld: Vec3,
    restitution: number,
    friction: number,
    strength = 1,
    disturbProp = false,
    opticalChanceScale = 0,
  ): number {
    const p = this.p;
    const s = this.s;
    qRotateInv(this.contactNormalBody, s.quat, normalWorld);
    qRotateInv(this.contactVelocityBody, s.quat, s.velocity);
    vCross(this.contactCrossBody, s.omega, contactBody);
    vAdd(this.contactVelocityBody, this.contactVelocityBody, this.contactCrossBody);
    const vn = vDot(this.contactVelocityBody, this.contactNormalBody);
    if (vn >= 0) return 0;

    vCross(this.contactCrossBody, contactBody, this.contactNormalBody);
    const normalInvMass = 1 / p.mass
      + this.contactCrossBody[0] ** 2 / p.inertia[0]
      + this.contactCrossBody[1] ** 2 / p.inertia[1]
      + this.contactCrossBody[2] ** 2 / p.inertia[2];
    const jn = -(1 + restitution) * vn / normalInvMass;

    // Tangent direction opposes the pre-impact contact-point slip velocity.
    this.contactTangentBody[0] = this.contactVelocityBody[0] - vn * this.contactNormalBody[0];
    this.contactTangentBody[1] = this.contactVelocityBody[1] - vn * this.contactNormalBody[1];
    this.contactTangentBody[2] = this.contactVelocityBody[2] - vn * this.contactNormalBody[2];
    const vt = Math.hypot(
      this.contactTangentBody[0],
      this.contactTangentBody[1],
      this.contactTangentBody[2],
    );
    let jt = 0;
    if (vt > 1e-9 && friction > 0) {
      vScale(this.contactTangentBody, this.contactTangentBody, -1 / vt);
      vCross(this.contactCrossBody, contactBody, this.contactTangentBody);
      const tangentInvMass = 1 / p.mass
        + this.contactCrossBody[0] ** 2 / p.inertia[0]
        + this.contactCrossBody[1] ** 2 / p.inertia[1]
        + this.contactCrossBody[2] ** 2 / p.inertia[2];
      jt = Math.min(vt / tangentInvMass, friction * jn);
    }

    this.groundImpulseBody[0] = strength * (
      jn * this.contactNormalBody[0] + jt * this.contactTangentBody[0]
    );
    this.groundImpulseBody[1] = strength * (
      jn * this.contactNormalBody[1] + jt * this.contactTangentBody[1]
    );
    this.groundImpulseBody[2] = strength * (
      jn * this.contactNormalBody[2] + jt * this.contactTangentBody[2]
    );

    qRotate(this.contactImpulseWorld, s.quat, this.groundImpulseBody);
    vAddScaled(s.velocity, s.velocity, this.contactImpulseWorld, 1 / p.mass);
    vCross(this.contactCrossBody, contactBody, this.groundImpulseBody);
    s.omega[0] += this.contactCrossBody[0] / p.inertia[0];
    s.omega[1] += this.contactCrossBody[1] / p.inertia[1];
    s.omega[2] += this.contactCrossBody[2] / p.inertia[2];
    if (this.cameraDamageCooldownRemaining <= 0) {
      const optical = applyCameraImpact(
        s, p, this.damagePolicy, contactBody, this.groundImpulseBody,
        this.impactDamageSequence + 1, opticalChanceScale,
      );
      if (optical.attempted) {
        this.impactDamageSequence++;
        this.cameraDamageCooldownRemaining = p.cameraDamageCooldown;
      }
    }
    if (disturbProp) this.disturbNearestProp(contactBody, this.groundImpulseBody);
    return strength * jn;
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
      propBend: new Float64Array(MOTOR_COUNT),
      propBound: [false, false, false, false],
      propBladesMissing: new Uint8Array(MOTOR_COUNT),
      propChunkLoss: new Float64Array(MOTOR_COUNT),
      propCrumple: new Float64Array(MOTOR_COUNT),
      armDelamination: new Float64Array(MOTOR_COUNT),
      lensCrackSeverity: 0,
      lensCrackUvX: 0.5,
      lensCrackUvY: 0.5,
      lensCrackPattern: 0,
      cameraDefocus: 0,
      grassSnagged: [false, false, false, false],
      batterySoC: 1.0,
      batteryVrc1: 0,
      batteryVrc2: 0,
      batteryVterm: 0,
      batteryCurrent: 0,
      batteryCurrentLp: 0,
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

  setWindSettings(settings: WindSettings): void { this.windField = new WindField(settings); }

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
    const groundHeight = this.terrain.heightAtWorld(0, 0);
    const restingSupport = this.p.groundHalfExtents[2] + this.p.collisionCenterOffsetBody[2];
    vSet(this.s.position, 0, 0, -groundHeight - Math.max(heightAboveGround, restingSupport));
    vZero(this.s.velocity);
    qSet(this.s.quat, 1, 0, 0, 0);
    vZero(this.s.omega);
    this.s.motorOmega.fill(0);
    this.s.motorAlive = [true, true, true, true];
    this.s.propBend.fill(0);
    this.s.propBound = [false, false, false, false];
    this.s.propBladesMissing.fill(0);
    this.s.propChunkLoss.fill(0);
    this.s.propCrumple.fill(0);
    this.s.armDelamination.fill(0);
    this.s.lensCrackSeverity = 0;
    this.s.lensCrackUvX = 0.5;
    this.s.lensCrackUvY = 0.5;
    this.s.lensCrackPattern = 0;
    this.s.cameraDefocus = 0;
    this.impactDamageSequence = 0;
    this.cameraDamageCooldownRemaining = 0;
    this.propAzimuth.fill(0);
    this.s.grassSnagged = [false, false, false, false];
    this.grassClearTime.fill(0);
    this.grassCleared.fill(false);
    this.s.crashed = false;
    this.windTimeS = 0;
    this.groundContactActive = false;
    this.groundSkimTravel = 0;
    this.groundCatchCooldownRemaining = 0;
    this.resetBatteryState();
  }

  private resetBatteryState(): void {
    const s = this.s;
    s.batterySoC = this.batteryMode === 'lap-two' ? LAP_TWO_BATTERY_SOC : 1;
    s.batteryVrc1 = 0;
    s.batteryVrc2 = 0;
    s.batteryCurrent = 0;
    s.batteryCurrentLp = 0;
    s.mahDrawn = 0;
    s.batteryVterm = this.batteryMode === 'ideal'
      ? this.p.cellVoltageFull * this.p.batteryCells
      : this.openCircuitVoltage();
  }

  /** Clean level practice spawn at an authored NED location and heading. */
  resetAt(north: number, east: number, yaw: number, heightAboveGround = 0.05): void {
    this.reset(heightAboveGround);
    this.s.position[0] = north;
    this.s.position[1] = east;
    const groundHeight = this.terrain.heightAtWorld(east, -north);
    const restingSupport = this.p.groundHalfExtents[2] + this.p.collisionCenterOffsetBody[2];
    this.s.position[2] = -groundHeight - Math.max(heightAboveGround, restingSupport);
    qSet(this.s.quat, Math.cos(yaw / 2), 0, 0, Math.sin(yaw / 2));
  }

  /**
   * Per-cell resting OCV vs SoC, normalized 0..1 between cellVoltageEmpty
   * and cellVoltageFull. Shape from published LiPo resting-voltage charts:
   * steep at the very top, flat ~3.75-3.85 V through the middle, knee near
   * 15-20%, cliff below. Anchors: 3.30 V empty, 4.20 V full.
   */
  private static readonly OCV_SOC = [0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
  private static readonly OCV_NORM = [
    0, 0.211, 0.333, 0.389, 0.433, 0.478, 0.511, 0.544, 0.589, 0.644, 0.711, 0.833, 1,
  ]; // = (V − 3.30) / 0.90 for V = 3.30 3.49 3.60 3.65 3.69 3.73 3.76 3.79 3.83 3.88 3.94 4.05 4.20

  private ocvNorm(soc: number): number {
    const S = QuadDynamics.OCV_SOC;
    const N = QuadDynamics.OCV_NORM;
    if (soc <= 0) return 0;
    if (soc >= 1) return 1;
    let i = 1;
    while (S[i] < soc) i++;
    const f = (soc - S[i - 1]) / (S[i] - S[i - 1]);
    return N[i - 1] + f * (N[i] - N[i - 1]);
  }

  // Over-discharge region: SoC 0 is the 3.30 V/cell resting knee, not a wall.
  // Real cells keep delivering a few percent past it while the voltage
  // collapses toward chemistry-damage territory; without this the sim finds
  // a stable low-voltage plateau and flies forever. The pack is fully dead
  // (and would be permanently damaged) at OVERDISCHARGE_SOC.
  private static readonly OVERDISCHARGE_SOC = -0.05;
  private static readonly CELL_DEAD_V = 1.9;

  private openCircuitVoltage(): number {
    const p = this.p;
    const soc = this.s.batterySoC;
    let perCell: number;
    if (soc < 0) {
      // past empty: plunge from the resting knee toward dead
      const depth = Math.min(soc / QuadDynamics.OVERDISCHARGE_SOC, 1);
      perCell = p.cellVoltageEmpty
        - (p.cellVoltageEmpty - QuadDynamics.CELL_DEAD_V) * depth;
    } else {
      perCell = p.cellVoltageEmpty
        + (p.cellVoltageFull - p.cellVoltageEmpty) * this.ocvNorm(soc);
    }
    return perCell * p.batteryCells;
  }

  /** Cell resistance multiplier: climbs below the low-SoC knee (tired pack),
   *  and runs away through over-discharge — a dying cell cannot source amps,
   *  which is what finally puts the quad on the ground rather than letting an
   *  overpowered build hover forever on a destroyed pack. */
  private socResistanceScale(): number {
    const p = this.p;
    const knee = Math.max(p.lowSocKnee, 1e-3);
    const depth = Math.min(Math.max((knee - this.s.batterySoC) / knee, 0), 1.5);
    const scale = 1 + (p.lowSocRScale - 1) * Math.pow(depth, 1.5);
    if (this.s.batterySoC >= 0) return scale;
    const over = Math.min(this.s.batterySoC / QuadDynamics.OVERDISCHARGE_SOC, 1);
    return scale * (1 + 5 * over);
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
    this.phaseCurrentA.fill(0);
    this.phaseCurrentClamped.fill(0);
    this.propwashTorqueNm.fill(0);
    this.propwashThrustN = 0;
    this.groundCatchCooldownRemaining = Math.max(0, this.groundCatchCooldownRemaining - dt);
    this.cameraDamageCooldownRemaining = Math.max(0, this.cameraDamageCooldownRemaining - dt);

    // ---- battery terminal voltage from the smoothed pack current ----
    // The ohmic drop uses the ESC-cap/inductance-filtered current, not the
    // raw per-step demand: with a 1-step lag, raw current at the phase clamp
    // forms a non-physical 8 kHz relaxation oscillator (V crashes → current
    // reverses → V recovers → clamp again). Real bulk capacitors buffer
    // exactly this chop.
    const idealBattery = this.batteryMode === 'ideal';
    const infiniteRaceBattery = this.batteryMode === 'lap-two';
    const sagScale = infiniteRaceBattery ? LAP_TWO_SAG_SCALE : 1;
    const vOC = idealBattery
      ? p.cellVoltageFull * p.batteryCells
      : this.openCircuitVoltage();
    const rSoc = this.socResistanceScale();
    const rOhmic = (p.batteryCells * p.cellR0 * rSoc + p.packWiringR) * sagScale;
    let vTerm = idealBattery
      ? vOC
      : vOC - s.batteryCurrentLp * rOhmic - s.batteryVrc1 - s.batteryVrc2;
    if (vTerm < 0.1) vTerm = 0.1;
    s.batteryVterm = vTerm;

    // ---- rotor-normal inflow (body z component of airspeed) ----
    this.windField.velocityAt(s.position, this.windTimeS, this.windVelocityNed);
    vSet(
      this.tmp,
      s.velocity[0] - this.windVelocityNed[0],
      s.velocity[1] - this.windVelocityNed[1],
      s.velocity[2] - this.windVelocityNed[2],
    );
    qRotateInv(this.vBody, s.quat, this.tmp);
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
    vZero(this.propDamageForceBody);

    // ground effect multiplier (single knob applied to all rotors)
    let geMult = 1.0;
    if (p.groundEffectEnabled) {
      const groundHeight = this.terrain.heightAtWorld(s.position[1], -s.position[0]);
      const z = Math.max(-s.position[2] - groundHeight, 0.3 * p.propRadius); // AGL, clamped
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
      const worldX = this.motorWorld[i][1], worldZ = -this.motorWorld[i][0];
      const terrainHeight = this.terrain.heightAtWorld(worldX, worldZ);
      const grassHeight = tallGrassHeightAtThree(worldX, worldZ);
      const inTallGrass = grassHeight > 0.18 && -this.motorWorld[i][2] - terrainHeight < grassHeight;
      if (!inTallGrass) this.grassCleared[i] = false;

      const alive = s.motorAlive[i];
      const rawRequestedU = alive ? Math.min(Math.max(motorCmd[i] ?? 0, 0), 1) : 0;
      // Betaflight crash-flip output represents a deliberately limited,
      // reversed motor drive. Treating it as ordinary full forward thrust made
      // tiny turtle-mode stick movements launch and violently spin the quad.
      // Twenty percent electrical command gives useful ground leverage while
      // its roughly quadratic thrust response keeps the maneuver controllable.
      const requestedU = crashFlipActive ? rawRequestedU * 0.2 : rawRequestedU;
      const rotorDirection = MOTOR_SPIN[i] * (crashFlipActive ? -1 : 1);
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
      const u = s.grassSnagged[i] || s.propBound[i] ? 0 : requestedU;
      if (s.propBound[i]) {
        s.motorOmega[i] = 0;
        this.out.thrust[i] = 0;
        continue;
      }
      if (s.grassSnagged[i]) {
        s.motorOmega[i] = 0;
        this.out.thrust[i] = 0;
        continue;
      }

      // electrical torque with phase-current clamp (accel AND braking)
      let current = (vTerm * u - omega / kv) / p.motorResistance;
      const rawCurrent = current;
      if (current > p.maxPhaseCurrent) current = p.maxPhaseCurrent;
      if (current < -p.maxPhaseCurrent) current = -p.maxPhaseCurrent;
      this.phaseCurrentA[i] = current;
      this.phaseCurrentClamped[i] = Math.abs(rawCurrent) > p.maxPhaseCurrent ? 1 : 0;
      const tauElec = kt * current;

      // Aero load torque + one-sided inflow correction. Climb/forward axial
      // inflow unloads the prop. Descent inflow is handled by VRS/propwash;
      // allowing the linear term to add thrust there creates a false cushion.
      const bend = s.propBend[i];
      const bendMagnitude = Math.abs(bend);
      const missingFraction = (s.propBladesMissing[i] + s.propChunkLoss[i]) / p.propBladeCount;
      const crumple = s.propCrumple[i];
      const delamination = s.armDelamination[i];
      const damageSeverity = bendMagnitude + s.propBladesMissing[i] * 1.8
        + s.propChunkLoss[i] * 1.6 + crumple * 1.15;
      const downwardBend = Math.max(-bend, 0);
      const armStrike = Math.max(
        (downwardBend - p.propArmStrikeBend) / Math.max(p.propBindBend - p.propArmStrikeBend, 1e-6),
        0,
      );
      const bladePulse = 0.5 + 0.5 * Math.max(
        Math.cos(p.propBladeCount * this.propAzimuth[i]),
        0,
      );
      // Bent blades cost aerodynamic efficiency; downward bends additionally
      // strike the arm at blade-pass frequency and impose a pulsed motor load.
      const q = p.cQ * omega * omega * (1 + 5 * armStrike * bladePulse);
      let thrust = p.cT * omega * omega - p.cV * omega * Math.max(vAxial, 0);
      if (thrust < 0) thrust = 0;
      thrust *= Math.max(1 - p.propThrustLossMax * bendMagnitude, 0);
      thrust *= Math.max(1 - missingFraction, 0);
      thrust *= Math.max(1 - 0.6 * crumple, 0);
      // A delaminated arm is no longer a rigid motor mount: part of commanded
      // thrust is spent flexing it and the effective disk angle/load breathes
      // at rotor phase. This couples visible shake to real lost authority.
      thrust *= Math.max(1 - delamination * (
        0.18 + 0.10 * Math.sin(this.propAzimuth[i] + i * 0.7)
      ), 0);
      thrust *= Math.max(1 - 0.16 * bendMagnitude * Math.sin(
        p.propBladeCount * this.propAzimuth[i],
      ), 0);
      thrust *= geMult;
      if (crashFlipActive) thrust = -thrust;
      this.out.thrust[i] = thrust;

      // spool integration
      const domega = (tauElec - q) / p.rotorInertia;
      let newOmega = omega + domega * dt;
      if (newOmega < 0) newOmega = 0;
      s.motorOmega[i] = newOmega;
      this.propAzimuth[i] += newOmega * dt * rotorDirection;
      if (Math.abs(this.propAzimuth[i]) > 1e6) this.propAzimuth[i] %= 2 * Math.PI;
      const arm = this.motorArm[i];

      if (delamination > 0 && thrust !== 0) {
        const mountWobble = delamination * (0.018 + 0.026 * Math.min(damageSeverity, 2));
        const flexX = thrust * mountWobble * Math.cos(this.propAzimuth[i] + i * 0.4);
        const flexY = thrust * mountWobble * Math.sin(this.propAzimuth[i] + i * 0.4);
        this.propDamageForceBody[0] += flexX;
        this.propDamageForceBody[1] += flexY;
        tauZ += arm[0] * flexY - arm[1] * flexX;
      }

      // A damaged rotating mass physically shakes the frame; this cannot be
      // removed by gyro filtering. Use rotor inertia/radius as an equivalent
      // mass-radius term, then apply a small transmission factor representing
      // blade flex, motor bearings, and frame compliance. Force rotates at
      // mechanical RPM and grows with omega².
      if (damageSeverity > 0) {
        const imbalanceForce = p.propImbalanceForceScale
          * (p.rotorInertia / Math.max(p.propRadius, 1e-4))
          * omega * omega * damageSeverity;
        const fx = imbalanceForce * Math.cos(this.propAzimuth[i]);
        const fy = imbalanceForce * Math.sin(this.propAzimuth[i]);
        this.propDamageForceBody[0] += fx;
        this.propDamageForceBody[1] += fy;
        // In-plane force at the motor arm creates a real yaw shake. A smaller
        // out-of-plane rocking couple represents a warped blade disk.
        tauZ += arm[0] * fy - arm[1] * fx;
        const rocking = imbalanceForce * p.propRadius * 0.12;
        tauX += rocking * Math.sin(this.propAzimuth[i] + 0.4);
        tauY += rocking * Math.cos(this.propAzimuth[i] - 0.3);
      }

      // electrical power draw (only positive draw counted into the pack;
      // regen braking exists but the pack sees ~none of it net of losses)
      const pElec = vTerm * u * current;
      if (pElec > 0 && vTerm > 0.1) packCurrent += pElec / vTerm;

      // forces/torques on the frame: τ = r × F with F = (0,0,-thrust) body.
      // τx = ry·Fz = -arm_y·thrust  (left motors arm_y<0: boost → +roll ✓)
      // τy = -rx·Fz = +arm_x·thrust (rear motors arm_x<0: boost → nose-down ✓)
      thrustTotalBody += thrust;
      tauX += -arm[1] * thrust;
      tauY += arm[0] * thrust;
      // reaction torque: prop spinning +z (CW from top) torques the frame -z
      tauZ += -rotorDirection * q;
      // yaw reaction from rotor spool-up/down (I dΩ/dt)
      tauZ += -rotorDirection * p.rotorInertia * domega;
    }

    // gyroscopic torque from spinning rotors: τ = -ω × H, H = Σ I_r Ω_i dir_i ẑ
    let hz = 0;
    for (let i = 0; i < MOTOR_COUNT; i++) {
      hz += p.rotorInertia * s.motorOmega[i] * MOTOR_SPIN[i] * (crashFlipActive ? -1 : 1);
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
        this.propwashTorqueNm[0] = nRoll * tauAmp;
        this.propwashTorqueNm[1] = nPitch * tauAmp;
        tauX += this.propwashTorqueNm[0];
        tauY += this.propwashTorqueNm[1];
        const fAmp = p.propwashGain * mg * envelope * 10;
        this.fWorldPropwashZ = nThrust * fAmp;
        this.propwashThrustN = this.fWorldPropwashZ;
      } else {
        this.fWorldPropwashZ = 0;
      }
    }

    // ---- battery integration ----
    s.batteryCurrent = packCurrent;
    // ESC bulk caps + pack/wiring inductance smooth the chopped demand
    // before the cells see it (~2 ms).
    s.batteryCurrentLp += ((packCurrent - s.batteryCurrentLp) / 0.002) * dt;
    // Polarization branches relax toward I·R with their own time constants:
    // V' = (I·R − V)/τ. Sub-second blips barely charge them; sustained amp
    // load droops progressively and recovers only partially on release.
    if (idealBattery) {
      s.batteryVrc1 = 0;
      s.batteryVrc2 = 0;
      s.batterySoC = 1;
    } else {
      const r1 = p.batteryCells * p.cellR1 * rSoc * sagScale;
      const r2 = p.batteryCells * p.cellR2 * rSoc * sagScale;
      s.batteryVrc1 += ((s.batteryCurrentLp * r1 - s.batteryVrc1) / p.batteryTau1S) * dt;
      s.batteryVrc2 += ((s.batteryCurrentLp * r2 - s.batteryVrc2) / p.batteryTau2S) * dt;
      if (infiniteRaceBattery) {
        s.batterySoC = LAP_TWO_BATTERY_SOC;
      } else {
        s.batterySoC -= (packCurrent / (3600 * p.batteryCapacityAh)) * dt;
        // no wall at "empty": the pack over-discharges through the collapse
        // region until fully dead (see OVERDISCHARGE_SOC)
        if (s.batterySoC < QuadDynamics.OVERDISCHARGE_SOC) {
          s.batterySoC = QuadDynamics.OVERDISCHARGE_SOC;
        }
      }
    }
    s.mahDrawn += (packCurrent * dt * 1000) / 3600;

    // ---- linear dynamics ----
    // v̇ = g ẑ + (c/m) z_B + rotor drag + body drag   (NED: gravity +z)
    vZero(this.fWorld);
    this.fWorld[2] = p.gravity * p.mass;

    // thrust along -z_body in world (with propwash thrust fluctuation)
    vSet(this.tmp, 0, 0, -thrustTotalBody + this.fWorldPropwashZ);
    qRotate(this.tmp2, s.quat, this.tmp);
    vAdd(this.fWorld, this.fWorld, this.tmp2);

    // Rotating lateral imbalance is a physical frame force, separate from
    // synthetic gyro sensor vibration and therefore visible in the pose.
    qRotate(this.tmp2, s.quat, this.propDamageForceBody);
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
    this.windTimeS += dt;

    // ---- ground plane (z=0) contact, oriented airframe support response ----
    this.out.contact = false;
    const [qw, qx, qy, qz] = s.quat;
    // Down-world row of body→world rotation. Project the body-aligned contact
    // box onto world vertical: banking onto an arm/motor raises the CG.
    const r20 = 2 * (qx * qz - qw * qy);
    const r21 = 2 * (qy * qz + qw * qx);
    const r22 = 1 - 2 * (qx * qx + qy * qy);
    const gh = p.groundHalfExtents;
    const gc = p.collisionCenterOffsetBody;
    const groundSupport = r20 * gc[0] + r21 * gc[1] + r22 * gc[2]
      + Math.abs(r20) * gh[0] + Math.abs(r21) * gh[1] + Math.abs(r22) * gh[2];
    const terrainWorldX = s.position[1], terrainWorldZ = -s.position[0];
    const terrainHeight = this.terrain.heightAtWorld(terrainWorldX, terrainWorldZ);
    const surface = TERRAIN_SURFACE_RESPONSE[this.terrain.settings.theme];
    const [terrainDx, terrainDz] = this.terrain.gradientAtWorld(terrainWorldX, terrainWorldZ);
    vSet(this.groundNormalWorld, terrainDz, -terrainDx, -1);
    vScale(this.groundNormalWorld, this.groundNormalWorld, 1 / Math.hypot(terrainDx, terrainDz, 1));
    const penetratingGround = s.position[2] > -terrainHeight - groundSupport;
    const newGroundContact = penetratingGround && !this.groundContactActive;
    this.groundContactActive = penetratingGround;
    if (!penetratingGround) this.groundSkimTravel = 0;
    if (penetratingGround) {
      this.out.contact = true;
      s.position[2] = -terrainHeight - groundSupport;
      const destructiveGroundSpeed = newGroundContact ? Math.max(s.velocity[2], 0) : 0;
      const destructiveGroundImpulse = newGroundContact
        ? (1 + p.restitution) * destructiveGroundSpeed * p.mass
        : 0;
      const horizontalSpeed = Math.hypot(s.velocity[0], s.velocity[1]);
      if (!newGroundContact && horizontalSpeed > 2) this.groundSkimTravel += horizontalSpeed * dt;
      const roughnessCatch = !newGroundContact
        && this.groundCatchCooldownRemaining === 0
        && this.groundSkimTravel >= p.groundCatchSpacing * surface.snagSpacingScale;
      const catchEvent = newGroundContact || roughnessCatch;
      if (catchEvent) {
        this.groundSkimTravel = 0;
        this.groundCatchCooldownRemaining = p.groundCatchCooldown;
      }

      vSet(this.tmp2, s.velocity[0], s.velocity[1], 0);
      qRotateInv(this.tmp, s.quat, this.tmp2);
      qRotateInv(this.contactNormalBody, s.quat, this.groundNormalWorld);
      const horizontalBodySpeed = Math.hypot(this.tmp[0], this.tmp[1]);
      // A nearly face-down tumble can put a side of the hull into the ground.
      // Ordinary landings/slopes retain the stable, proven skid contact model.
      if (Math.abs(this.contactNormalBody[0]) > 0.86) {
        this.groundContactBody[0] = -Math.sign(this.contactNormalBody[0]) * gh[0];
        this.groundContactBody[1] = this.groundContactBody[0] > 0
          ? p.cameraOffsetBody[1] - gc[1] : 0;
        this.groundContactBody[2] = this.groundContactBody[0] > 0
          ? p.cameraOffsetBody[2] - gc[2] : 0;
      } else if (Math.abs(this.contactNormalBody[1]) > 0.86) {
        this.groundContactBody[0] = 0;
        this.groundContactBody[1] = -Math.sign(this.contactNormalBody[1]) * gh[1];
        this.groundContactBody[2] = 0;
      } else {
        this.groundContactBody[0] = horizontalBodySpeed > 0.5
          ? gh[0] * this.tmp[0] / horizontalBodySpeed : 0;
        this.groundContactBody[1] = horizontalBodySpeed > 0.5
          ? gh[1] * this.tmp[1] / horizontalBodySpeed : 0;
        this.groundContactBody[2] = -Math.sign(this.contactNormalBody[2] || -1) * gh[2];
      }
      this.groundContactBody[0] += gc[0];
      this.groundContactBody[1] += gc[1];
      this.groundContactBody[2] += gc[2];

      const impulse = this.applyContactImpulse(
        this.groundContactBody,
        this.groundNormalWorld,
        p.restitution * surface.restitutionScale,
        p.friction * surface.frictionScale,
        1,
        false,
        0.12,
      );
      if (catchEvent && horizontalBodySpeed > 0.5) {
        this.contactNormalBody[0] = -this.tmp[0] / horizontalBodySpeed;
        this.contactNormalBody[1] = -this.tmp[1] / horizontalBodySpeed;
        this.contactNormalBody[2] = 0;
        qRotate(this.snagNormalWorld, s.quat, this.contactNormalBody);
        this.applyContactImpulse(
          this.groundContactBody,
          this.snagNormalWorld,
          0,
          0,
          p.groundArmCatchGrip * p.groundArmCatchScale,
          true,
        );
      }
      // Dry contact also has rolling/revolving resistance after translational
      // slip approaches zero. Coulomb point friction alone cannot stop that
      // mode, so apply a rate-independent angular deceleration while grounded.
      const omegaMag = Math.hypot(s.omega[0], s.omega[1], s.omega[2]);
      if (omegaMag > 1e-9) {
        const retained = Math.max(
          0, 1 - p.groundAngularDecel * surface.angularDecelScale * dt / omegaMag,
        );
        vScale(s.omega, s.omega, retained);
      }
      if (impulse > 0 && this.crashEnabled
        && destructiveGroundSpeed > p.propStrikeMinSpeed
        && destructiveGroundImpulse > p.propStrikeImpulse) {
          // prop strike: kill motors on hard impact, flag crash
          for (let i = 0; i < MOTOR_COUNT; i++) {
            s.motorAlive[i] = false;
            s.motorOmega[i] = 0;
          }
          s.crashed = true;
      }
    }

    // ---- course-object contacts (Rapier static world), same impulse style ----
    // Contact normal points from the obstacle toward the quad (NED); the
    // custom ground plane above stays authoritative for z=0.
    const cw = this.collisionWorld;
    if (cw) {
      const nHits = cw.query(s.position, s.quat, p.collisionCenterOffsetBody);
      for (let k = 0; k < nHits; k++) {
        this.out.contact = true;
        const hit = cw.contacts[k];
        const nrm = hit.normal;
        vSet(
          this.tmp2,
          hit.quadPoint[0] - s.position[0],
          hit.quadPoint[1] - s.position[1],
          hit.quadPoint[2] - s.position[2],
        );
        qRotateInv(this.groundContactBody, s.quat, this.tmp2);
        // push the quad out of penetration along the normal
        vAddScaled(s.position, s.position, nrm, hit.depth);
        const impulse = this.applyContactImpulse(
          this.groundContactBody,
          nrm,
          p.restitution,
          p.friction,
          p.courseArmCatchScale,
          true,
          1,
        );
        if (impulse > 0) {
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
