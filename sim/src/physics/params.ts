/**
 * All physics tunables in one typed, serializable object (SPEC "Agent tuning
 * bridge"). This object IS the schema of tuning/params.json; the debug panel
 * and the file-watch hot-apply path both mutate an instance of it.
 *
 * Units are SI unless the name says otherwise. Feel-language mapping for
 * every knob lives in tuning/README.md (maintained as knobs are added).
 */

export interface PhysicsParams {
  /** Physics integration rate, Hz (body integration). */
  physicsRateHz: number;
  /** SITL scheduler tick rate, Hz (gyro/PID virtual rate). */
  sitlRateHz: number;
  /** RC frame interval fed to the FC, µs of virtual time (must be regular). */
  rcFrameIntervalUs: number;

  mass: number; // kg
  inertia: [number, number, number]; // Ixx, Iyy, Izz kg·m²
  armLength: number; // m, motor to CG

  // rotor aero
  cT: number; // N/(rad/s)²
  cQ: number; // N·m/(rad/s)²
  cV: number; // inflow correction, N/(rad/s)/(m/s): T = cT Ω² − cV Ω v_axial
  propRadius: number; // m

  // motor electrical (per motor)
  motorKvRpmPerVolt: number;
  motorResistance: number; // Ω phase-to-phase equivalent
  rotorInertia: number; // kg·m², prop + bell
  maxPhaseCurrent: number; // A, clamps accel AND braking torque

  // battery (1-RC Thevenin)
  batteryCells: number;
  batteryCapacityAh: number;
  batteryR0: number; // Ω, total pack ohmic (cells + wiring + ESC path)
  batteryR1: number; // Ω, RC branch
  batteryC1: number; // F, RC branch
  cellVoltageFull: number; // V, OCV at SoC 1
  cellVoltageEmpty: number; // V, OCV at SoC 0

  // drag
  rotorDragCoeff: [number, number, number]; // mass-normalized 1/s (dx, dy, dz)
  bodyDragCdA: [number, number, number]; // m² per body axis (quadratic)

  // aero moments (lumped)
  aeroMomentCoeff: [number, number, number]; // A·Rᵀv coefficients (N·m per m/s), forward-flight pitch-up lives here
  rateDamping: [number, number, number]; // B·ω (N·m per rad/s)

  // ground effect
  groundEffectMaxRatio: number; // clamp on thrust multiplier
  groundEffectEnabled: boolean;

  // propwash / VRS (SPEC: one threshold, one gain, one bandwidth)
  propwashOnset: number; // V_d/v_h ratio where disturbance starts
  propwashGain: number; // max disturbance as fraction of hover thrust
  propwashBandLowHz: number; // bandpass low edge
  propwashBandHighHz: number; // bandpass high edge

  // gyro vibration synthesis (evaluated analytically at the SITL tick rate)
  vibAmp1DegS: number; // 1st harmonic amplitude per motor at reference RPM, deg/s
  vibHarm2Scale: number; // 2nd harmonic relative amplitude
  vibHarm3Scale: number; // 3rd harmonic relative amplitude
  vibNoiseDegS: number; // white noise floor RMS, deg/s

  // environment
  gravity: number; // m/s²
  airDensity: number; // kg/m³

  // collision
  restitution: number;
  friction: number;
  propStrikeImpulse: number; // N·s per-contact impulse above which a motor is killed
}

export const defaultParams: PhysicsParams = {
  physicsRateHz: 2000,
  sitlRateHz: 8000,
  rcFrameIntervalUs: 20000, // 50 Hz "radio"

  // Reference airframe (5" racer, NeuroBEM-derived; SPEC table)
  mass: 0.772,
  inertia: [0.0025, 0.0021, 0.0043],
  armLength: 0.118,

  // cT reduced from the NeuroBEM 1.563e-6 so hover duty lands in the SPEC's
  // 28-35%% throttle feel band on 6S/1750KV (see DECISIONS.md); cQ keeps the
  // same torque/thrust ratio (~0.0122 m).
  cT: 9.7e-7,
  cQ: 1.18e-8,
  // seed: cV = cT·Ω_hover/v_pitch; tuned so thrust ≈ 0 near prop pitch speed
  cV: 4.5e-5,
  propRadius: 0.0635,

  motorKvRpmPerVolt: 1750,
  motorResistance: 0.06,
  rotorInertia: 2.5e-6, // raised from 1.2e-6: spool tau must land in the 15-50ms band
  maxPhaseCurrent: 60,

  batteryCells: 6,
  batteryCapacityAh: 1.3,
  batteryR0: 0.035,
  batteryR1: 0.01,
  batteryC1: 1.0,
  cellVoltageFull: 4.2,
  cellVoltageEmpty: 3.5,

  rotorDragCoeff: [0.3, 0.3, 0.15],
  // CdA_z tuned for motors-off terminal ~45 m/s (162 km/h): the SPEC's 0.045
  // starting value caps terminal at ~60 km/h, inconsistent with its own
  // 150-180 km/h band — spec instructs "tune so terminal lands there".
  bodyDragCdA: [0.015, 0.015, 0.0061],

  // small nose-up trim with forward speed (classic forward-flight pitch-up);
  // 0.002 N·m/(m/s) ≈ 13%% of hover control authority at 30 m/s
  aeroMomentCoeff: [0, 0.002, 0],
  rateDamping: [0, 0, 0],

  groundEffectMaxRatio: 1.25,
  groundEffectEnabled: true,

  propwashOnset: 0.7,
  propwashGain: 0.15,
  propwashBandLowHz: 5,
  propwashBandHighHz: 30,

  vibAmp1DegS: 5,
  vibHarm2Scale: 0.5,
  vibHarm3Scale: 0.25,
  vibNoiseDegS: 0.3,

  gravity: 9.80665,
  airDensity: 1.225,

  restitution: 0.3,
  friction: 0.6,
  propStrikeImpulse: 0.5,
};

/** Deep-merge a partial (e.g. parsed params.json) over defaults. */
export function mergeParams(base: PhysicsParams, patch: Partial<PhysicsParams>): PhysicsParams {
  const merged = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    merged[k] = Array.isArray(v) ? [...v] : v;
  }
  return merged as unknown as PhysicsParams;
}
