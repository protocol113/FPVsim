import { resolveComponentLoadout } from './component-model';
import {
  AER_DERIVED_INERTIA, AER_INERTIA_FEEL_SCALE, AER_MASS_MODEL, AER_TUNED_INERTIA,
  AIRCRAFT_COMPONENTS, AIRCRAFT_LOADOUTS, type AircraftProfileId,
} from './aircraft-components';
import { mergeParams, type PhysicsParams } from './params';

export {
  AER_DERIVED_INERTIA, AER_INERTIA_FEEL_SCALE, AER_MASS_MODEL, AER_TUNED_INERTIA,
  AIRCRAFT_COMPONENTS, AIRCRAFT_LOADOUTS,
};
export type { AircraftProfileId };

export interface AircraftProfile {
  id: AircraftProfileId;
  label: string;
  description: string;
  params: PhysicsParams;
  fingerprint: string;
  components: typeof AIRCRAFT_LOADOUTS[AircraftProfileId]['components'];
  fc: {
    motorKv: number;
    rpmLimit: number;
    batteryCells: number;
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
  confidence: AircraftProfile['confidence'],
  fcTuneSeed: AircraftProfile['fcTuneSeed'] = null,
): AircraftProfile => {
  const definition = AIRCRAFT_LOADOUTS[id];
  const resolved = resolveComponentLoadout(definition, AIRCRAFT_COMPONENTS);
  return {
    id, label: definition.label, description: definition.description,
    params: resolved.params, fingerprint: resolved.fingerprint,
    components: definition.components,
    fc: {
      motorKv: resolved.params.motorKvRpmPerVolt,
      rpmLimit: definition.fc.rpmLimit,
      batteryCells: resolved.params.batteryCells,
    },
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
  'justin-5': profile('justin-5', 'tuned'),
  'multigp-pro-7': profile('multigp-pro-7', 'engineering-baseline'),
  'aer-elite-11': profile('aer-elite-11', 'engineering-baseline', AER_OFFICIAL_FC_TUNE),
  'ozr-5x': profile('ozr-5x', 'engineering-baseline'),
};

export const AIRCRAFT_PROFILE_LIST = Object.values(AIRCRAFT_PROFILES);

/** Host-owned Betaflight settings that must follow the physical loadout. */
export function aircraftFcConfigCommands(id: AircraftProfileId): string[] {
  const fc = AIRCRAFT_PROFILES[id].fc;
  return [
    `set motor_kv = ${fc.motorKv}`,
    `set rpm_limit = ${fc.rpmLimit > 0 ? 'ON' : 'OFF'}`,
    ...(fc.rpmLimit > 0 ? [`set rpm_limit_value = ${fc.rpmLimit}`] : []),
    `set force_battery_cell_count = ${fc.batteryCells}`,
  ];
}

export function isAircraftProfileId(value: unknown): value is AircraftProfileId {
  return typeof value === 'string' && value in AIRCRAFT_PROFILES;
}

export function resolveAircraftParams(
  id: AircraftProfileId,
  tuningOverrides: Partial<PhysicsParams> = {},
): PhysicsParams {
  return mergeParams(AIRCRAFT_PROFILES[id].params, tuningOverrides);
}

export function aircraftLoadoutFingerprint(id: AircraftProfileId): string {
  return AIRCRAFT_PROFILES[id].fingerprint;
}
