import type { DamagePolicy } from './damage-policy';
import type { Vec3 } from './math3d';
import type { PhysicsParams } from './params';

export interface OpticalDamageState {
  lensCrackSeverity: number;
  lensCrackUvX: number;
  lensCrackUvY: number;
  lensCrackPattern: number;
  cameraDefocus: number;
}

export interface LensContact { uvX: number; uvY: number }

/** A small lens ellipse on the hull's forward face, excluding arms and props. */
export function classifyLensContact(params: PhysicsParams, contactBody: Vec3): LensContact | null {
  const half = params.groundHalfExtents;
  const center = params.cameraOffsetBody;
  const radiusY = Math.max(0.014, Math.min(0.035, params.propRadius * 0.30));
  const radiusZ = radiusY * 0.78;
  const frontTolerance = Math.max(0.01, radiusY * 0.55);
  if (contactBody[0] < half[0] - frontTolerance) return null;
  const dy = contactBody[1] - center[1];
  const dz = contactBody[2] - center[2];
  if ((dy / radiusY) ** 2 + (dz / radiusZ) ** 2 > 1) return null;
  return {
    uvX: Math.max(0.08, Math.min(0.92, 0.5 + 0.42 * dy / radiusY)),
    uvY: Math.max(0.08, Math.min(0.92, 0.5 - 0.42 * dz / radiusZ)),
  };
}

export interface CameraImpactResult { attempted: boolean; cracked: boolean; defocused: boolean }

/** Deterministic optical damage roll, suitable for replay and unit testing. */
export function applyCameraImpact(
  state: OpticalDamageState,
  params: PhysicsParams,
  policy: DamagePolicy,
  contactBody: Vec3,
  impulseBody: Vec3,
  sequence: number,
  chanceScale: number,
): CameraImpactResult {
  const contact = classifyLensContact(params, contactBody);
  const equivalentDeltaSpeed = Math.hypot(...impulseBody) / params.mass;
  const threshold = params.lensCrackThreshold * policy.thresholdScale;
  if (!contact || !policy.enabled || policy.opticalScale <= 0 || chanceScale <= 0
    || equivalentDeltaSpeed <= threshold) {
    return { attempted: false, cracked: false, defocused: false };
  }
  let h = (Math.imul(sequence, 0x9e3779b1)
    ^ Math.imul(Math.round(contactBody[1] * 1000), 0x85ebca6b)
    ^ Math.imul(Math.round(contactBody[2] * 1000), 0x27d4eb2d)
    ^ Math.imul(Math.round(equivalentDeltaSpeed * 100), 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  const excessRatio = Math.min((equivalentDeltaSpeed - threshold) / Math.max(threshold, 1e-6), 1);
  const impactWeight = 0.12 + 0.88 * excessRatio * excessRatio;
  const cracked = (h >>> 0) / 4294967296
    < params.lensCrackChance * impactWeight * policy.opticalScale * chanceScale;
  if (cracked) {
    const severity = Math.min(1, (0.22 + 0.68 * excessRatio) * policy.opticalScale);
    if (severity >= state.lensCrackSeverity) {
      state.lensCrackSeverity = severity;
      state.lensCrackUvX = contact.uvX;
      state.lensCrackUvY = contact.uvY;
      state.lensCrackPattern = h & 3;
    }
  }
  const focusRoll = ((h ^ 0xa511e9b3) >>> 0) / 4294967296;
  const defocused = focusRoll
    < params.cameraDefocusChance * impactWeight * policy.opticalScale * chanceScale;
  if (defocused) {
    state.cameraDefocus = Math.min(1, Math.max(
      state.cameraDefocus, (0.25 + 0.55 * excessRatio) * policy.opticalScale,
    ));
  }
  return { attempted: true, cracked, defocused };
}
