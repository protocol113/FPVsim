/**
 * Connector inference: a junction's fitting is DERIVED from the topology of the
 * pipe directions meeting there — the user never picks fittings. Classification
 * is tolerant (angles snapped to canonical values within ±FIT_TOL degrees); the
 * graph keeps the true pipe transforms, only the rendered fitting is canonical.
 */
import {
  IDENTITY_QUAT, junctionDirs, type FittingResolution, type FittingType,
  type Junction, type Quat, type Structure,
} from './graph';
import { angleDeg, cross, dot, normalize, scale, type Vec3 } from './vec';

const FIT_TOL = 7; // degrees; an angle within this of a canonical value counts

const isNear = (angle: number, target: number): boolean => Math.abs(angle - target) <= FIT_TOL;

/** All unordered pairwise angles (degrees) between the meeting directions. */
export function pairwiseAngles(dirs: Vec3[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) out.push(angleDeg(dirs[i], dirs[j]));
  }
  return out;
}

/** Do all directions lie (near) a common plane through the origin? */
function coplanar(dirs: Vec3[]): boolean {
  if (dirs.length < 3) return true;
  let normal: Vec3 | null = null;
  for (let i = 0; i < dirs.length && !normal; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      const n = cross(dirs[i], dirs[j]);
      if (Math.hypot(...n) > 0.2) { normal = normalize(n); break; }
    }
  }
  if (!normal) return true; // all collinear
  return dirs.every((d) => Math.abs(dot(normalize(d), normal!)) < 0.17); // ~10°
}

/** Are the directions mutually orthogonal (each pair ~90°)? */
function mutuallyOrthogonal(dirs: Vec3[]): boolean {
  return pairwiseAngles(dirs).every((a) => isNear(a, 90));
}

/** Count directions that are (near) collinear-opposite to another (~180°). */
function hasStraightPair(dirs: Vec3[]): boolean {
  return pairwiseAngles(dirs).some((a) => isNear(a, 180));
}

/**
 * Classify a junction by its meeting-direction set. Returns the canonical
 * fitting; anything outside the buildable catalogue → 'generic' (not IRL).
 */
export function classifyFitting(dirs: Vec3[]): FittingType {
  const n = dirs.length;
  const angles = pairwiseAngles(dirs);

  if (n === 1) return 'endCap';

  if (n === 2) {
    if (isNear(angles[0], 180)) return 'coupler';
    if (isNear(angles[0], 90)) return 'elbow90';
    // A real 45° elbow changes the RUN direction by 45°, so its outward
    // socket axes sit 135° apart. (45° between outward axes would be a pipe
    // doubling back on itself — no such fitting exists.)
    if (isNear(angles[0], 135)) return 'elbow45';
    return 'generic';
  }

  if (n === 3) {
    if (coplanar(dirs) && hasStraightPair(dirs)) return 'tee';
    if (mutuallyOrthogonal(dirs)) return 'sideOutletElbow';
    return 'generic';
  }

  if (n === 4) {
    if (coplanar(dirs) && angles.filter((a) => isNear(a, 90)).length >= 4) return 'cross';
    // tee-in-plane plus one perpendicular branch out of plane
    if (!coplanar(dirs) && hasStraightPair(dirs)) return 'fourWayTee';
    return 'generic';
  }

  if (n === 5) return hasStraightPair(dirs) ? 'fiveWay' : 'generic';

  if (n === 6) {
    // three orthogonal axes ⇒ six-way; each axis appears as a ±opposite pair
    const straightPairs = angles.filter((a) => isNear(a, 180)).length;
    return straightPairs >= 3 ? 'sixWay' : 'generic';
  }

  return 'generic';
}

/**
 * Least-squares rotation mapping a fitting template's canonical port directions
 * onto the actual meeting directions (Kabsch, without reflection). Used to
 * orient the procedural fitting mesh; classification does not depend on it.
 */
export function solveOrientation(template: Vec3[], actual: Vec3[]): Quat {
  const nPairs = Math.min(template.length, actual.length);
  if (nPairs === 0) return IDENTITY_QUAT;
  // 3x3 covariance H = Σ template_i · actualᵀ_i
  const H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < nPairs; i++) {
    const t = normalize(template[i]), a = normalize(actual[i]);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) H[r][c] += t[r] * a[c];
  }
  return kabschQuat(H);
}

/**
 * Quaternion that best rotates template→actual given covariance H, via the
 * 4x4 symmetric matrix whose largest eigenvector is the optimal rotation
 * (Horn's method). Power-iterates the eigenvector — no external SVD.
 */
function kabschQuat(H: number[][]): Quat {
  const [[Sxx, Sxy, Sxz], [Syx, Syy, Syz], [Szx, Szy, Szz]] = H;
  const N = [
    [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
    [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
    [Szx - Sxz, Sxy + Syx, Syy - Sxx - Szz, Syz + Szy],
    [Sxy - Syx, Szx + Sxz, Syz + Szy, Szz - Sxx - Syy],
  ];
  // power iteration for the dominant eigenvector (shifted to stay positive)
  let v = [1, 0, 0, 0];
  const shift = 4;
  for (let iter = 0; iter < 64; iter++) {
    const w = [0, 0, 0, 0];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) w[r] += (N[r][c] + (r === c ? shift : 0)) * v[c];
    }
    const norm = Math.hypot(...w) || 1;
    v = w.map((x) => x / norm);
  }
  // Horn eigenvector is [w, x, y, z]; our quats are [x, y, z, w]
  return [v[1], v[2], v[3], v[0]];
}

// Canonical outward port directions per fitting, used to orient the mesh.
export const FITTING_PORTS: Record<FittingType, Vec3[]> = {
  endCap: [[0, 1, 0]],
  coupler: [[0, 1, 0], [0, -1, 0]],
  elbow90: [[0, 1, 0], [1, 0, 0]],
  elbow45: [[0, 1, 0], [Math.SQRT1_2, -Math.SQRT1_2, 0]],
  tee: [[0, 1, 0], [0, -1, 0], [1, 0, 0]],
  sideOutletElbow: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  cross: [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]],
  fourWayTee: [[0, 1, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1]],
  fiveWay: [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1]],
  sixWay: [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]],
  generic: [],
};

/** Resolve the fitting (type + orientation + IRL flag) for one junction. */
export function resolveFitting(structure: Structure, junction: Junction): FittingResolution {
  const dirs = junctionDirs(structure, junction);
  const type = classifyFitting(dirs);
  const orientation = type === 'generic' || type === 'endCap'
    ? endCapOrientation(dirs)
    : solveOrientation(FITTING_PORTS[type], dirs);
  return { type, orientation, irlBuildable: type !== 'generic' };
}

/** An end cap only needs its single axis aligned; keep it cheap and stable. */
function endCapOrientation(dirs: Vec3[]): Quat {
  if (dirs.length === 0) return IDENTITY_QUAT;
  return solveOrientation([[0, 1, 0]], [normalize(dirs[0])]);
}

/** Free-angle test for the IRL-buildable badge: are ALL junctions buildable? */
export function structureIsIrlBuildable(structure: Structure): boolean {
  for (const junction of structure.junctions.values()) {
    if (junction.socketIds.length === 0) continue;
    if (!resolveFitting(structure, junction).irlBuildable) return false;
  }
  return true;
}

// re-exported so callers building templates can reuse the same helpers
export { scale };
