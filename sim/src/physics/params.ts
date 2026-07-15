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
  /** Body-aligned contact half-extents [forward,right,down], m. */
  groundHalfExtents: [number, number, number];
  /** Collision-hull center from CG in body NED. Negative z models a CG below
   * the frame center, such as an underslung racing battery. */
  collisionCenterOffsetBody: [number, number, number];
  /** FPV camera mount from CG in body NED [forward,right,down], m. */
  cameraOffsetBody: [number, number, number];

  // rotor aero
  cT: number; // N/(rad/s)²
  cQ: number; // N·m/(rad/s)²
  cV: number; // one-sided inflow unloading, N/(rad/s)/(m/s): T = cT Ω² − cV Ω max(v_axial, 0)
  propRadius: number; // m

  // motor electrical (per motor)
  motorKvRpmPerVolt: number;
  /** Betaflight average-RPM target mirrored for profile config/telemetry.
   * Physics must never clamp individual motors to this value. */
  motorRpmLimit: number;
  motorResistance: number; // Ω phase-to-phase equivalent
  rotorInertia: number; // kg·m², prop + bell
  maxPhaseCurrent: number; // A, clamps accel AND braking torque

  // battery — 2-RC Thevenin per cell + pack wiring, tabulated OCV(SoC).
  // Sag = I·(cells·cellR0·rScale + packWiringR) instantly, plus two
  // polarization branches that BUILD under sustained amp load: charge
  // transfer (tau1, ~1-2 s) and diffusion (tau2, tens of seconds). This is
  // why a fresh race pack shrugs off a corner blip but droops progressively
  // through a long full-throttle pull, and recovers only partially right
  // after. rScale raises cell resistance as the pack empties (tired-pack
  // cliff). Structure/time constants follow standard HPPC battery
  // characterization practice.
  batteryCells: number;
  batteryCapacityAh: number;
  cellR0: number; // Ω per cell, ohmic (fresh race pack ≈ 0.002, tired ≈ 0.004+)
  packWiringR: number; // Ω pack-level: leads + XT60 + PCB + ESC path
  cellR1: number; // Ω per cell, charge-transfer polarization
  batteryTau1S: number; // s, charge-transfer time constant
  cellR2: number; // Ω per cell, diffusion polarization
  batteryTau2S: number; // s, diffusion time constant
  lowSocRScale: number; // cell resistance multiplier as SoC → 0 (1 = none)
  lowSocKnee: number; // SoC below which resistance starts climbing
  cellVoltageFull: number; // V, resting OCV at SoC 1
  cellVoltageEmpty: number; // V, resting OCV at SoC 0

  // drag
  rotorDragCoeff: [number, number, number]; // mass-normalized 1/s (dx, dy, dz)
  /** cap on prop-drag RPM scaling (multiples of hover Ω). This is what makes
   *  a 100% throttle blip bite as an air-brake mid-cruise. */
  propDragScaleMax: number;
  bodyDragCdA: [number, number, number]; // m² per body axis (quadratic)
  /** Additional quadratic drag through the powered rotor disk, m². Scales
   * with prop speed and vanishes motors-off, unlike permanent body CdA. */
  poweredDiskDragCdA: number;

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
  propStrikeMinSpeed: number; // m/s normal speed floor for permanent motor kill
  groundArmCatchScale: number; // fraction of leading-edge ground impulse coupled into body rotation
  groundArmCatchGrip: number; // localized tangential snag fraction, independent of bulk sliding friction
  groundCatchSpacing: number; // grounded travel between deterministic roughness snags, m
  groundCatchCooldown: number; // minimum time between roughness snags, s
  groundAngularDecel: number; // rolling/tumbling angular deceleration while grounded, rad/s²
  courseArmCatchScale: number; // fraction of off-center course impact coupled into body rotation
  recoverablePropStrikeScale: number; // nearest-prop RPM loss per m/s equivalent contact impulse
  propBladeCount: number; // physical blades per prop (damage exposure/load cadence)
  propBendThreshold: number; // contact equivalent delta-v before permanent bending, m/s
  propBendGain: number; // signed bend accumulated per excess m/s
  propThrustLossMax: number; // maximum thrust-coefficient loss at full bend
  propArmStrikeBend: number; // downward bend magnitude where blade begins hitting arm
  propBindBend: number; // downward bend magnitude that mechanically binds the motor
  propDamageVibrationGain: number; // extra RPM-tracked gyro vibration at full bend
  propCrumpleThreshold: number; // equivalent contact delta-v for blade crumpling, m/s
  propBladeBreakThreshold: number; // equivalent contact delta-v for snapping a blade, m/s
  propBrittleness: number; // 0 = flexible laminate, 1 = brittle fracture before bending
  propChunkLossGain: number; // fraction of one blade lost per excess fracture m/s
  propImbalanceForceScale: number; // transmitted rotating imbalance force scale
  armDelaminationThreshold: number; // equivalent contact delta-v where arm laminate starts loosening
  armDelaminationGain: number; // permanent delamination accumulated per excess m/s
  lensCrackThreshold: number; // forward impact delta-v before lens damage is possible
  lensCrackChance: number; // deterministic probability scale at threshold excess
  cameraDefocusChance: number; // rarer focus-shift probability scale
  cameraDamageCooldown: number; // one optical roll per physical impact episode, s
}

