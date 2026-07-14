import { defaultParams, mergeParams, PhysicsParams } from './params';

export type AircraftProfileId = 'justin-5' | 'multigp-pro-7' | 'aer-elite-11';

export interface AircraftProfile {
  id: AircraftProfileId;
  label: string;
  description: string;
  params: PhysicsParams;
  fc: {
    motorKv: number;
    rpmLimit: number;
  };
  confidence: 'tuned' | 'engineering-baseline';
  /** Official seed for tune/filter fields only. Null = inherit pilot tune. */
  fcTuneSeed: Readonly<Record<string, string | number>> | null;
}

/** Settings captured per aircraft. Rates intentionally remain global. */
export const FC_TUNE_SETTING_NAMES = [
  'gyro_lpf2_static_hz',
  'dyn_notch_count',
  'dyn_notch_q',
  'dyn_notch_min_hz',
  'simplified_gyro_filter',
  'dterm_lpf2_static_hz',
  'iterm_relax_cutoff',
  'throttle_boost',
  'p_roll', 'i_roll', 'd_roll', 'd_max_roll', 'f_roll',
  'p_pitch', 'i_pitch', 'd_pitch', 'd_max_pitch', 'f_pitch',
  'p_yaw', 'i_yaw', 'd_yaw', 'd_max_yaw', 'f_yaw',
  'd_max_advance',
  'feedforward_averaging',
  'feedforward_smooth_factor',
  'feedforward_jitter_factor',
  'feedforward_boost',
  'simplified_master_multiplier',
  'simplified_d_gain',
  'simplified_d_max_gain',
  'simplified_feedforward_gain',
  'simplified_dterm_filter',
  'tpa_rate',
] as const;

/** AER IO26 reference: BF 4.5.3 KAACK diff, filters+tune only.
 * d_min values equal D in that release (dynamic D disabled); on 2025.12 the
 * equivalent fields are d_max, also set equal to D. Rates are excluded. */
export const AER_OFFICIAL_FC_TUNE: Readonly<Record<string, string | number>> = {
  gyro_lpf2_static_hz: 400,
  dyn_notch_count: 1,
  dyn_notch_q: 500,
  dyn_notch_min_hz: 80,
  simplified_gyro_filter: 'OFF',
  dterm_lpf2_static_hz: 100,
  iterm_relax_cutoff: 5,
  throttle_boost: 0,
  p_pitch: 70,
  i_pitch: 126,
  d_pitch: 63,
  d_max_pitch: 63,
  f_pitch: 215,
  p_roll: 67,
  i_roll: 120,
  d_roll: 56,
  d_max_roll: 56,
  f_roll: 206,
  p_yaw: 67,
  i_yaw: 120,
  d_yaw: 0,
  d_max_yaw: 0,
  f_yaw: 206,
  d_max_advance: 0,
  feedforward_averaging: '2_POINT',
  feedforward_smooth_factor: 65,
  feedforward_jitter_factor: 3,
  feedforward_boost: 18,
  simplified_master_multiplier: 150,
  simplified_d_gain: 125,
  simplified_d_max_gain: 0,
  simplified_feedforward_gain: 115,
  simplified_dterm_filter: 'OFF',
  tpa_rate: 40,
};

/**
 * Component-level AER inertia model, kg and metres. Published stock-build
 * values: four 129 g Demon 3120 motors and 17 g APC 11x4.5MR props. The two
 * recommended-size 6S packs use the nearest published Tattu 1550 dimensions
 * and mass (254 g, 78x37x52 mm). Arms and central structure divide the exact
 * residual of Justin's measured 1.94 kg AUW; their split/dimensions remain
 * documented engineering estimates pending a bare-frame weigh/CAD export.
 */
export const AER_MASS_MODEL = {
  motorEachKg: 0.129,
  propEachKg: 0.017,
  armEachKg: 0.090,
  batteryEachKg: 0.254,
  centralKg: 0.488,
  motorRadiusM: 0.255,
  batterySizeM: [0.078, 0.037, 0.052] as const,
  batteryYOffsetM: 0.030,
  centralSizeM: [0.180, 0.140, 0.060] as const,
} as const;

function boxInertia(m: number, size: readonly [number, number, number]): [number, number, number] {
  const [x, y, z] = size;
  return [m * (y * y + z * z) / 12, m * (x * x + z * z) / 12, m * (x * x + y * y) / 12];
}

