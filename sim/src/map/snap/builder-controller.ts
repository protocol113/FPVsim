/**
 * Interactive build session: pointer ray → snap candidates → ghost → committed
 * GraphOps (integration plan turn 2). Deliberately THREE-free: the viewport
 * translates pointer events into world-space rays + terrain hits, this module
 * answers with pure data (hover state, planned actions), so the whole
 * interaction loop is unit-testable without a DOM.
 *
 * Interaction model:
 *  - click open ground        → new structure: one vertical grounded pipe
 *  - click a socket           → anchor there (click the anchor again releases)
 *  - anchored + aim + click   → commit a pipe from the anchor along the
 *                               snapped direction (canonical fitting angles
 *                               capture the pointer within SNAP_CAPTURE_DEG;
 *                               beyond that the direction is free = generic)
 *  - anchored + click socket  → bridge: exact pipe between the two sockets
 *                               (same structure only; merging is a later turn)
 *  - modifier(shift)-click    → delete the pipe under the pointer
 *
 * Mutating actions are split plan/apply so the editor can snapshot history
 * BEFORE the structure changes.
 */
import { rotateVector } from '../course-transform';
import { quatMul } from './compile';
import { findFaces, makeFabricFace } from './faces';
import { classifyFitting } from './fittings';
import { instantiateGroup } from './groups';
import {
  emptyStructure, endSockets, junctionDirs, midSocket, midSocketParams, PVC, resolveSocket,
  socketAxis, socketPos, type Pipe, type Quat, type Socket, type Structure,
} from './graph';
import { applyOps, type GraphOp } from './ops';
import { deserializeStructure, serializeStructure, type SnapStructureJSON } from './serialize';
import { add, cross, dist, dot, normalize, scale, sub, type Vec3 } from './vec';

export interface BuildRay { origin: Vec3; dir: Vec3 } // dir unit, world space
export interface GroundHit { x: number; y: number; z: number } // y = terrain height

export interface BuildConfig {
  /** Fresh ground-placed pipe length, m. */
  defaultLength: number;
  /** Pipe length snap increment, m (real PVC is cut in coarse steps). */
  lengthSnap: number;
  /** Pointer-to-socket pick distance, m. */
  socketPickRadius: number;
  /** Extra slop around a pipe surface for delete picking, m. */
  pipePickSlop: number;
  /** Within this of a canonical fitting direction, the ghost snaps to it. */
  snapCaptureDeg: number;
  /** Mouse-aimed lengths within this distance reuse a sibling pipe length. */
  siblingMatchTolerance: number;
}

export const DEFAULT_BUILD_CONFIG: BuildConfig = {
  defaultLength: 1,
  lengthSnap: 0.25,
  socketPickRadius: 0.3,
  pipePickSlop: 0.12,
  snapCaptureDeg: 30,
  siblingMatchTolerance: 0.18,
};

export interface SocketMarker {
  structureId: string;
  socketId: string;
  pos: Vec3; // world
  /** 'corner' = an occupied junction — always snappable, the fitting upgrades. */
  kind: 'end' | 'mid' | 'corner';
}

export interface GhostPipe {
  start: Vec3; // world
  end: Vec3;
  radius: number;
  /** Committable: length in range, bridge endpoints compatible, … */
  ok: boolean;
  /** Would every fitting it creates stay IRL-buildable? */
  irl: boolean;
  /** Length was magnetically matched to another pipe in this structure. */
  matched?: boolean;
  reason?: string;
}

export interface FaceHover {
  structureId: string;
  /** Sorted junction ids — stable identity for a cycle. */
  faceKey: string;
  polygon: Vec3[]; // world-space cycle corners
  hasFabric: boolean;
}

export interface BuildHover {
  socket: SocketMarker | null;
  ghost: GhostPipe | null;
  /** Planar frame cycle under the pointer (idle state only) — F toggles fabric. */
  face: FaceHover | null;
}

export type PlannedBuild =
  | { kind: 'anchor'; structureId: string; socketId: string; mutates: false }
  | { kind: 'release'; mutates: false }
  | { kind: 'ground'; structure: Structure; mutates: true }
  | { kind: 'pipe'; structureId: string; ops: GraphOp[]; mutates: true }
  | { kind: 'fabric'; structureId: string; ops: GraphOp[]; mutates: true }
  | { kind: 'delete'; structureId: string; pipeId: string; mutates: true }
  /** Nothing happens; `reason` tells the user why (e.g. misclick guard). */
  | { kind: 'reject'; reason: string; confirmable?: boolean; mutates: false };

