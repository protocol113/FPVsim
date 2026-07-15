/**
 * Course-object collision — Rapier-backed static colliders for COURSE items.
 *
 * Coordinate handling: course.ts is authored in three.js world space
 * (x right, y UP, z toward viewer); physics runs in NED (x north/fwd,
 * y east, z DOWN). The Rapier world here is built DIRECTLY IN NED:
 *   ned = [-three_z, three_x, -three_y]
 * That mapping is a proper rotation (det = +1), so item yaw + the axis swap
 * compose into a single rotation matrix per collider, converted once to a
 * quaternion at build time. Rapier cylinders are y-axis aligned in collider
 * local space — exactly like course.ts cylinders (axis = local Y before the
 * item transform) — so the same rotation handles boxes and cylinders alike;
 * a vertical three.js pole ends up with its axis along NED -z (up), where it
 * belongs.
 *
 * Query model (hot path, 2 kHz):
 *   1. JS distance-cull against per-ITEM bounding spheres (~3 m envelope);
 *      the common far-from-everything case never touches Rapier or allocates.
 *   2. JS distance-cull against per-COLLIDER bounding spheres (tight, ~5 cm
 *      margin) so Rapier narrow-phase runs only for imminent contacts.
 *   3. `Collider.contactShape()` (parry narrow phase) for surviving pairs;
 *      results are world-space (== NED), `normal1` points out of the obstacle
 *      toward the quad, `distance < 0` means penetration.
 *
 * Rapier's contact query is pure geometry — deterministic, no RNG, no clock —
 * so the determinism gate is unaffected.
 *
 * `initCollision()` is the only async entry point (rapier wasm init). The
 * physics core stays sync: QuadDynamics gets the built world via
 * `setCollisionWorld()`.
 */

import type { Collider, Cuboid, World } from '@dimforge/rapier3d-compat';
import { COURSE, ColliderSpec, CourseItem } from '../map/course';
import { itemAxes, localToWorld } from '../map/course-transform';
import { Vec3, Quat, qRotate, v3 } from './math3d';

type RapierModule = typeof import('@dimforge/rapier3d-compat');

/** Quad collision shape: cuboid half-extents in body frame (NED body), m. */
export const QUAD_HALF_EXTENTS: readonly [number, number, number] = [0.09, 0.09, 0.03];
const ZERO_COLLISION_OFFSET: Vec3 = [0, 0, 0];

/** Max contacts reported per query (quad vs thin frames: 1-2 typical). */
const MAX_CONTACTS = 8;
/** Item-level cull envelope beyond the item bounding sphere, m. */
const ITEM_CULL_MARGIN = 3.0;
/** Collider-level cull margin beyond collider sphere + quad sphere, m. */
const COLLIDER_CULL_MARGIN = 0.05;

export interface ContactHit {
  /** Penetration depth, m (> 0). */
  depth: number;
  /** Unit contact normal in NED, pointing from the obstacle toward the quad. */
  normal: Vec3;
  /** Contact point on the obstacle surface, NED, m. */
  point: Vec3;
  /** Matching contact point on the quad hull, NED, m. */
  quadPoint: Vec3;
}

/** Rotation matrix (rows) → quaternion [w,x,y,z]. Build-time only. */
function mat3ToQuat(
  m00: number, m01: number, m02: number,
  m10: number, m11: number, m12: number,
  m20: number, m21: number, m22: number,
): Quat {
  const tr = m00 + m11 + m22;
  let w: number, x: number, y: number, z: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  return [w, x, y, z];
}

/**
 * Collider placement for one primitive: NED center + NED rotation quaternion.
 * The collider-local frame is the item-local three.js frame, so cuboid
 * half-extents / cylinder (halfHeight, radius) carry over unchanged.
 */
function colliderPose(
  item: CourseItem,
  spec: ColliderSpec,
): { center: Vec3; quat: Quat } {
  const [wx, wy, wz] = localToWorld(item, spec.center);
  // three world -> NED
  const center: Vec3 = [-wz, wx, -wy];
  const { right, up, forward } = itemAxes(item);
  const localZ = [-forward[0], -forward[1], -forward[2]] as const;
  const quat = mat3ToQuat(
    -right[2], -up[2], -localZ[2],
    right[0], up[0], localZ[0],
    -right[1], -up[1], -localZ[1],
  );
  return { center, quat };
}

