/**
 * Closed-loop lockstep coupling: physics ⇄ Betaflight SITL.
 *
 * Rate architecture (SPEC "Gyro synthesis and rate architecture"):
 *   physics and SITL gyro/PID both run at 8 kHz (125 µs), one rigid-body and
 *   motor integration per real Betaflight tick. Matching rates is enforced.
 *
 * RC frames are delivered at EXACTLY rcFrameIntervalUs of virtual time —
 * rc_smoothing trains on inter-frame consistency (see DECISIONS.md).
 */

import { Betaflight, StateIndex } from '../fc/betaflight';
import { QuadDynamics } from '../physics/quad';
import { PhysicsParams } from '../physics/params';

/** Deterministic PRNG (mulberry32) so vibration noise doesn't break replay. */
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

const DEG2RAD = Math.PI / 180;

export class SimLoop {
  private readonly flightControllers = new Map<string, Betaflight>();
  private activeFlightControllerId: string;
  readonly quad: QuadDynamics;
  private params: PhysicsParams;

  /** Virtual time in µs since loop start. */
  virtualUs = 0;
  private nextRcFrameUs = 0;
  private sitlTicksPerPhysicsStep: number;
  private sitlDtUs: number;
  private physicsDtS: number;
  /** Per-motor mechanical phase accumulators for vibration synthesis, rad. */
  private vibPhase = new Float64Array(4);
  private armResonancePhase = new Float64Array(4);
  private vibRand = mulberry32(0xf19e5);
  /** Reference Ω for amplitude scaling (≈ full-throttle prop speed). */
  private omegaRef = 3000;
  /** Mechanical FPV-camera/frame flex sampled by the renderer, body radians. */
  readonly cameraShakeAngle = new Float64Array(3);
  /** Latest synchronized gyro sensor input and analytic vibration contribution. */
  readonly gyroInput = new Float64Array(3);
  readonly analyticVibration = new Float64Array(3);
  /** Motor spin-plane phase offsets decorrelate the four sources. */
  private static readonly MOTOR_PHASE = [0, 1.1, 2.7, 4.2];
  /**
   * Per-motor per-axis vibration coupling (roll, pitch, yaw). Signs/gains
   * differ per arm as they do through a real frame — without this, four
   * motors at identical hover RPM cancel coherently and no peak survives.
   */
  private static readonly MOTOR_AXIS_GAIN: ReadonlyArray<readonly number[]> = [
    [1.0, 0.8, 0.5], // REAR_R
    [-0.9, 0.85, -0.45], // FRONT_R
    [0.95, -0.75, -0.55], // REAR_L
    [-1.05, -0.9, 0.6], // FRONT_L
  ];

  /** Called after every SITL tick (8 kHz) — spectrum tests, blackbox taps. */
  onSitlTick: (() => void) | null = null;

  /**
   * FC power rail. The 5 V regulator feeding the FC needs headroom above its
   * dropout; as a dying pack collapses toward ~6 V the rail turns marginal
   * and below ~5 V it is gone. Modeled as a deterministic voltage-deficit
   * integral: brief dips may ride through, deep or sustained ones brown the
   * FC out. While unpowered the firmware does not run and the ESCs see no
   * signal (motors cut). When the unloaded pack floats back above recovery,
   * the REAL firmware cold-boots — gyro cal, arming latches, the lot.
   */
  fcPowered = true;
  private brownoutIntegralVs = 0;
  private static readonly BROWNOUT_RISK_V = 6.0;
  private static readonly BROWNOUT_TRIP_VS = 0.02; // 5.0 V trips in ~20 ms
  private static readonly BROWNOUT_RECOVER_V = 6.5;
  private static readonly MOTORS_OFF = new Float32Array(8);

  constructor(bf: Betaflight, params: PhysicsParams, flightControllerId = 'default') {
    this.flightControllers.set(flightControllerId, bf);
    this.activeFlightControllerId = flightControllerId;
    this.params = params;
    this.quad = new QuadDynamics(params);
    this.sitlDtUs = Math.round(1e6 / params.sitlRateHz);
    this.physicsDtS = 1 / params.physicsRateHz;
    this.sitlTicksPerPhysicsStep = Math.round(params.sitlRateHz / params.physicsRateHz);
    this.applyParams(params);
  }

