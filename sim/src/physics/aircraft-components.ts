import type {
  AircraftLoadoutDefinition, ComponentLibrary, Evidence,
} from './component-model';

export type AircraftProfileId = 'justin-5' | 'multigp-pro-7' | 'aer-elite-11' | 'ozr-5x';

const tuned: Evidence = {
  source: 'pilot-tuned',
  reference: 'FPVsim DECISIONS.md and automated flight gates',
};
const baseline: Evidence = {
  source: 'engineering-baseline',
  reference: 'FPVsim MODEL_PROFILES.md and scaling-law baselines',
};
const aerPublished: Evidence = {
  source: 'manufacturer',
  reference: 'AER IO26 reference build and published component specifications',
};
const velocidrone: Evidence = {
  source: 'velocidrone-extracted',
  reference: 'VelociDrone 1.17 settings.db model 122; research/velocidrone/ozr-5x.json',
  note: 'Conflicting labels are not used where duplicated numeric fields agree.',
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
  const endMass = m.motorEachKg + m.propEachKg;
  let ixx = 2 * endMass * m.motorRadiusM ** 2;
  let iyy = ixx;
  let izz = 4 * endMass * m.motorRadiusM ** 2;
  ixx += 4 * m.armEachKg * m.motorRadiusM ** 2 / 6;
  iyy += 4 * m.armEachKg * m.motorRadiusM ** 2 / 6;
  izz += 4 * m.armEachKg * m.motorRadiusM ** 2 / 3;
  const propAxialEach = m.propEachKg * 0.1397 ** 2 / 3;
  ixx += 4 * propAxialEach / 2;
  iyy += 4 * propAxialEach / 2;
  izz += 4 * propAxialEach;
  const batteryI = boxInertia(m.batteryEachKg, m.batterySizeM);
  ixx += 2 * (batteryI[0] + m.batteryEachKg * m.batteryYOffsetM ** 2);
  iyy += 2 * batteryI[1];
  izz += 2 * (batteryI[2] + m.batteryEachKg * m.batteryYOffsetM ** 2);
  const centerI = boxInertia(m.centralKg, m.centralSizeM);
  return [ixx + centerI[0], iyy + centerI[1], izz + centerI[2]];
}

export const AER_DERIVED_INERTIA = deriveAerInertia();
export const AER_INERTIA_FEEL_SCALE = 1.55;
export const AER_TUNED_INERTIA: [number, number, number] = AER_DERIVED_INERTIA.map(
  (value) => value * AER_INERTIA_FEEL_SCALE,
) as [number, number, number];

