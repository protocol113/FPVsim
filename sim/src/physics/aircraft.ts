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
      inertia: [0.001004, 0.000843, 0.001726],
      armLength: 0.118,
      motorKvRpmPerVolt: 1900,
      motorRpmLimit: 0,
      batteryCapacityAh: 1.4,
      rotorDragCoeff: [0.72, 0.72, 0.08],
      propDragScaleMax: 3.5,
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
      inertia: [0.0076, 0.0064, 0.0131],
      armLength: 0.165,
      cT: 3.4e-6,
      cQ: 5.8e-8,
      cV: 5.7e-5,
      propRadius: 0.0889,
      motorKvRpmPerVolt: 1300,
      motorRpmLimit: 13000,
      motorResistance: 0.045,
      rotorInertia: 1.85e-5,
      maxPhaseCurrent: 80,
      batteryCapacityAh: 2.2,
      batteryR0: 0.025,
      batteryR1: 0.008,
      batteryC1: 1.5,
      rotorDragCoeff: [0.55, 0.55, 0.08],
      propDragScaleMax: 2.5,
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
      // Same provisional geometry tensor, scaled by corrected AUW 1.94/2.50.
      inertia: [0.029488, 0.024832, 0.05044],
      armLength: 0.255,
      cT: 2.08e-5,
      cQ: 5.2e-7,
      cV: 3.0e-4,
      propRadius: 0.1397,
      motorKvRpmPerVolt: 700,
      motorRpmLimit: 10400,
      motorResistance: 0.035,
      rotorInertia: 1.8e-4,
      maxPhaseCurrent: 100,
      batteryCapacityAh: 2.96,
      batteryR0: 0.012,
      batteryR1: 0.004,
      batteryC1: 2.0,
      rotorDragCoeff: [0.42, 0.42, 0.07],
      propDragScaleMax: 2.0,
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