export function deriveAerInertia(): [number, number, number] {
  const m = AER_MASS_MODEL;
  // Four X-layout corner point masses: sum(x²)=sum(y²)=2r².
  const endMass = m.motorEachKg + m.propEachKg;
  let ixx = 2 * endMass * m.motorRadiusM ** 2;
  let iyy = ixx;
  let izz = 4 * endMass * m.motorRadiusM ** 2;

  // Four uniform radial arms. For diagonal arms, each principal transverse
  // contribution is mr²/6 and yaw is mr²/3.
  ixx += 4 * m.armEachKg * m.motorRadiusM ** 2 / 6;
  iyy += 4 * m.armEachKg * m.motorRadiusM ** 2 / 6;
  izz += 4 * m.armEachKg * m.motorRadiusM ** 2 / 3;

  // Prop blades' local inertia, orientation-averaged in the rotor plane.
  const propAxialEach = m.propEachKg * 0.1397 ** 2 / 3;
  ixx += 4 * propAxialEach / 2;
  iyy += 4 * propAxialEach / 2;
  izz += 4 * propAxialEach;

  // Two packs mounted symmetrically left/right under the center plates.
  const batteryI = boxInertia(m.batteryEachKg, m.batterySizeM);
  ixx += 2 * (batteryI[0] + m.batteryEachKg * m.batteryYOffsetM ** 2);
  iyy += 2 * batteryI[1];
  izz += 2 * (batteryI[2] + m.batteryEachKg * m.batteryYOffsetM ** 2);

  const centerI = boxInertia(m.centralKg, m.centralSizeM);
  return [ixx + centerI[0], iyy + centerI[1], izz + centerI[2]];
}

export const AER_DERIVED_INERTIA = deriveAerInertia();
/** Pilot feel correction over the component estimate. The unpublished mass
 * distribution of LEDs, arm bumpers, wiring, hardware, and dual-pack mounting
 * is farther from the CG than the conservative central-residual model. */
export const AER_INERTIA_FEEL_SCALE = 1.55;
export const AER_TUNED_INERTIA: [number, number, number] = AER_DERIVED_INERTIA.map(
  (value) => value * AER_INERTIA_FEEL_SCALE,
) as [number, number, number];

const profile = (
  id: AircraftProfileId,
  label: string,
  description: string,
  overrides: Partial<PhysicsParams>,
  rpmLimit: number,
  confidence: AircraftProfile['confidence'],
  fcTuneSeed: AircraftProfile['fcTuneSeed'] = null,
): AircraftProfile => {
  const params = mergeParams(defaultParams, overrides);
  return {
    id,
    label,
    description,
    params,
    fc: { motorKv: params.motorKvRpmPerVolt, rpmLimit },
    confidence,
    fcTuneSeed,
  };
};

/**
 * Complete aircraft baselines. Justin's 5" is pilot-tuned; the 7" and 11"
 * coefficients are scaling-law baselines pending measured AUW/inertia and
 * motor+prop thrust-stand data (MODEL_PROFILES.md).
 */