// ---------------------------------------------------------------------------
// quaternion + ray helpers (local: vec.ts stays scalar-only, THREE stays out)
// ---------------------------------------------------------------------------

const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
const rotateInv = (q: Quat, v: Vec3): Vec3 => rotateVector(conjugate(q), v) as Vec3;

/** Shortest-arc unit quaternion rotating unit vector `from` onto unit `to`. */
export function quatFromTo(from: Vec3, to: Vec3): Quat {
  const c = cross(from, to);
  const d = dot(from, to);
  if (d < -0.999999) {
    // opposite: rotate 180° about any axis ⊥ from
    const axis = normalize(Math.abs(from[0]) < 0.9 ? cross(from, [1, 0, 0]) : cross(from, [0, 0, 1]));
    return [axis[0], axis[1], axis[2], 0];
  }
  const w = 1 + d;
  const n = Math.hypot(c[0], c[1], c[2], w) || 1;
  return [c[0] / n, c[1] / n, c[2] / n, w / n];
}

/** Parameter t of the point on the ray closest to p (t ≥ 0 clamp). */
function rayClosestT(ray: BuildRay, p: Vec3): number {
  return Math.max(0, dot(sub(p, ray.origin), ray.dir));
}

function rayPointDistance(ray: BuildRay, p: Vec3): number {
  return dist(add(ray.origin, scale(ray.dir, rayClosestT(ray, p))), p);
}

/** Closest distance between a ray and a segment [a,b] (both world space). */
function raySegmentDistance(ray: BuildRay, a: Vec3, b: Vec3): number {
  // sample-based: robust, branch-free, plenty accurate for picking
  let best = Infinity;
  const STEPS = 16;
  for (let i = 0; i <= STEPS; i++) {
    const p = add(a, scale(sub(b, a), i / STEPS));
    best = Math.min(best, rayPointDistance(ray, p));
  }
  return best;
}

// ---------------------------------------------------------------------------
// session
// ---------------------------------------------------------------------------

export class SnapBuildSession {
  private structures = new Map<string, Structure>();
  private anchor: { structureId: string; socketId: string } | null = null;
  private structureCounter = 0;
  private pipeCounter = 0;
  private fabricCounter = 0;

  constructor(private readonly config: BuildConfig = DEFAULT_BUILD_CONFIG) {}

  /** Replace session contents from serialized track data (load/undo/redo). */
  load(structures: readonly SnapStructureJSON[]): void {
    this.structures.clear();
    this.anchor = null;
    for (const json of structures) {
      try {
        const s = deserializeStructure(json);
        this.structures.set(s.id, s);
      } catch { /* invalid entries are dropped; package validation runs upstream */ }
    }
    // keep generated ids clear of everything loaded
    const numeric = (id: string, prefix: string): number =>
      id.startsWith(prefix) ? Number(id.slice(prefix.length)) || 0 : 0;
    for (const s of this.structures.values()) {
      this.structureCounter = Math.max(this.structureCounter, numeric(s.id, 'st'));
      for (const p of s.pipes.keys()) this.pipeCounter = Math.max(this.pipeCounter, numeric(p, 'p'));
      for (const f of s.fabricFaces) this.fabricCounter = Math.max(this.fabricCounter, numeric(f.id, 'fab'));
    }
  }

  serializeAll(): SnapStructureJSON[] {
    return [...this.structures.values()].map((s) => serializeStructure(s));
  }

  all(): readonly Structure[] { return [...this.structures.values()]; }
  get(id: string): Structure | undefined { return this.structures.get(id); }
  get isEmpty(): boolean { return this.structures.size === 0; }
  get anchored(): { structureId: string; socketId: string } | null { return this.anchor; }

  release(): void { this.anchor = null; }

  /** The structure a "save as group" refers to: the anchored one, else the only one. */
  groupSource(): Structure | null {
    if (this.anchor) return this.structures.get(this.anchor.structureId) ?? null;
    return this.structures.size === 1 ? [...this.structures.values()][0] : null;
  }

  /**
   * Place a saved group template as a fresh structure at a ground point.
   * All ids remap through the session counters, so the copy's open sockets
   * are live and further building continues normally.
   */
  placeGroup(template: SnapStructureJSON, at: GroundHit): Structure | null {
    try {
      const structure = instantiateGroup(template, at, {
        structureId: () => `st${++this.structureCounter}`,
        pipeId: () => `p${++this.pipeCounter}`,
        fabricId: () => `fab${++this.fabricCounter}`,
      });
      this.structures.set(structure.id, structure);
      return structure;
    } catch {
      return null;
    }
  }