export const AIRCRAFT_COMPONENTS: ComponentLibrary = {
  worlds: {
    'earth-standard': {
      id: 'earth-standard', label: 'Standard Earth atmosphere', evidence: {
        source: 'measured', reference: 'standard gravity and sea-level ISA density',
      },
      parameters: { gravity: 9.80665, airDensity: 1.225 },
    },
  },
  frames: {
    'justin-racer-5': {
      id: 'justin-racer-5', label: 'Justin 5-inch racer frame', evidence: tuned,
      parameters: {
        mass: 0.31, inertia: [0.001104, 0.000927, 0.001899], armLength: 0.118,
        // Underslung 6S pack lowers the CG ~16 mm below the frame/hull center.
        collisionCenterOffsetBody: [0, 0, -0.016],
        rateDamping: [0.00015, 0.00015, 0.0001],
      },
    },
    'multigp-pro-7-frame': {
      id: 'multigp-pro-7-frame', label: 'MultiGP Pro Spec 7-inch frame', evidence: baseline,
      parameters: {
        mass: 1.2, inertia: [0.0095, 0.0080, 0.016375], armLength: 0.165,
        groundHalfExtents: [0.117, 0.117, 0.045], cameraOffsetBody: [0.045, 0, -0.030],
        bodyDragCdA: [0.028, 0.028, 0.012], aeroMomentCoeff: [0, 0.006, 0],
        rateDamping: [0.0006, 0.0006, 0.0004],
      },
    },
    'aer-elite-11-frame': {
      id: 'aer-elite-11-frame', label: 'AER Aero Elite 11-inch frame', evidence: aerPublished,
      parameters: {
        mass: 1.94, inertia: AER_TUNED_INERTIA, armLength: 0.255,
        groundHalfExtents: [0.180, 0.180, 0.065], cameraOffsetBody: [0.055, 0, -0.055],
        bodyDragCdA: [0.06, 0.06, 0.022], aeroMomentCoeff: [0, 0.018, 0],
        rateDamping: [0.0012, 0.0012, 0.0008],
        armDelaminationThreshold: 10, armDelaminationGain: 0.012,
      },
    },
    'velocidrone-frame-501': {
      id: 'velocidrone-frame-501', label: 'VelociDrone shared 5-inch frame physics', evidence: velocidrone,
      parameters: {
        armLength: 0.118,
        // Provisional OZR test-bed layout uses its 1300 mAh pack underslung.
        collisionCenterOffsetBody: [0, 0, -0.014],
      },
    },
  },
  motors: {
    'justin-1900kv': {
      id: 'justin-1900kv', label: 'Justin 1900 KV motor', evidence: tuned,
      parameters: { motorKvRpmPerVolt: 1900, motorRpmLimit: 0 },
    },
    'multigp-1300kv': {
      id: 'multigp-1300kv', label: 'MultiGP 1300 KV motor', evidence: baseline,
      parameters: { motorKvRpmPerVolt: 1300, motorRpmLimit: 13000, motorResistance: 0.045 },
    },
    'demon-3120-700kv': {
      id: 'demon-3120-700kv', label: 'Demon 3120 700 KV', evidence: aerPublished,
      parameters: { motorKvRpmPerVolt: 700, motorRpmLimit: 10400, motorResistance: 0.035 },
      physical: { massKg: AER_MASS_MODEL.motorEachKg },
    },
    'vd-emax-mt2204': {
      id: 'vd-emax-mt2204', label: 'VelociDrone EMAX MT2204 numeric model', evidence: velocidrone,
      parameters: { motorKvRpmPerVolt: 2500, motorRpmLimit: 0, motorResistance: 0.04142 },
      physical: { massKg: 0.025, inertiaKgM2: [1e-8, 1e-8, 1e-8] },
    },
  },
  props: {
    'justin-5-tri': {
      id: 'justin-5-tri', label: 'Justin tuned 5-inch tri-blade', evidence: tuned,
      parameters: {
        cV: 7.5e-5, rotorDragCoeff: [0.72, 0.72, 0.08], propDragScaleMax: 3.5,
        poweredDiskDragCdA: 0, propwashOnset: 0.9,
      },
    },
    'hq-7x4x3': {
      id: 'hq-7x4x3', label: 'HQ 7x4x3', evidence: baseline,
      parameters: {
        cT: 3.4e-6, cQ: 5.8e-8, cV: 1.83e-4, propRadius: 0.0889,
        propBladeCount: 3, rotorInertia: 1.85e-5,
        rotorDragCoeff: [0.55, 0.55, 0.08], propDragScaleMax: 2.5,
        poweredDiskDragCdA: 0, propwashOnset: 0.85,
        propwashBandLowHz: 4, propwashBandHighHz: 24, vibAmp1DegS: 4,
      },
    },
    'apc-11x4.5mr': {
      id: 'apc-11x4.5mr', label: 'APC 11x4.5MR bi-blade', evidence: aerPublished,
      parameters: {
        cT: 2.08e-5, cQ: 5.2e-7, cV: 6.85e-4, propRadius: 0.1397,
        propBladeCount: 2, rotorInertia: 1.1e-4,
        propBrittleness: 1, propBladeBreakThreshold: 4.6, propChunkLossGain: 0.18,
        propBendGain: 0.008, propCrumpleThreshold: 20,
        rotorDragCoeff: [0.28, 0.28, 0.07], propDragScaleMax: 2,
        poweredDiskDragCdA: 0, propwashOnset: 0.8,
        propwashBandLowHz: 3, propwashBandHighHz: 18, vibAmp1DegS: 3, vibHarm3Scale: 0,
      },
      physical: { massKg: AER_MASS_MODEL.propEachKg },
    },
    'vd-gemfan-5045': {
      id: 'vd-gemfan-5045', label: 'VelociDrone Gemfan 5045 tri-blade', evidence: velocidrone,
      parameters: { propRadius: 0.0635, propBladeCount: 3 },
    },
  },
  escs: {
    'race-60a': { id: 'race-60a', label: '60 A race ESC', evidence: tuned, parameters: { maxPhaseCurrent: 60 } },
    'multigp-80a': { id: 'multigp-80a', label: '80 A Pro Spec ESC', evidence: baseline, parameters: { maxPhaseCurrent: 80 } },
    'aer-100a': { id: 'aer-100a', label: '100 A AER ESC', evidence: aerPublished, parameters: { maxPhaseCurrent: 100 } },
    'vd-simonk-12a': {
      id: 'vd-simonk-12a', label: 'VelociDrone SimonK 12A model', evidence: velocidrone,
      parameters: { maxPhaseCurrent: 50 },
    },
  },
  batteries: {
    'justin-6s-1400': {
      id: 'justin-6s-1400', label: 'Justin 6S 1400 race pack', evidence: tuned,
      parameters: { batteryCells: 6, batteryCapacityAh: 1.4 },
    },
    'multigp-6s-2200': {
      id: 'multigp-6s-2200', label: '6S 2200 long-range pack', evidence: baseline,
      parameters: {
        batteryCells: 6, batteryCapacityAh: 2.2, cellR0: 0.0025, packWiringR: 0.009,
        cellR1: 0.0014, batteryTau1S: 1.8, cellR2: 0.003, batteryTau2S: 26,
      },
    },
    'aer-dual-6s-2960': {
      id: 'aer-dual-6s-2960', label: 'AER dual 6S equivalent pack', evidence: aerPublished,
      parameters: {
        batteryCells: 6, batteryCapacityAh: 2.96, cellR0: 0.0015, packWiringR: 0.005,
        cellR1: 0.0008, batteryTau1S: 2, cellR2: 0.0018, batteryTau2S: 30,
      },
      physical: { massKg: AER_MASS_MODEL.batteryEachKg * 2 },
    },
    'vd-cnhl-4s-1300': {
      id: 'vd-cnhl-4s-1300', label: 'VelociDrone CNHL numeric 4S 1300', evidence: velocidrone,
      parameters: {
        batteryCells: 4, batteryCapacityAh: 1.3, cellR0: 0.003,
        cellVoltageFull: 4.2, cellVoltageEmpty: 3,
      },
      physical: { massKg: 0.176 },
    },
  },
};