  get bf(): Betaflight {
    const active = this.flightControllers.get(this.activeFlightControllerId);
    if (!active) throw new Error(`active flight controller missing: ${this.activeFlightControllerId}`);
    return active;
  }

  get flightControllerCount(): number { return this.flightControllers.size; }

  addFlightController(id: string, bf: Betaflight): void {
    if (this.flightControllers.has(id)) throw new Error(`duplicate flight controller: ${id}`);
    bf.rc.set(this.bf.rc);
    bf.state.set(this.bf.state);
    this.flightControllers.set(id, bf);
  }

  hasFlightController(id: string): boolean { return this.flightControllers.has(id); }

  activateFlightController(id: string): boolean {
    if (!this.flightControllers.has(id)) return false;
    this.activeFlightControllerId = id;
    return true;
  }

  applyParams(params: PhysicsParams): void {
    if (params.physicsRateHz !== params.sitlRateHz) {
      throw new Error(
        `physicsRateHz (${params.physicsRateHz}) must match sitlRateHz (${params.sitlRateHz})`,
      );
    }
    this.params = params;
    this.quad.applyParams(params);
    this.sitlDtUs = Math.round(1e6 / params.sitlRateHz);
    this.physicsDtS = 1 / params.physicsRateHz;
    this.sitlTicksPerPhysicsStep = Math.round(params.sitlRateHz / params.physicsRateHz);
    const hoverOmega = Math.sqrt((params.mass * params.gravity) / 4 / params.cT);
    this.omegaRef = hoverOmega * 2.2; // ≈ full-send prop speed
  }

  /** Swap physical airframes without teleporting or resetting flight state. */
  applyAircraftParams(params: PhysicsParams): void {
    const previous = this.params;
    const previousHoverOmega = Math.sqrt((previous.mass * previous.gravity) / 4 / previous.cT);
    const nextHoverOmega = Math.sqrt((params.mass * params.gravity) / 4 / params.cT);
    const motorScale = nextHoverOmega / Math.max(previousHoverOmega, 1e-6);
    const voltageScale = (params.batteryCells * params.cellVoltageFull)
      / Math.max(previous.batteryCells * previous.cellVoltageFull, 1e-6);
    for (let motor = 0; motor < 4; motor++) this.quad.s.motorOmega[motor] *= motorScale;
    this.quad.s.batteryVterm *= voltageScale;
    this.quad.s.batteryVrc1 *= voltageScale;
    this.quad.s.batteryVrc2 *= voltageScale;
    this.applyParams(params);
  }

