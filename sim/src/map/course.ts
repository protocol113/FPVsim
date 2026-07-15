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
  /** Stable editor/share identity. Legacy built-in items acquire one on load. */
  id?: string;
  type: 'gate' | 'flag' | 'pylon' | 'box' | 'arch' | 'wall' | 'hurdle';
  /** x/z world location; y is clearance above the local authored terrain */
  position: [number, number, number];
  /** yaw about world Y, radians */
  yaw: number;
  /** Full Three.js orientation [x,y,z,w]. Omitted by legacy yaw-only tracks. */
  rotation?: [number, number, number, number];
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
  /** Editor factory identity; optional for legacy/directly-authored items. */
  assetId?: CourseAssetId;
  /**
   * A direction checkpoint that VelociDrone keeps invisible: a pass-through
   * timing trigger, not a solid gate. During flight it is neither drawn nor
   * collided; the editor shows it as a pipe frame with a green (entry) /
   * red (exit) translucent panel so the authored crossing direction is
   * visible. Still a real checkpoint — `aperture` defines its timing plane.
   */
  phantom?: boolean;
  /** Count a race-plane crossing from either side. Directional by default. */
  bidirectional?: boolean;
  /**
   * Real asset mesh reference (velocidrone-meshes.ts). When present and the
   * manifest knows it, the renderer draws the GLB instead of collider-derived
   * primitives; colliders still define physics exactly.
   */
  mesh?: string;
  /**
   * Uniform multiplier applied to the drawn `mesh` (VelociDrone instance
   * scale). Colliders and aperture are pre-scaled at import time, so this is a
   * visual-only factor; the manifest's `rotateX` is likewise visual-only, as
   * colliders are already stored in the item's physics frame.
   */
  meshScale?: number;
  /**
   * Explicit race aperture in item-local space for gates whose crossing zone
   * is not centred on the item (e.g. flag gates). Overrides the collider
   * heuristics in race/tracker.ts.
   */
  aperture?: { width: number; height: number; center: [number, number, number] };
}

const d2r = (d: number): number => (d * Math.PI) / 180;