/** Bounding-sphere radius of a primitive about its own center, m. */
function specRadius(spec: ColliderSpec): number {
  if (spec.kind === 'box') {
    return 0.5 * Math.hypot(spec.size[0], spec.size[1], spec.size[2]);
  }
  return Math.hypot(spec.radius, spec.height / 2);
}

export class CollisionWorld {
  /** Contact pool; entries [0, n) are valid after query() returns n. */
  readonly contacts: ContactHit[];

  private readonly world: World;
  private readonly quadShape: Cuboid;
  private readonly quadRadius: number;

  /** Per item: [cx, cy, cz, cullDist²] in NED. */
  private readonly itemSphere: Float64Array;
  /** Per item: [firstCollider, colliderCount]. */
  private readonly itemRange: Int32Array;
  /** Flat collider list, grouped by item. */
  private readonly colliders: Collider[] = [];
  /** Per collider: [cx, cy, cz, cullDist²] in NED. */
  private readonly colliderSphere: Float64Array;

  // reused Rapier argument objects (no per-query allocation)
  private readonly qPos = { x: 0, y: 0, z: 0 };
  private readonly qRot = { x: 0, y: 0, z: 0, w: 1 };
  private readonly quadCenterWorld = v3();

  constructor(RAPIER: RapierModule, course: readonly CourseItem[] = COURSE) {
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    this.quadShape = new RAPIER.Cuboid(
      QUAD_HALF_EXTENTS[0],
      QUAD_HALF_EXTENTS[1],
      QUAD_HALF_EXTENTS[2],
    );
    this.quadRadius = Math.hypot(
      QUAD_HALF_EXTENTS[0],
      QUAD_HALF_EXTENTS[1],
      QUAD_HALF_EXTENTS[2],
    );

    this.contacts = [];
    for (let i = 0; i < MAX_CONTACTS; i++) {
      this.contacts.push({ depth: 0, normal: v3(), point: v3(), quadPoint: v3() });
    }

    this.itemSphere = new Float64Array(course.length * 4);
    this.itemRange = new Int32Array(course.length * 2);
    const colliderSpheres: number[] = [];

    for (let i = 0; i < course.length; i++) {
      const item = course[i];
      this.itemRange[i * 2] = this.colliders.length;

      // Phantom checkpoints (invisible direction triggers) never enter the
      // physics world: no colliders, and a never-hit broad-phase sphere.
      if (item.phantom) {
        this.itemRange[i * 2 + 1] = 0;
        this.itemSphere[i * 4] = item.position[0];
        this.itemSphere[i * 4 + 1] = item.position[1];
        this.itemSphere[i * 4 + 2] = item.position[2];
        this.itemSphere[i * 4 + 3] = -1;
        continue;
      }
      this.itemRange[i * 2 + 1] = item.colliders.length;

      // build fixed colliders + per-collider spheres
      const centers: Vec3[] = [];
      const radii: number[] = [];
      for (const spec of item.colliders) {
        const { center, quat } = colliderPose(item, spec);
        let desc;
        if (spec.kind === 'box') {
          desc = RAPIER.ColliderDesc.cuboid(spec.size[0] / 2, spec.size[1] / 2, spec.size[2] / 2);
        } else {
          desc = RAPIER.ColliderDesc.cylinder(spec.height / 2, spec.radius);
        }
        desc
          .setTranslation(center[0], center[1], center[2])
          .setRotation({ w: quat[0], x: quat[1], y: quat[2], z: quat[3] });
        this.colliders.push(this.world.createCollider(desc));

        const r = specRadius(spec);
        const cullDist = r + this.quadRadius + COLLIDER_CULL_MARGIN;
        colliderSpheres.push(center[0], center[1], center[2], cullDist * cullDist);
        centers.push(center);
        radii.push(r);
      }

      // item bounding sphere: centroid of collider centers, radius covering all
      let mx = 0;
      let my = 0;
      let mz = 0;
      for (const c of centers) {
        mx += c[0];
        my += c[1];
        mz += c[2];
      }
      mx /= centers.length;
      my /= centers.length;
      mz /= centers.length;
      let itemR = 0;
      for (let j = 0; j < centers.length; j++) {
        const d = Math.hypot(centers[j][0] - mx, centers[j][1] - my, centers[j][2] - mz);
        itemR = Math.max(itemR, d + radii[j]);
      }
      const cull = itemR + this.quadRadius + ITEM_CULL_MARGIN;
      this.itemSphere[i * 4] = mx;
      this.itemSphere[i * 4 + 1] = my;
      this.itemSphere[i * 4 + 2] = mz;
      this.itemSphere[i * 4 + 3] = cull * cull;
    }

    this.colliderSphere = Float64Array.from(colliderSpheres);
  }