  /** World position of a socket (root transform applied). */
  socketWorld(structure: Structure, socket: Socket): Vec3 {
    const pipe = structure.pipes.get(socket.pipeId)!;
    return add(structure.root.pos, rotateVector(structure.root.quat, socketPos(pipe, socket.t)) as Vec3);
  }

  /** Outward world direction of a socket. */
  private socketWorldAxis(structure: Structure, socket: Socket): Vec3 {
    const pipe = structure.pipes.get(socket.pipeId)!;
    return normalize(rotateVector(structure.root.quat, socketAxis(pipe, socket)) as Vec3);
  }

  /**
   * Every snappable point as a world-space marker: open pipe ends, open mid
   * sockets, AND occupied junctions ('corner') — a real PVC corner always
   * accepts another leg; committing there upgrades the fitting (elbow → tee
   * → side-outlet → cross…). A corner marker carries one member socket id;
   * anchoring through it lands new pipes in the same junction.
   */
  openSockets(): SocketMarker[] {
    const out: SocketMarker[] = [];
    for (const s of this.structures.values()) {
      const taken = new Set<string>();
      for (const j of s.junctions.values()) {
        if (j.socketIds.length >= 2) {
          for (const id of j.socketIds) taken.add(id);
          const member = [...j.socketIds].sort()[0];
          out.push({
            structureId: s.id, socketId: member,
            pos: add(s.root.pos, rotateVector(s.root.quat, j.position) as Vec3),
            kind: 'corner',
          });
        }
      }
      for (const pipe of s.pipes.values()) {
        for (const socket of endSockets(pipe)) {
          if (!taken.has(socket.id)) {
            out.push({ structureId: s.id, socketId: socket.id, pos: this.socketWorld(s, socket), kind: 'end' });
          }
        }
        midSocketParams(pipe).forEach((_, index) => {
          const socket = midSocket(pipe, index + 1);
          if (!taken.has(socket.id)) {
            out.push({ structureId: s.id, socketId: socket.id, pos: this.socketWorld(s, socket), kind: 'mid' });
          }
        });
      }
    }
    return out;
  }

  /** Nearest open socket the pointer ray passes within pick radius of. */
  pickSocket(ray: BuildRay): SocketMarker | null {
    let best: SocketMarker | null = null;
    let bestScore = Infinity;
    for (const marker of this.openSockets()) {
      const d = rayPointDistance(ray, marker.pos);
      if (d > this.config.socketPickRadius) continue;
      const score = d + rayClosestT(ray, marker.pos) * 0.001; // prefer nearer hits on ties
      if (score < bestScore) { bestScore = score; best = marker; }
    }
    return best;
  }

  /** The pipe whose surface the ray passes closest to, within pick slop. */
  pickPipe(ray: BuildRay): { structureId: string; pipeId: string } | null {
    let best: { structureId: string; pipeId: string } | null = null;
    let bestD = Infinity;
    let bestLength = Infinity;
    const STUB_TIE = 0.02;
    for (const s of this.structures.values()) {
      for (const pipe of s.pipes.values()) {
        const a = this.socketWorld(s, { id: '', pipeId: pipe.id, kind: 'end', t: 0 });
        const b = this.socketWorld(s, { id: '', pipeId: pipe.id, kind: 'end', t: 1 });
        const d = raySegmentDistance(ray, a, b) - pipe.diameter / 2;
        if (d < this.config.pipePickSlop
          && (d < bestD - STUB_TIE || (Math.abs(d - bestD) <= STUB_TIE && pipe.length < bestLength))) {
          bestD = d;
          bestLength = pipe.length;
          best = { structureId: s.id, pipeId: pipe.id };
        }
      }
    }
    return best;
  }