export const AIRCRAFT_PROFILES: Readonly<Record<AircraftProfileId, AircraftProfile>> = {
  'justin-5': profile(
    'justin-5',
    'Justin 5” racer',
    '310 g · 6S 1400 · 1900 KV · tuned baseline',
    {
      mass: 0.31,
      inertia: [0.001104, 0.000927, 0.001899],
      armLength: 0.118,
      motorKvRpmPerVolt: 1900,
      motorRpmLimit: 0,
      cV: 7.5e-5,
      batteryCapacityAh: 1.4,
      rotorDragCoeff: [0.72, 0.72, 0.08],
      propDragScaleMax: 3.5,
      poweredDiskDragCdA: 0,
      rateDamping: [0.00015, 0.00015, 0.0001],
      propwashOnset: 0.9,
    },
    0,
    'tuned',
  ),
  'multigp-pro-7': profile(
    'multigp-pro-7',
    'MultiGP Pro Spec 7”',
    '1.20 kg · HQ 7×4×3 · 6S 2200 · 13K limit',
    {
      mass: 1.2,
      inertia: [0.0095, 0.0080, 0.016375],
      armLength: 0.165,
      groundHalfExtents: [0.117, 0.117, 0.045],
      cameraOffsetBody: [0.045, 0, -0.030],
      cT: 3.4e-6,
      cQ: 5.8e-8,
      cV: 1.83e-4,
      propRadius: 0.0889,
      motorKvRpmPerVolt: 1300,
      motorRpmLimit: 13000,
      propBladeCount: 3,
      motorResistance: 0.045,
      rotorInertia: 1.85e-5,
      maxPhaseCurrent: 80,
      batteryCapacityAh: 2.2,
      // 6S 2200 long-range pack: lower C-rating chemistry than a race pack
      cellR0: 0.0025,
      packWiringR: 0.009,
      cellR1: 0.0014,
      batteryTau1S: 1.8,
      cellR2: 0.003,
      batteryTau2S: 26,
      rotorDragCoeff: [0.55, 0.55, 0.08],
      propDragScaleMax: 2.5,
      poweredDiskDragCdA: 0,
      bodyDragCdA: [0.028, 0.028, 0.012],
      aeroMomentCoeff: [0, 0.006, 0],
      rateDamping: [0.0006, 0.0006, 0.0004],
      propwashOnset: 0.85,
      propwashBandLowHz: 4,
      propwashBandHighHz: 24,
      vibAmp1DegS: 4,
    },
    13000,
    'engineering-baseline',
  ),
  'aer-elite-11': profile(
    'aer-elite-11',
    'AER Aero Elite 11”',
    '1.94 kg AUW · APC 11×4.5 · dual 6S · 10.4K limit',
    {
      mass: 1.94,
      inertia: AER_TUNED_INERTIA,
      armLength: 0.255,
      // X-layout arm/bumpers and central underside support the CG 65 mm up;
      // the camera pod is another 55 mm above and 55 mm forward.
      groundHalfExtents: [0.180, 0.180, 0.065],
      cameraOffsetBody: [0.055, 0, -0.055],
      cT: 2.08e-5,
      cQ: 5.2e-7,
      cV: 6.85e-4,
      propRadius: 0.1397,
      motorKvRpmPerVolt: 700,
      motorRpmLimit: 10400,
      propBladeCount: 2,
      // Carbon-filled APC-E blades are considerably stiffer and more brittle
      // than the flexible polycarbonate props on the smaller racers. Impacts
      // shed blade area in large chunks instead of accumulating bend/crumple.
      propBrittleness: 1,
      propBladeBreakThreshold: 4.6,
      propChunkLossGain: 0.18,
      propBendGain: 0.008,
      propCrumpleThreshold: 20,
      // The tubular arms tolerate impact without developing the plate-arm
      // laminate compliance represented by the generic damage model.
      armDelaminationThreshold: 10,
      armDelaminationGain: 0.012,
      motorResistance: 0.035,
      // Published 17 g APC prop at 139.7 mm radius: blade-distribution
      // estimate plus motor bell. The old 1.8e-4 added enough actuator phase
      // lag to destabilize the official tune under full-throttle roll snaps.
      rotorInertia: 1.1e-4,
      maxPhaseCurrent: 100,
      batteryCapacityAh: 2.96,
      // large-capacity 6S: lower per-cell IR, bigger thermal mass
      cellR0: 0.0015,
      packWiringR: 0.005,
      cellR1: 0.0008,
      batteryTau1S: 2.0,
      cellR2: 0.0018,
      batteryTau2S: 30,
      rotorDragCoeff: [0.28, 0.28, 0.07],
      propDragScaleMax: 2.0,
      poweredDiskDragCdA: 0,
      bodyDragCdA: [0.06, 0.06, 0.022],
      aeroMomentCoeff: [0, 0.018, 0],
      // The official AER tune already carries strong D control. Keep only a
      // light residual aero moment here; the previous provisional values
      // double-damped entries and exposed the slow 11-inch rotor catch-up as
      // a single sharp overshoot/correction in flowing turns.
      rateDamping: [0.0012, 0.0012, 0.0008],
      propwashOnset: 0.8,
      propwashBandLowHz: 3,
      propwashBandHighHz: 18,
      vibAmp1DegS: 3,
      // APC-E 11x4.5 bi-blades: keep the two dominant RPM-tracked
      // harmonics; do not inject the generic tri-blade third harmonic.
      vibHarm3Scale: 0,
    },
    10400,
    'engineering-baseline',
    AER_OFFICIAL_FC_TUNE,
  ),
};

export const AIRCRAFT_PROFILE_LIST = Object.values(AIRCRAFT_PROFILES);

export function isAircraftProfileId(value: unknown): value is AircraftProfileId {
  return typeof value === 'string' && value in AIRCRAFT_PROFILES;
}

export function resolveAircraftParams(
  id: AircraftProfileId,
  tuningOverrides: Partial<PhysicsParams> = {},
): PhysicsParams {
  return mergeParams(AIRCRAFT_PROFILES[id].params, tuningOverrides);
}