const loadout = <Id extends AircraftProfileId>(
  value: AircraftLoadoutDefinition<Id>,
): AircraftLoadoutDefinition<Id> => value;

export const AIRCRAFT_LOADOUTS: Readonly<Record<AircraftProfileId, AircraftLoadoutDefinition<AircraftProfileId>>> = {
  'justin-5': loadout({
    id: 'justin-5', label: 'Justin 5” racer', description: '310 g · 6S 1400 · 1900 KV · tuned baseline',
    components: { world: 'earth-standard', frame: 'justin-racer-5', motor: 'justin-1900kv', prop: 'justin-5-tri', esc: 'race-60a', battery: 'justin-6s-1400' },
    calibration: {}, calibrationEvidence: tuned, fc: { rpmLimit: 0 },
  }),
  'multigp-pro-7': loadout({
    id: 'multigp-pro-7', label: 'MultiGP Pro Spec 7”', description: '1.20 kg · HQ 7×4×3 · 6S 2200 · 13K limit',
    components: { world: 'earth-standard', frame: 'multigp-pro-7-frame', motor: 'multigp-1300kv', prop: 'hq-7x4x3', esc: 'multigp-80a', battery: 'multigp-6s-2200' },
    calibration: {}, calibrationEvidence: baseline, fc: { rpmLimit: 13000 },
  }),
  'aer-elite-11': loadout({
    id: 'aer-elite-11', label: 'AER Aero Elite 11”', description: '1.94 kg AUW · APC 11×4.5 · dual 6S · 10.4K limit',
    components: { world: 'earth-standard', frame: 'aer-elite-11-frame', motor: 'demon-3120-700kv', prop: 'apc-11x4.5mr', esc: 'aer-100a', battery: 'aer-dual-6s-2960' },
    calibration: {}, calibrationEvidence: tuned, fc: { rpmLimit: 10400 },
  }),
  'ozr-5x': loadout({
    id: 'ozr-5x', label: 'VelociDrone OZR-5X', description: 'provisional extraction · numeric 4S 1300 · 2500 KV · Gemfan 5045',
    components: { world: 'earth-standard', frame: 'velocidrone-frame-501', motor: 'vd-emax-mt2204', prop: 'vd-gemfan-5045', esc: 'vd-simonk-12a', battery: 'vd-cnhl-4s-1300' },
    calibration: {
      // Until runtime measurements settle mass/inertia and VelociDrone's
      // opaque coefficients, inherit the tuned 5-inch aero/body baseline.
      mass: 0.31, inertia: [0.001104, 0.000927, 0.001899],
      cV: 7.5e-5, rotorDragCoeff: [0.72, 0.72, 0.08], propDragScaleMax: 3.5,
      poweredDiskDragCdA: 0, rateDamping: [0.00015, 0.00015, 0.0001], propwashOnset: 0.9,
    },
    calibrationEvidence: {
      source: 'engineering-baseline',
      reference: 'Justin 5-inch baseline pending OZR runtime measurement',
      note: 'Not a claim that VelociDrone uses these values.',
    },
    fc: { rpmLimit: 0 },
  }),
};