  /**
   * Canonical continuation directions at a socket (world space).
   *
   * Sources, merged and de-duplicated:
   *  - per-pipe fitting angles for EVERY pipe meeting the anchor point
   *    (straight extension, perpendiculars, gentle 45° bends; mid sockets
   *    perpendiculars only) — at a corner all member pipes contribute;
   *  - a world-aligned lattice (±X/±Y/±Z plus the four 45° risers each way),
   *    so world-vertical/horizontal is ALWAYS aimable no matter how the
   *    anchor pipe is oriented.
   *
   * Directions already occupied by a pipe body at the point are removed —
   * you cannot run a new pipe through an existing one.
   */
  candidateDirections(structure: Structure, socket: Socket): Vec3[] {
    const junction = this.junctionOf(structure, socket.id);
    const memberSockets: Socket[] = junction
      ? junction.socketIds
        .map((id) => resolveSocket(structure, id))
        .filter((entry): entry is Socket => entry !== null)
      : [socket];

    const raw: Vec3[] = [];
    const occupied: Vec3[] = [];
    for (const member of memberSockets) {
      const pipe = structure.pipes.get(member.pipeId);
      if (!pipe) continue;
      const worldQuat = quatMul(structure.root.quat, pipe.pose.quat);
      const u = normalize(rotateVector(worldQuat, [1, 0, 0]) as Vec3);
      const v = normalize(rotateVector(worldQuat, [0, 0, 1]) as Vec3);
      const out = this.socketWorldAxis(structure, member);
      const perpendicular = [u, scale(u, -1), v, scale(v, -1)];
      if (member.kind === 'mid') {
        raw.push(...perpendicular);
        occupied.push(out, scale(out, -1)); // the body runs both ways
      } else {
        raw.push(out, ...perpendicular, ...perpendicular.map((p) => normalize(add(out, p))));
        occupied.push(scale(out, -1)); // the body lies behind the socket
      }
    }
    for (const h of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as Vec3[]) {
      raw.push(h, normalize(add(h, [0, 1, 0])), normalize(add(h, [0, -1, 0])));
    }
    raw.push([0, 1, 0], [0, -1, 0]);

    const NEAR = 0.996; // ~5°
    const BLOCKED = 0.985; // ~10°
    const out: Vec3[] = [];
    for (const candidate of raw) {
      if (occupied.some((body) => dot(candidate, body) > BLOCKED)) continue;
      if (out.some((kept) => dot(candidate, kept) > NEAR)) continue;
      out.push(candidate);
    }
    return out;
  }

  /** Distance from a world point to the nearest pipe segment (∞ when empty). */
  private nearestPipeDistance(point: Vec3): number {
    let best = Infinity;
    for (const s of this.structures.values()) {
      for (const pipe of s.pipes.values()) {
        const a = this.socketWorld(s, { id: '', pipeId: pipe.id, kind: 'end', t: 0 });
        const b = this.socketWorld(s, { id: '', pipeId: pipe.id, kind: 'end', t: 1 });
        const ab = sub(b, a);
        const t = Math.max(0, Math.min(1, dot(sub(point, a), ab) / (dot(ab, ab) || 1)));
        best = Math.min(best, dist(point, add(a, scale(ab, t))));
      }
    }
    return best;
  }

  /** Centre + bounding radius of one structure (for the build camera). */
  bounds(structureId: string): { center: Vec3; radius: number } | null {
    const structure = this.structures.get(structureId);
    if (!structure || structure.pipes.size === 0) return null;
    const points: Vec3[] = [];
    for (const pipe of structure.pipes.values()) {
      points.push(
        this.socketWorld(structure, { id: '', pipeId: pipe.id, kind: 'end', t: 0 }),
        this.socketWorld(structure, { id: '', pipeId: pipe.id, kind: 'end', t: 1 }),
      );
    }
    const center = scale(points.reduce((acc, p) => add(acc, p), [0, 0, 0] as Vec3), 1 / points.length);
    const radius = points.reduce((max, p) => Math.max(max, dist(center, p)), 0.5);
    return { center, radius };
  }

  private junctionOf(structure: Structure, socketId: string) {
    for (const junction of structure.junctions.values()) {
      if (junction.socketIds.includes(socketId)) return junction;
    }
    return null;
  }

  /** Would running a new pipe along `dir` keep this joint a catalogue fitting? */
  private wouldBeBuildable(structure: Structure, socket: Socket, dir: Vec3): boolean {
    const junction = this.junctionOf(structure, socket.id);
    let existing: Vec3[];
    if (junction) {
      existing = junctionDirs(structure, junction)
        .map((d) => normalize(rotateVector(structure.root.quat, d) as Vec3));
    } else if (socket.kind === 'mid') {
      const axis = this.socketWorldAxis(structure, socket);
      existing = [axis, scale(axis, -1)];
    } else {
      existing = [this.socketWorldAxis(structure, socket)];
    }
    // the new pipe's socket at the joint faces back along the run
    return classifyFitting([...existing, scale(normalize(dir), -1)]) !== 'generic';
  }

