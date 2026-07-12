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
}

const profile = (
  id: AircraftProfileId,
  label: string,
  description: string,
  overrides: Partial<PhysicsParams>,
  rpmLimit: number,
  confidence: AircraftProfile['confidence'],
): AircraftProfile => {
  const params = mergeParams(defaultParams, overrides);
  return {
    id,
    label,
    description,
    params,
    fc: { motorKv: params.motorKvRpmPerVolt, rpmLimit },
    confidence,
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
    '2.50 kg baseline · APC 11×4.5 · dual 6S · 10.4K limit',
    {
      mass: 2.5,
      inertia: [0.038, 0.032, 0.065],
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
      rateDamping: [0.003, 0.003, 0.002],
      propwashOnset: 0.8,
      propwashBandLowHz: 3,
      propwashBandHighHz: 18,
      vibAmp1DegS: 3,
    },
    10400,
    'engineering-baseline',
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
