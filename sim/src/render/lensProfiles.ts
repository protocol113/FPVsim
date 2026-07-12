/** Calibrated CC0 profiles from https://github.com/gyroflow/lens_profiles. */
export type LensProfileId = 'foxeer-cl1213-8mp' | 'runcam-phoenix2' | 'foxeer-predator-v5' | 'caddx-ratel-v2';

export interface LensProfile {
  id: LensProfileId;
  label: string;
  /** fx/w, fy/h, cx/w, cy/h from Gyroflow's calibration. */
  intrinsics: readonly [number, number, number, number];
  /** OpenCV fisheye k1..k4. */
  distortion: readonly [number, number, number, number];
  horizontalStretch: number;
}

export const LENS_PROFILES: Record<LensProfileId, LensProfile> = {
  'foxeer-cl1213-8mp': {
    id: 'foxeer-cl1213-8mp',
    label: 'Foxeer CL1213 8 MP 1.7 mm (Justin)',
    intrinsics: [823.6322980201983 / 1920, 823.7529078944411 / 1080, 0.5, 0.5],
    distortion: [0.1438757138262232, -0.05601189552349059, -0.016350280941339383, 0.015451258467793933],
    horizontalStretch: 1,
  },
  'runcam-phoenix2': {
    id: 'runcam-phoenix2',
    label: 'RunCam Phoenix 2 Analog',
    intrinsics: [395.81764046079473 / 688, 421.13451964426434 / 576, 363.36161718857784 / 688, 312.3317085701004 / 576],
    distortion: [-0.11783462099267708, 0.017960774658822523, 0.009359889535732423, -0.011912357288163831],
    horizontalStretch: 1,
  },
  'foxeer-predator-v5': {
    id: 'foxeer-predator-v5',
    label: 'Foxeer Predator Micro V5 1.7 mm',
    intrinsics: [314.04796055842814 / 720, 353.72294948829125 / 576, 369.4949451295558 / 720, 309.80658080614256 / 576],
    distortion: [0.09620726716548926, 0.15411014441058818, -0.4250660921909354, 0.3088790052217846],
    horizontalStretch: 1,
  },
  'caddx-ratel-v2': {
    id: 'caddx-ratel-v2',
    label: 'Caddx Ratel V2',
    intrinsics: [414.7038574796951 / 720, 455.1407345439445 / 576, 401.8048600004772 / 720, 325.98918494930007 / 576],
    distortion: [-0.01891438848794528, 0.3452086101703188, -0.4419309921804852, 0.014265705761361151],
    horizontalStretch: 0.966820276497696,
  },
};