  /** Ghost + snap state for the current pointer, without mutating anything. */
  hover(ray: BuildRay, ground: GroundHit | null): BuildHover {
    const socket = this.pickSocket(ray);
    if (!this.anchor) {
      if (socket) return { socket, ghost: null, face: null };
      const face = this.pickFace(ray);
      if (face) return { socket: null, ghost: null, face };
      if (ground) {
        const start: Vec3 = [ground.x, ground.y, ground.z];
        return {
          socket: null, face: null,
          ghost: {
            start, end: add(start, [0, this.config.defaultLength, 0]),
            radius: PVC.diameter / 2, ok: true, irl: true,
          },
        };
      }
      return { socket: null, ghost: null, face: null };
    }

    const anchored = this.resolveAnchor();
    if (!anchored) { this.anchor = null; return { socket: null, ghost: null, face: null }; }
    const { structure, socket: anchorSocket } = anchored;
    const anchorPos = this.socketWorld(structure, anchorSocket);

    // aiming at another open socket → exact bridge pipe
    if (socket && socket.socketId !== anchorSocket.id) {
      const sameStructure = socket.structureId === structure.id;
      const length = dist(anchorPos, socket.pos);
      const ok = sameStructure && length >= PVC.minLength && length <= PVC.maxLength;
      return {
        socket, face: null,
        ghost: {
          start: anchorPos, end: socket.pos, radius: PVC.diameter / 2, ok, irl: true,
          reason: !sameStructure ? 'bridging separate structures lands in a later turn'
            : !ok ? 'bridge length out of range' : undefined,
        },
      };
    }

    // Free aim. A 2D pointer under-determines a 3D direction, so: the free
    // direction points from the anchor to the pointer ray at the anchor's
    // camera distance (a point on the view sphere — intuitive under any camera
    // angle); if a canonical fitting direction lies within snapCaptureDeg of
    // it, snap to that candidate and slide the length along its axis to the
    // ray's closest approach.
    const viewPoint = add(ray.origin, scale(ray.dir, dist(anchorPos, ray.origin)));
    const freeDir = normalize(sub(viewPoint, anchorPos));
    const { dir, irl, snapped } = this.snapDirection(structure, anchorSocket, freeDir);
    const rawLength = snapped
      ? lineClosestParamToRay(anchorPos, dir, ray)
      : dist(viewPoint, anchorPos);
    const sibling = this.siblingLengths().reduce<number | null>((best, candidate) => {
      if (Math.abs(candidate - rawLength) > this.config.siblingMatchTolerance) return best;
      return best === null || Math.abs(candidate - rawLength) < Math.abs(best - rawLength) ? candidate : best;
    }, null);
    const length = Math.min(PVC.maxLength, Math.max(PVC.minLength, sibling
      ?? Math.round(Math.max(this.config.lengthSnap, rawLength) / this.config.lengthSnap) * this.config.lengthSnap));
    return {
      socket: null, face: null,
      ghost: {
        start: anchorPos, end: add(anchorPos, scale(dir, length)),
        radius: PVC.diameter / 2, ok: true, irl, matched: sibling !== null,
      },
    };
  }

  /**
   * Planar frame cycle under the pointer: ray∩face-plane inside the polygon.
   * Only meaningful while idle — an anchored ghost owns the pointer.
   */
  pickFace(ray: BuildRay): FaceHover | null {
    let best: { face: FaceHover; t: number } | null = null;
    for (const structure of this.structures.values()) {
      for (const detected of findFaces(structure)) {
        const polygon = detected.junctionIds.map((id) => {
          const local = structure.junctions.get(id)!.position;
          return add(structure.root.pos, rotateVector(structure.root.quat, local) as Vec3);
        });
        const normal = normalize(rotateVector(structure.root.quat, detected.normal) as Vec3);
        const centroid = add(structure.root.pos, rotateVector(structure.root.quat, detected.centroid) as Vec3);
        const denom = dot(ray.dir, normal);
        if (Math.abs(denom) < 1e-4) continue;
        const t = dot(sub(centroid, ray.origin), normal) / denom;
        if (t <= 0 || (best && t >= best.t)) continue;
        const hit = add(ray.origin, scale(ray.dir, t));
        if (!pointInPolygon(hit, polygon, normal)) continue;
        const faceKey = [...detected.junctionIds].sort().join('|');
        const hasFabric = structure.fabricFaces.some((f) => [...f.cycleJunctionIds].sort().join('|') === faceKey);
        best = { t, face: { structureId: structure.id, faceKey, polygon, hasFabric } };
      }
    }
    return best?.face ?? null;
  }