  /**
   * Contact query for the quad at `posNED` with attitude `quatBodyToNED`
   * ([w,x,y,z]). Returns the number of contacts written into `this.contacts`
   * (penetrating pairs only). Allocation-free when nothing is nearby.
   */
  query(posNED: Vec3, quatBodyToNED: Quat, centerOffsetBody: Vec3 = ZERO_COLLISION_OFFSET): number {
    qRotate(this.quadCenterWorld, quatBodyToNED, centerOffsetBody);
    const px = posNED[0] + this.quadCenterWorld[0];
    const py = posNED[1] + this.quadCenterWorld[1];
    const pz = posNED[2] + this.quadCenterWorld[2];
    const items = this.itemSphere;
    const nItems = this.itemRange.length / 2;
    let n = 0;

    for (let i = 0; i < nItems; i++) {
      const b = i * 4;
      const dx = px - items[b];
      const dy = py - items[b + 1];
      const dz = pz - items[b + 2];
      if (dx * dx + dy * dy + dz * dz > items[b + 3]) continue; // far: skip item

      const first = this.itemRange[i * 2];
      const count = this.itemRange[i * 2 + 1];
      for (let j = first; j < first + count; j++) {
        const cb = j * 4;
        const cx = px - this.colliderSphere[cb];
        const cy = py - this.colliderSphere[cb + 1];
        const cz = pz - this.colliderSphere[cb + 2];
        if (cx * cx + cy * cy + cz * cz > this.colliderSphere[cb + 3]) continue;

        this.qPos.x = px;
        this.qPos.y = py;
        this.qPos.z = pz;
        this.qRot.w = quatBodyToNED[0];
        this.qRot.x = quatBodyToNED[1];
        this.qRot.y = quatBodyToNED[2];
        this.qRot.z = quatBodyToNED[3];
        const c = this.colliders[j].contactShape(this.quadShape, this.qPos, this.qRot, 0);
        if (c && c.distance < 0 && n < MAX_CONTACTS) {
          const hit = this.contacts[n++];
          hit.depth = -c.distance;
          hit.normal[0] = c.normal1.x;
          hit.normal[1] = c.normal1.y;
          hit.normal[2] = c.normal1.z;
          hit.point[0] = c.point1.x;
          hit.point[1] = c.point1.y;
          hit.point[2] = c.point1.z;
          hit.quadPoint[0] = c.point2.x;
          hit.quadPoint[1] = c.point2.y;
          hit.quadPoint[2] = c.point2.z;
        }
      }
    }
    return n;
  }
}

/**
 * Load rapier3d-compat (wasm embedded as base64 — works cross-origin-isolated,
 * in workers, and in node), init it, and build the static course world.
 * Callers must treat failure as non-fatal: catch and fly without course
 * collision.
 */
let rapierReady: Promise<RapierModule> | null = null;

export async function initCollision(course: readonly CourseItem[] = COURSE): Promise<CollisionWorld> {
  rapierReady ??= import('@dimforge/rapier3d-compat').then(async (RAPIER) => {
    await RAPIER.init();
    return RAPIER;
  });
  return new CollisionWorld(await rapierReady, course);
}