  /** Write current quad state into the FC state buffer (held between physics steps). */
  private pushStateToFC(bf: Betaflight): void {
    const st = bf.state;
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
    for (const controller of this.flightControllers.values()) this.pushStateToFC(controller);
    const p = this.params;
    const q = this.quad.s;
    const tickDtS = this.sitlDtUs / 1e6;
    const amp1 = p.vibAmp1DegS * DEG2RAD;
    const noiseAmp = p.vibNoiseDegS * DEG2RAD * 1.732; // uniform → RMS match

    for (let t = 0; t < this.sitlTicksPerPhysicsStep; t++) {
      // Gyro vibration synthesized analytically at the SITL tick rate — never
      // sample-and-held from the physics rate (Nyquist rule, SPEC.md). Motor
      // fundamentals live at 300-700 Hz; harmonic 3 reaches ~2 kHz, far above
      // the 1 kHz physics Nyquist but well under the 4 kHz gyro Nyquist.
      let vibRoll = 0;
      let vibPitch = 0;
      let vibYaw = 0;
      this.cameraShakeAngle.fill(0);
      for (let m = 0; m < 4; m++) {
        const omega = q.motorOmega[m];
        this.vibPhase[m] += omega * tickDtS;
        const scale = (omega / this.omegaRef) * (omega / this.omegaRef);
        const base = this.vibPhase[m] + SimLoop.MOTOR_PHASE[m];
        const healthySrc =
          amp1 *
          scale *
          (Math.sin(base) +
            p.vibHarm2Scale * Math.sin(2 * base) +
            p.vibHarm3Scale * Math.sin(3 * base));
        const bend = q.propBend[m];
        const missing = q.propBladesMissing[m];
        const chunkLoss = q.propChunkLoss[m];
        const crumple = q.propCrumple[m];
        const delamination = q.armDelamination[m];
        const damageSeverity = Math.abs(bend) + missing * 1.8 + chunkLoss * 1.6 + crumple * 1.15;
        const damageAmp = amp1 * p.propDamageVibrationGain * damageSeverity * scale;
        // A healthy carbon arm is stiff; delamination lowers its local mode
        // toward the rotor forcing frequency and raises its Q. This produces a
        // narrow, RPM-dependent resonance rather than generic white shake.
        const rotorHz = omega / (2 * Math.PI);
        const armModeHz = 380 - 190 * delamination;
        this.armResonancePhase[m] += 2 * Math.PI * armModeHz * tickDtS;
        const detune = (rotorHz - armModeHz) / 55;
        const armResonance = 1 + delamination * 5 / (1 + detune * detune);
        // Permanent bend has two deterministic spectral signatures:
        //  - mass/aero imbalance at mechanical 1/rev (dominant), and
        //  - blade-pass loading at bladeCount × RPM (smaller).
        // A downward prop beyond arm clearance adds a narrow contact pulse at
        // blade-pass cadence. The half-wave pulse is intentionally rich in
        // harmonics, matching an actual blade/arm tap rather than white noise.
        const imbalance = damageAmp * Math.sin(base + (bend < 0 ? Math.PI / 3 : 0));
        const bladePass = damageAmp * 0.28 * Math.sin(p.propBladeCount * base + 0.7);
        const crumpleRoughness = damageAmp * crumple * (
          0.42 * Math.sin(2 * base + 1.1) + 0.24 * Math.sin(4 * base + 0.2)
        );
        const armPhase = this.armResonancePhase[m];
        const armFlexRate = damageAmp * delamination * armResonance * 0.42 * (
          Math.sin(armPhase + 0.45 * m) + 0.32 * Math.sin(armPhase * 1.08 + 1.1)
        );
        const downwardBend = Math.max(-bend, 0);
        const strikeLevel = Math.max(
          (downwardBend - p.propArmStrikeBend)
            / Math.max(p.propBindBend - p.propArmStrikeBend, 1e-6),
          0,
        );
        const contactPulse = Math.max(Math.cos(p.propBladeCount * base), 0);
        // subtract half-wave mean (1/pi) so contact buzz does not bias gyro DC
        const armStrike = damageAmp * 1.8 * strikeLevel * (contactPulse - 1 / Math.PI);
        const src = healthySrc + imbalance + bladePass + crumpleRoughness + armStrike + armFlexRate;
        const g = SimLoop.MOTOR_AXIS_GAIN[m];
        vibRoll += src * g[0];
        vibPitch += src * g[1];
        vibYaw += src * g[2];
        // The rigid-body solver and gyro path above make Betaflight fly through
        // the disturbance. This separate small angular displacement represents
        // real camera/plate/arm compliance that remains visible at render rate.
        // It is phase/RPM locked and proportional to actual structural damage.
        const flexAmp = DEG2RAD * 0.595 * damageSeverity
          * Math.min(omega / this.omegaRef, 1.4) * armResonance;
        const flex = flexAmp * (
          0.72 * Math.sin(base + 0.25 * m)
          + 0.20 * crumple * Math.sin(2 * base + 0.8)
          + 0.28 * delamination * Math.sin(armPhase + 1.7)
        );
        this.cameraShakeAngle[0] += flex * g[0];
        this.cameraShakeAngle[1] += flex * g[1];
        this.cameraShakeAngle[2] += flex * g[2] * 0.55;
        // fold phase to keep precision over long sessions
        if (this.vibPhase[m] > 1e6) this.vibPhase[m] -= 1e6 - (1e6 % (2 * Math.PI));
      }
      const gyroRoll = q.omega[0] + vibRoll + (this.vibRand() * 2 - 1) * noiseAmp;
      const gyroPitch = q.omega[1] + vibPitch + (this.vibRand() * 2 - 1) * noiseAmp;
      const gyroYaw = q.omega[2] + vibYaw + (this.vibRand() * 2 - 1) * noiseAmp;
      this.gyroInput[0] = gyroRoll;
      this.gyroInput[1] = gyroPitch;
      this.gyroInput[2] = gyroYaw;
      this.analyticVibration[0] = vibRoll;
      this.analyticVibration[1] = vibPitch;
      this.analyticVibration[2] = vibYaw;
      for (const controller of this.flightControllers.values()) {
        controller.state[StateIndex.GYRO_ROLL] = gyroRoll;
        controller.state[StateIndex.GYRO_PITCH] = gyroPitch;
        controller.state[StateIndex.GYRO_YAW] = gyroYaw;
      }

      // ---- FC power rail vs collapsing pack ----
      if (this.fcPowered) {
        const deficit = SimLoop.BROWNOUT_RISK_V - q.batteryVterm;
        if (deficit > 0) {
          this.brownoutIntegralVs += deficit * tickDtS;
          if (this.brownoutIntegralVs >= SimLoop.BROWNOUT_TRIP_VS) {
            this.fcPowered = false; // FC just lost its rail
          }
        } else if (this.brownoutIntegralVs > 0) {
          this.brownoutIntegralVs = Math.max(0, this.brownoutIntegralVs - 0.05 * tickDtS);
        }
      } else if (q.batteryVterm >= SimLoop.BROWNOUT_RECOVER_V) {
        for (const controller of this.flightControllers.values()) controller.powerCycle();
        this.fcPowered = true;
        this.brownoutIntegralVs = 0;
      }

      if (this.fcPowered) {
        for (const controller of this.flightControllers.values()) {
          // Every native controller sees the same aircraft state continuously,
          // keeping filters, PID integrators, arming and RC smoothing warm.
          for (let m = 0; m < 4; m++) {
            controller.setMotorRpm(m, (q.motorOmega[m] * 60) / (2 * Math.PI));
          }
          controller.setBattery(q.batteryVterm, q.batteryCurrentLp);
        }

        if (this.virtualUs >= this.nextRcFrameUs) {
          for (const controller of this.flightControllers.values()) controller.rcFrame();
          this.nextRcFrameUs += this.params.rcFrameIntervalUs;
        }
        for (const controller of this.flightControllers.values()) controller.step(this.sitlDtUs);
      } else if (this.virtualUs >= this.nextRcFrameUs) {
        this.nextRcFrameUs += this.params.rcFrameIntervalUs; // keep cadence
      }
      this.virtualUs += this.sitlDtUs;
      this.onSitlTick?.();
    }
    this.quad.step(
      this.fcPowered ? this.bf.motors : SimLoop.MOTORS_OFF,
      this.physicsDtS,
      this.fcPowered && this.bf.crashFlipActive,
    );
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
    for (const controller of this.flightControllers.values()) {
      controller.rc[0] = roll;
      controller.rc[1] = pitch;
      controller.rc[2] = throttle;
      controller.rc[3] = yaw;
      controller.rc[4] = aux1;
      for (let i = 5; i < 16; i++) controller.rc[i] = 1000;
    }
    // NOTE: no rcFrame() here — frames are delivered on the periodic
    // virtual-time schedule inside stepPhysics() to keep rc_smoothing sane.
  }

  setRCChannels(channels: ArrayLike<number>): void {
    for (const controller of this.flightControllers.values()) {
      for (let i = 0; i < controller.rc.length; i++) {
        const value = channels[i];
        controller.rc[i] = value >= 900 && value <= 2100 ? value : 1000;
      }
    }
  }
}