  /** Toggle fabric on the face under the pointer (returns null off-face). */
  planFabric(ray: BuildRay): PlannedBuild | null {
    const structuresById = this.structures;
    let bestFace: FaceHover | null = this.pickFace(ray);
    if (!bestFace) return null;
    const structure = structuresById.get(bestFace.structureId)!;
    const existing = structure.fabricFaces.find(
      (f) => [...f.cycleJunctionIds].sort().join('|') === bestFace!.faceKey);
    if (existing) {
      if (existing.pattern === 'gate') {
        return {
          kind: 'fabric', structureId: structure.id, mutates: true,
          ops: [
            { kind: 'removeFabric', faceId: existing.id },
            { kind: 'addFabric', face: { ...existing, pattern: 'open' } },
          ],
        };
      }
      return { kind: 'fabric', structureId: structure.id, ops: [{ kind: 'removeFabric', faceId: existing.id }], mutates: true };
    }
    const detected = findFaces(structure).find(
      (f) => [...f.junctionIds].sort().join('|') === bestFace!.faceKey);
    if (!detected) return null;
    const anyPipe = [...structure.pipes.values()][0];
    const face = makeFabricFace(`fab${++this.fabricCounter}`, detected, (anyPipe?.diameter ?? PVC.diameter) / 2);
    return { kind: 'fabric', structureId: structure.id, ops: [{ kind: 'addFabric', face }], mutates: true };
  }

  /** Decide what a click would do. Mutating plans are applied via apply(). */
  plan(
    ray: BuildRay, ground: GroundHit | null,
    opts: { delete?: boolean; confirmFar?: boolean } = {},
  ): PlannedBuild | null {
    if (opts.delete) {
      const hit = this.pickPipe(ray);
      return hit ? { kind: 'delete', ...hit, mutates: true } : null;
    }
    const hoverState = this.hover(ray, ground);

    if (!this.anchor) {
      if (hoverState.socket) {
        return { kind: 'anchor', structureId: hoverState.socket.structureId, socketId: hoverState.socket.socketId, mutates: false };
      }
      if (ground) {
        // Misclick guards. Within arm's reach of a pipe = a missed socket,
        // never a new build. Anywhere else, once structures exist, starting a
        // NEW structure takes a confirming second click on the same spot —
        // in the zoomed build view most stray clicks graze ground you did
        // not mean, and an unwanted structure is worse than one extra click.
        const nearest = this.nearestPipeDistance([ground.x, ground.y, ground.z]);
        if (nearest < 1.2) {
          return { kind: 'reject', reason: 'too close to an existing structure — click one of its sockets or corners instead', mutates: false };
        }
        if (this.structures.size > 0 && !opts.confirmFar) {
          return {
            kind: 'reject', confirmable: true, mutates: false,
            reason: 'click the same spot again to start a separate structure there',
          };
        }
        return { kind: 'ground', structure: this.groundStructure(ground), mutates: true };
      }
      return null;
    }

    const anchored = this.resolveAnchor();
    if (!anchored) return { kind: 'release', mutates: false };
    if (hoverState.socket?.socketId === anchored.socket.id) return { kind: 'release', mutates: false };

    const ghost = hoverState.ghost;
    if (!ghost || !ghost.ok) return null;
    const ops = this.pipeOps(anchored.structure, anchored.socket, ghost, hoverState.socket);
    return { kind: 'pipe', structureId: anchored.structure.id, ops, mutates: true };
  }

  /** Execute a mutating plan (editor snapshots history first). */
  apply(planned: PlannedBuild): void {
    switch (planned.kind) {
      case 'anchor':
        this.anchor = { structureId: planned.structureId, socketId: planned.socketId };
        return;
      case 'release':
        this.anchor = null;
        return;
      case 'ground':
        this.structures.set(planned.structure.id, planned.structure);
        return;
      case 'fabric': {
        const structure = this.structures.get(planned.structureId);
        if (structure) applyOps(structure, planned.ops);
        return;
      }
      case 'pipe': {
        const structure = this.structures.get(planned.structureId);
        if (!structure) return;
        applyOps(structure, planned.ops);
        // continue building from the new pipe's far end
        const addOp = planned.ops.find((op) => op.kind === 'addPipe');
        const connectedFar = planned.ops.filter((op) => op.kind === 'connect').length > 1;
        this.anchor = addOp && addOp.kind === 'addPipe' && !connectedFar
          ? { structureId: structure.id, socketId: `${addOp.pipe.id}:end1` }
          : null;
        return;
      }
      case 'delete': {
        const structure = this.structures.get(planned.structureId);
        if (!structure) return;
        applyOps(structure, [{ kind: 'removePipe', pipeId: planned.pipeId }]);
        if (this.anchor?.structureId === structure.id
          && this.anchor.socketId.startsWith(`${planned.pipeId}:`)) this.anchor = null;
        if (structure.pipes.size === 0) this.structures.delete(structure.id);
        return;
      }
    }
  }