/** MultiGP-style square air gate: aperture `a` centered at height h. */
export function gate(x: number, z: number, yawDeg: number, a = 1.7, hCenter = Math.max(2.2, a / 2 + 0.5)): CourseItem {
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
export function flag(x: number, z: number, yawDeg = 0, h = 3.0): CourseItem {
  return {
    type: 'flag',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: h,
    colliders: [{ kind: 'cylinder', center: [0, h / 2, 0], radius: 0.04, height: h }],
  };
}

export function pylon(x: number, z: number, h: number): CourseItem {
  return {
    type: 'pylon',
    position: [x, 0, z],
    yaw: 0,
    size: h,
    colliders: [{ kind: 'cylinder', center: [0, h / 2, 0], radius: 0.6, height: h }],
  };
}

export function box(x: number, z: number, edge: number, yawDeg = 0): CourseItem {
  return {
    type: 'box',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: edge,
    colliders: [{ kind: 'box', center: [0, edge / 2, 0], size: [edge, edge, edge] }],
  };
}

/** Start/finish arch: two towers + banner beam. */
export function arch(x: number, z: number, yawDeg: number, width = 6, height = Math.max(5, width * 0.72)): CourseItem {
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

/** Solid sponsor/safety wall for proximity and split-S elements. */
export function wall(x: number, z: number, yawDeg = 0, width = 6, height = 2.5): CourseItem {
  return {
    type: 'wall',
    position: [x, 0, z],
    yaw: d2r(yawDeg),
    size: width,
    colliders: [{ kind: 'box', center: [0, height / 2, 0], size: [width, height, 0.16] }],
  };
}

/** Low limbo/hurdle element: fly over it or commit to the narrow space below. */
export function hurdle(x: number, z: number, yawDeg = 0, width = 4, height = 1.8): CourseItem {
  const t = 0.18;
  return {
    type: 'hurdle', position: [x, 0, z], yaw: d2r(yawDeg), size: width,
    colliders: [
      { kind: 'box', center: [-width / 2 - t / 2, height / 2, 0], size: [t, height, t] },
      { kind: 'box', center: [width / 2 + t / 2, height / 2, 0], size: [t, height, t] },
      { kind: 'box', center: [0, height, 0], size: [width + 2 * t, t, t] },
    ],
  };
}

export type CourseAssetId =
  | 'gate-5ft' | 'gate-large' | 'raised-gate' | 'dive-gate'
  | 'flag' | 'pylon' | 'crate' | 'arch' | 'wall' | 'hurdle'
  | 'double-frame' | 'chicane' | 'tunnel' | 'split-s-tower';

export const COURSE_ASSET_CATALOG: ReadonlyArray<{ id: CourseAssetId; label: string }> = [
  { id: 'gate-5ft', label: '5 ft race gate' },
  { id: 'gate-large', label: '4 m large gate' },
  { id: 'raised-gate', label: 'raised race gate' },
  { id: 'dive-gate', label: 'pitched dive gate' },
  { id: 'flag', label: 'race flag' },
  { id: 'pylon', label: 'inflatable pylon' },
  { id: 'crate', label: 'crate obstacle' },
  { id: 'arch', label: 'start/finish arch' },
  { id: 'wall', label: 'sponsor wall' },
  { id: 'hurdle', label: 'limbo hurdle' },
  { id: 'double-frame', label: 'double practice frame' },
  { id: 'chicane', label: 'three-panel chicane' },
  { id: 'tunnel', label: 'practice tunnel' },
  { id: 'split-s-tower', label: 'split-S tower' },
];

export function createCourseItem(id: CourseAssetId, x: number, z: number, yawDeg = 0, size?: number): CourseItem {
  const item: CourseItem = (() => { switch (id) {
    case 'gate-5ft': return gate(x, z, yawDeg, size ?? 1.52, Math.max(2.1, (size ?? 1.52) / 2 + 0.55));
    case 'gate-large': return gate(x, z, yawDeg, size ?? 4, Math.max(3.2, (size ?? 4) / 2 + 0.8));
    case 'raised-gate': return gate(x, z, yawDeg, size ?? 1.52, Math.max(4.2, (size ?? 1.52) / 2 + 2.4));
    case 'dive-gate': {
      const aperture = size ?? 1.52;
      const item = gate(x, z, yawDeg, aperture, Math.max(2.1, aperture / 2 + 0.55));
      const pitch = d2r(60), yaw = d2r(yawDeg);
      const sx = Math.sin(pitch / 2), cx = Math.cos(pitch / 2);
      const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
      item.position[1] = 4;
      item.rotation = [cy * sx, sy * cx, -sy * sx, cy * cx];
      return item;
    }
    case 'flag': return flag(x, z, yawDeg, size ?? 3);
    case 'pylon': return pylon(x, z, size ?? 8);
    case 'crate': return box(x, z, size ?? 3, yawDeg);
    case 'arch': return arch(x, z, yawDeg, size ?? 8, Math.max(5, (size ?? 8) * 0.72));
    case 'wall': return wall(x, z, yawDeg, size ?? 6, 2.5);
    case 'hurdle': return hurdle(x, z, yawDeg, size ?? 4, 1.8);
    case 'double-frame': {
      const width = size ?? 5.2, t = 0.16, height = Math.max(2.6, width * 0.52);
      return { type: 'wall', position: [x, 0, z], yaw: d2r(yawDeg), size: width, colliders: [
        { kind: 'box', center: [0, height, 0], size: [width, t, t] },
        { kind: 'box', center: [0, t / 2, 0], size: [width, t, t] },
        ...[-width / 2, 0, width / 2].map((cx): BoxSpec => (
          { kind: 'box', center: [cx, height / 2, 0], size: [t, height, t] }
        )),
      ] };
    }
    case 'chicane': {
      const span = size ?? 9, panelW = span * 0.38, panelH = 2.8;
      return { type: 'wall', position: [x, 0, z], yaw: d2r(yawDeg), size: span, colliders:
        [-0.31, 0, 0.31].map((fraction, index): BoxSpec => ({
          kind: 'box', center: [span * fraction, panelH / 2, index % 2 ? 1.5 : -1.5],
          size: [panelW, panelH, 0.18],
        })) };
    }
    case 'tunnel': {
      const width = size ?? 4, height = Math.max(3, width * 0.82), depth = width * 2.2, t = 0.18;
      const colliders: BoxSpec[] = [];
      for (let i = 0; i < 5; i++) {
        const cz = -depth / 2 + i * depth / 4;
        colliders.push(
          { kind: 'box', center: [-width / 2, height / 2, cz], size: [t, height, t] },
          { kind: 'box', center: [width / 2, height / 2, cz], size: [t, height, t] },
          { kind: 'box', center: [0, height, cz], size: [width + t, t, t] },
        );
      }
      return { type: 'wall', position: [x, 0, z], yaw: d2r(yawDeg), size: width, colliders };
    }
    case 'split-s-tower': {
      const height = size ?? 10, half = Math.max(1.2, height * 0.15), t = 0.28;
      return { type: 'wall', position: [x, 0, z], yaw: d2r(yawDeg), size: height, colliders: [
        ...[-half, half].flatMap((cx) => [-half, half].map((cz): BoxSpec => (
          { kind: 'box', center: [cx, height / 2, cz], size: [t, height, t] }
        ))),
        { kind: 'box', center: [0, height, 0], size: [half * 2 + t, t, half * 2 + t] },
        { kind: 'box', center: [0, height * 0.52, -half], size: [half * 2, t, t] },
      ] };
    }
  } })();
  item.assetId = id;
  return item;
}

export function cloneCourse(course: readonly CourseItem[]): CourseItem[] {
  return course.map((item) => ({
    ...item,
    position: [...item.position],
    rotation: item.rotation ? [...item.rotation] : undefined,
    aperture: item.aperture ? { ...item.aperture, center: [...item.aperture.center] } : undefined,
    colliders: item.colliders.map((c) => c.kind === 'box'
      ? { ...c, center: [...c.center], size: [...c.size] }
      : { ...c, center: [...c.center] }),
  })) as CourseItem[];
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