export const defaultParams: PhysicsParams = {
  physicsRateHz: 8000,
  sitlRateHz: 8000,
  rcFrameIntervalUs: 2000, // 500 Hz virtual link (ELRS F500-class stick feel)

  // Reference airframe (5" racer, NeuroBEM-derived; SPEC table)
  mass: 0.772,
  inertia: [0.0025, 0.0021, 0.0043],
  armLength: 0.118,
  groundHalfExtents: [0.083, 0.083, 0.025],
  collisionCenterOffsetBody: [0, 0, 0],
  cameraOffsetBody: [0.030, 0, -0.015],

  // cT trimmed so hover duty lands in the SPEC's 28-35% band with the owner's
  // 1900KV motors (see DECISIONS.md); cQ keeps torque/thrust ratio ~0.0122 m.
  cT: 8.9e-7,
  cQ: 1.083e-8,
  // inflow correction. Owner feel report: 4.5e-5 made descents floaty (adds
  // ~30% hover thrust at 10 m/s down); cut 3x so gravity feels honest.
  cV: 1.5e-5,
  propRadius: 0.0635,

  motorKvRpmPerVolt: 1900, // owner's motor spec
  motorRpmLimit: 0,
  motorResistance: 0.06,
  rotorInertia: 3.4e-6, // keeps spool tau ≥15ms with 1900KV + 500Hz link
  maxPhaseCurrent: 60,

  batteryCells: 6,
  batteryCapacityAh: 1.4, // owner's pack: fresh 6S 1400 race pack
  cellR0: 0.002, // ~2 mΩ/cell — healthy 120C-class racing cell
  packWiringR: 0.008, // 12AWG leads + XT60 + PCB + FET path
  cellR1: 0.0011,
  batteryTau1S: 1.5,
  cellR2: 0.0024,
  batteryTau2S: 22,
  lowSocRScale: 2.5,
  lowSocKnee: 0.25,
  cellVoltageFull: 4.2,
  cellVoltageEmpty: 3.3,

  // xy raised 0.3 -> 0.45 (owner: momentum carried too long vs real 5"
  // racers); z stays low so gravity feels honest
  rotorDragCoeff: [0.45, 0.45, 0.08],
  // CdA_z tuned for motors-off terminal ~45 m/s (162 km/h): the SPEC's 0.045
  // starting value caps terminal at ~60 km/h, inconsistent with its own
  // 150-180 km/h band — spec instructs "tune so terminal lands there".
  bodyDragCdA: [0.015, 0.015, 0.0061],
  poweredDiskDragCdA: 0,

  // small nose-up trim with forward speed (classic forward-flight pitch-up);
  // 0.002 N·m/(m/s) ≈ 13%% of hover control authority at 30 m/s
  propDragScaleMax: 3.0,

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
  propStrikeMinSpeed: 1.0,
  groundArmCatchScale: 1.0,
  groundArmCatchGrip: 0.6,
  groundCatchSpacing: 0.45,
  groundCatchCooldown: 0.12,
  groundAngularDecel: 20,
  courseArmCatchScale: 1.0,
  recoverablePropStrikeScale: 0.7,
  propBladeCount: 3,
  propBendThreshold: 1.5,
  propBendGain: 0.11,
  propThrustLossMax: 0.45,
  propArmStrikeBend: 0.42,
  propBindBend: 0.88,
  propDamageVibrationGain: 12,
  propCrumpleThreshold: 4.5,
  propBladeBreakThreshold: 7.5,
  propBrittleness: 0,
  propChunkLossGain: 0.12,
  propImbalanceForceScale: 0.012,
  armDelaminationThreshold: 4.0,
  armDelaminationGain: 0.09,
  lensCrackThreshold: 5.5,
  lensCrackChance: 0.10,
  cameraDefocusChance: 0.01,
  cameraDamageCooldown: 0.25,
};

/** Deep-merge a partial (e.g. parsed params.json) over defaults. */
export function mergeParams(base: PhysicsParams, patch: Partial<PhysicsParams>): PhysicsParams {
  const merged = Object.fromEntries(
    Object.entries(base).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]),
  ) as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    merged[k] = Array.isArray(v) ? [...v] : v;
  }
  return merged as unknown as PhysicsParams;
}