  // -------------------------------------------------------------------------

  private resolveAnchor(): { structure: Structure; socket: Socket } | null {
    if (!this.anchor) return null;
    const structure = this.structures.get(this.anchor.structureId);
    const socket = structure ? resolveSocket(structure, this.anchor.socketId) : null;
    return structure && socket ? { structure, socket } : null;
  }

  /** New single-pipe structure standing vertically on the terrain hit. */
  private groundStructure(ground: GroundHit): Structure {
    const structure = emptyStructure(`st${++this.structureCounter}`, {
      pos: [ground.x, ground.y, ground.z], quat: [0, 0, 0, 1],
    });
    const pipe: Pipe = {
      id: `p${++this.pipeCounter}`,
      length: this.config.defaultLength,
      diameter: PVC.diameter,
      pose: { pos: [0, this.config.defaultLength / 2, 0], quat: [0, 0, 0, 1] },
    };
    structure.pipes.set(pipe.id, pipe);
    return structure;
  }

  /** Ops for a committed ghost: addPipe + connect(anchor) [+ connect(far)]. */
  private pipeOps(
    structure: Structure, anchorSocket: Socket, ghost: GhostPipe, farSocket: SocketMarker | null,
  ): GraphOp[] {
    const worldDir = normalize(sub(ghost.end, ghost.start));
    const length = dist(ghost.start, ghost.end);
    const localDir = rotateInv(structure.root.quat, worldDir);
    const localStart = rotateInv(structure.root.quat, sub(ghost.start, structure.root.pos));
    const pipe: Pipe = {
      id: `p${++this.pipeCounter}`,
      length,
      diameter: PVC.diameter,
      pose: {
        pos: add(localStart, scale(localDir, length / 2)),
        quat: quatFromTo([0, 1, 0], localDir),
      },
    };
    const ops: GraphOp[] = [
      { kind: 'addPipe', pipe },
      { kind: 'connect', socketA: anchorSocket.id, socketB: `${pipe.id}:end0` },
    ];
    if (farSocket && farSocket.structureId === structure.id) {
      ops.push({ kind: 'connect', socketA: farSocket.socketId, socketB: `${pipe.id}:end1` });
    }
    return ops;
  }

  /** Snap an aim direction to the nearest candidate; IRL judged per joint. */
  private snapDirection(
    structure: Structure, socket: Socket, aim: Vec3,
  ): { dir: Vec3; irl: boolean; snapped: boolean } {
    let best: Vec3 | null = null;
    let bestAngle = Infinity;
    for (const candidate of this.candidateDirections(structure, socket)) {
      const angle = Math.acos(Math.max(-1, Math.min(1, dot(candidate, aim)))) * 180 / Math.PI;
      if (angle < bestAngle) { bestAngle = angle; best = candidate; }
    }
    const snapped = best !== null && bestAngle <= this.config.snapCaptureDeg;
    const dir = snapped ? best! : aim;
    return { dir, irl: this.wouldBeBuildable(structure, socket, dir), snapped };
  }

  // --- keyboard aiming ------------------------------------------------------

  /** All candidate directions at the current anchor (empty when idle). */
  aimCandidates(): Vec3[] {
    const anchored = this.resolveAnchor();
    return anchored ? this.candidateDirections(anchored.structure, anchored.socket) : [];
  }

  /** Unique, sorted pipe lengths in the anchored structure. */
  siblingLengths(): number[] {
    const anchored = this.resolveAnchor();
    if (!anchored) return [];
    return [...new Set([...anchored.structure.pipes.values()].map((pipe) => Number(pipe.length.toFixed(6))))]
      .sort((a, b) => a - b);
  }

  /** Ghost along an explicit direction — the arrow-key aiming path. */
  ghostAt(dir: Vec3, length: number): GhostPipe | null {
    const anchored = this.resolveAnchor();
    if (!anchored) return null;
    const unit = normalize(dir);
    const start = this.socketWorld(anchored.structure, anchored.socket);
    const snapped = Math.min(PVC.maxLength, Math.max(PVC.minLength,
      Math.round(length / this.config.lengthSnap) * this.config.lengthSnap));
    const matched = this.siblingLengths().some((candidate) => Math.abs(candidate - snapped) < 1e-6);
    return {
      start, end: add(start, scale(unit, snapped)), radius: PVC.diameter / 2,
      ok: true, irl: this.wouldBeBuildable(anchored.structure, anchored.socket, unit), matched,
    };
  }

