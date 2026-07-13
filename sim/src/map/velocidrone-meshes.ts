/**
 * Real VelociDrone gate assets (sim/public/velo/*.glb), provided by the
 * VelociDrone creator for this project — see README licensing. Each entry
 * pairs the visual mesh with primitive colliders and the race aperture
 * MEASURED from the GLB's vertex data, so physics and timing match the
 * authentic geometry (the visuals==physics rule holds at centimetre level).
 *
 * Item-local frame: Three space, mesh base on the ground plane (y=0),
 * flight axis = local Z, matching how the importer poses items.
 */
import type { ColliderSpec } from './course';
import { GENERATED_VELO_MANIFEST } from './velocidrone-manifest.generated';

export interface CourseAperture {
  width: number;
  height: number;
  /** aperture centre in item-local space, m */
  center: [number, number, number];
}

export interface VelocidroneMeshSpec {
  /** file under /velo/ (dev server also streams the full library) */
  file: string;
  /** principal dimension (largest bbox extent), m */
  sizeM: number;
  /** GLBs authored Z-up need this X rotation before the item pose */
  rotateX?: number;
  /** race crossing zone; absent on non-checkpoint props */
  aperture?: CourseAperture;
  colliders: ColliderSpec[];
}

/** Hand-measured entries — these win over the generated manifest. */
const HAND_TUNED: Record<string, VelocidroneMeshSpec> = {
  /**
   * MultiGP 5 ft square gate: fabric panel 2.128 m wide, 1.84 m tall,
   * 1.524 m opening running floor-to-1.52 m (measured hole edges x ±0.762,
   * top of opening y 1.522; scalloped header band to 1.84).
   */
  DefaultMultiGPSquare: {
    file: 'DefaultMultiGPSquare.glb',
    sizeM: 2.128,
    aperture: { width: 1.524, height: 1.52, center: [0, 0.7, 0] },
    colliders: [
      { kind: 'box', center: [-0.913, 0.89, 0], size: [0.302, 1.78, 0.04] }, // left fabric column
      { kind: 'box', center: [0.913, 0.89, 0], size: [0.302, 1.78, 0.04] }, // right fabric column
      { kind: 'box', center: [0, 1.675, 0], size: [2.128, 0.31, 0.04] }, // header band above the opening
    ],
  },
  /**
   * MGP 4 m flag: one 5.6 m flag pole; the checkpoint is the 4 m gap on the
   * pole's -X side (the GLB's own trigger volume sits there). Cloth is
   * non-colliding per course.ts conventions.
   */
  DefaultMGP4MFlag: {
    file: 'DefaultMGP4MFlag.glb',
    sizeM: 5.6,
    aperture: { width: 4, height: 5, center: [-2, 2.5, 0] },
    colliders: [
      { kind: 'cylinder', center: [0, 2.8, 0], radius: 0.05, height: 5.6 },
    ],
  },
};

export const VELOCIDRONE_MESHES: Record<string, VelocidroneMeshSpec> = {
  ...GENERATED_VELO_MANIFEST,
  ...HAND_TUNED,
};
