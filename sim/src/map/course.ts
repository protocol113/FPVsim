/**
 * Course definition — the single source of truth for the map.
 *
 * Consumed by BOTH the renderer (visuals) and the physics worker (colliders),
 * so what you see is exactly what you hit. All coordinates are THREE.JS world
 * space (x right, y UP, z toward viewer); the physics side converts to NED
 * (ned = [-z, x, -y]) when building colliders.
 *
 * Each item carries `colliders`: primitive shapes in item-local space
 * (before the item's yaw/position transform). Primitives, not trimeshes:
 * compound cuboids/cylinders are watertight for thin frames at 150 km/h,
 * which one-sided trimeshes are not.
 */

export interface BoxSpec {
  kind: 'box';
  /** center in item-local space, m */
  center: [number, number, number];
  /** full extents, m */
  size: [number, number, number];
}

export interface CylinderSpec {
  kind: 'cylinder';
  /** center in item-local space, m (axis = local Y) */
  center: [number, number, number];
  radius: number;
  height: number;
}

export type ColliderSpec = BoxSpec | CylinderSpec;

export interface CourseItem {
  type: 'gate' | 'flag' | 'pylon' | 'box' | 'arch';
  /** ground-anchor position in three.js world space (y = 0 on the ground) */
  position: [number, number, number];
  /** yaw about world Y, radians */
  yaw: number;
  /**
   * Type-specific principal dimension:
   *  gate: aperture side length (square air-gate), m
   *  flag: pole height, m
   *  pylon: height, m
   *  box: edge length, m
   *  arch: aperture width, m
   */
  size: number;
  colliders: ColliderSpec[];
}

const d2r = (d: number): number => (d * Math.PI) / 180;

/** MultiGP-style square air gate: aperture `a` centered at height h. */
function gate(x: number, z: number, yawDeg: number, a = 1.7, hCenter = 2.2): CourseItem {
  const t = 0.11; // frame tube thickness
  const half = a / 2;
  const legH = hCenter - half;
  return {
    type: 'gate',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: a,
    colliders: [
      // frame (local: aperture in the XY plane, flight axis = local Z)
      { kind: 'box', center: [0, hCenter + half + t / 2, 0], size: [a + 2 * t, t, t] }, // top
      { kind: 'box', center: [0, hCenter - half - t / 2, 0], size: [a + 2 * t, t, t] }, // bottom
      { kind: 'box', center: [-half - t / 2, hCenter, 0], size: [t, a + 2 * t, t] }, // left
      { kind: 'box', center: [half + t / 2, hCenter, 0], size: [t, a + 2 * t, t] }, // right
      // legs to the ground
      { kind: 'cylinder', center: [-half - t / 2, legH / 2, 0], radius: 0.05, height: legH },
      { kind: 'cylinder', center: [half + t / 2, legH / 2, 0], radius: 0.05, height: legH },
    ],
  };
}

/** Race flag: pole + (non-colliding) fabric. */
function flag(x: number, z: number, yawDeg = 0, h = 3.0): CourseItem {
  return {
    type: 'flag',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: h,
    colliders: [{ kind: 'cylinder', center: [0, h / 2, 0], radius: 0.04, height: h }],
  };
}

function pylon(x: number, z: number, h: number): CourseItem {
  return {
    type: 'pylon',
    position: [x, 0, z],
    yaw: 0,
    size: h,
    colliders: [{ kind: 'cylinder', center: [0, h / 2, 0], radius: 0.6, height: h }],
  };
}

function box(x: number, z: number, edge: number, yawDeg = 0): CourseItem {
  return {
    type: 'box',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: edge,
    colliders: [{ kind: 'box', center: [0, edge / 2, 0], size: [edge, edge, edge] }],
  };
}

/** Start/finish arch: two towers + banner beam. */
function arch(x: number, z: number, yawDeg: number, width = 6, height = 5): CourseItem {
  const tw = 0.5;
  return {
    type: 'arch',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: width,
    colliders: [
      { kind: 'box', center: [-width / 2 - tw / 2, height / 2, 0], size: [tw, height, tw] },
      { kind: 'box', center: [width / 2 + tw / 2, height / 2, 0], size: [tw, height, tw] },
      { kind: 'box', center: [0, height + 0.5, 0], size: [width + 2 * tw, 1.0, tw] },
    ],
  };
}

/** The default course: a flowing lap with gates, flag slalom, and obstacles. */
export const COURSE: CourseItem[] = [
  arch(0, -12, 0),

  gate(0, -30, 0),
  gate(16, -55, -25),
  gate(38, -78, -55),
  gate(62, -62, -105),
  gate(70, -30, -160),
  gate(50, -2, 165),
  gate(24, 18, 125),
  gate(-8, 28, 80),
  gate(-34, 10, 35),
  gate(-32, -16, 5),

  // flag slalom down the return straight
  flag(-20, -35),
  flag(-12, -48),
  flag(-20, -61),
  flag(-12, -74),

  // scattered obstacles for depth perception / proximity flying
  pylon(30, -30, 12),
  pylon(-45, -60, 9),
  pylon(85, -45, 14),
  box(12, -95, 4),
  box(-55, 15, 5, 30),
  box(45, 35, 3, 60),
  pylon(-70, -25, 11),
  box(90, 5, 6, 15),

  // Big-quad practice field east of the main course. These 4 m apertures
  // deliberately give 7/11-inch models room for flowing, momentum-carrying
  // lines while retaining exact collider-matched frames.
  arch(108, 12, 90, 10, 7),
  gate(130, -10, 0, 4.0, 3.2),
  gate(155, -35, -35, 4.0, 3.2),
  gate(185, -42, -90, 4.0, 3.2),
  gate(210, -18, -145, 4.0, 3.2),
  gate(195, 18, 145, 4.0, 3.2),
  gate(158, 28, 90, 4.0, 3.2),
  gate(128, 16, 35, 4.0, 3.2),
];

export const WORLD_SIZE = 1200; // ground plane extent, m