  /** Commit plan for a keyboard-aimed ghost. */
  planGhost(dir: Vec3, length: number): PlannedBuild | null {
    const anchored = this.resolveAnchor();
    const ghost = this.ghostAt(dir, length);
    if (!anchored || !ghost) return null;
    return {
      kind: 'pipe', structureId: anchored.structure.id,
      ops: this.pipeOps(anchored.structure, anchored.socket, ghost, null), mutates: true,
    };
  }
}

export type AimKey = 'up' | 'down' | 'left' | 'right';

/** Cycle to the next exact sibling length, wrapping at the end. */
export function nextSiblingLength(lengths: readonly number[], current: number): number | null {
  if (lengths.length === 0) return null;
  return lengths.find((length) => length > current + 1e-6) ?? lengths[0];
}

const ELEVATION_BUCKET = Math.PI / 12; // 15°

/**
 * Arrow-key navigation over a candidate set, organized the way a builder
 * thinks: candidates group into elevation rings (down / 45° down / level /
 * 45° up / up); ↑/↓ step between rings keeping the closest heading, ←/→
 * rotate within the current ring. `current` is where the ghost points now
 * (any direction — it is first matched to its nearest candidate).
 */
export function nextAimDirection(candidates: readonly Vec3[], current: Vec3, key: AimKey): Vec3 | null {
  if (candidates.length === 0) return null;
  const elevation = (d: Vec3): number => Math.asin(Math.max(-1, Math.min(1, d[1])));
  const azimuth = (d: Vec3): number => Math.atan2(d[0], d[2]);
  const ringOf = (d: Vec3): number => Math.round(elevation(d) / ELEVATION_BUCKET);
  const azimuthGap = (a: number, b: number): number => {
    const gap = Math.abs(a - b) % (2 * Math.PI);
    return gap > Math.PI ? 2 * Math.PI - gap : gap;
  };

  const unit = normalize(current);
  let reference = candidates[0];
  for (const candidate of candidates) {
    if (dot(candidate, unit) > dot(reference, unit)) reference = candidate;
  }

  const rings = new Map<number, Vec3[]>();
  for (const candidate of candidates) {
    const ring = ringOf(candidate);
    rings.set(ring, [...(rings.get(ring) ?? []), candidate]);
  }
  const ringKeys = [...rings.keys()].sort((a, b) => a - b);
  const referenceRing = ringOf(reference);

  if (key === 'up' || key === 'down') {
    const index = ringKeys.indexOf(referenceRing);
    const nextIndex = key === 'up' ? index + 1 : index - 1;
    if (nextIndex < 0 || nextIndex >= ringKeys.length) return reference; // already at the pole
    const ring = rings.get(ringKeys[nextIndex])!;
    let best = ring[0];
    for (const candidate of ring) {
      if (azimuthGap(azimuth(candidate), azimuth(reference)) < azimuthGap(azimuth(best), azimuth(reference))) {
        best = candidate;
      }
    }
    return best;
  }

  const ring = [...rings.get(referenceRing)!].sort((a, b) => azimuth(a) - azimuth(b));
  if (ring.length === 1) return ring[0];
  const position = ring.findIndex((candidate) => candidate === reference);
  const step = key === 'right' ? 1 : -1;
  return ring[(position + step + ring.length) % ring.length];
}

/** Winding-free crossing test: is `p` (on the polygon's plane) inside it? */
function pointInPolygon(p: Vec3, polygon: readonly Vec3[], normal: Vec3): boolean {
  // build an in-plane 2D basis
  const seed: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
  const u = normalize(cross(seed, normal));
  const v = cross(normal, u);
  const px = dot(p, u), py = dot(p, v);
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = dot(polygon[i], u), yi = dot(polygon[i], v);
    const xj = dot(polygon[j], u), yj = dot(polygon[j], v);
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Param s ≥ 0 on the half-line J + s·d closest to the ray (o + t·r, t ≥ 0). */
function lineClosestParamToRay(J: Vec3, d: Vec3, ray: BuildRay): number {
  const w = sub(J, ray.origin);
  const b = dot(d, ray.dir);
  const denominator = 1 - b * b;
  if (Math.abs(denominator) < 1e-6) return 1; // parallel: keep a sane default
  const dw = dot(d, w), rw = dot(ray.dir, w);
  return Math.max(0, (b * rw - dw) / denominator);
}
