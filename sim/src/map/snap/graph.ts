/**
 * Structure graph — the single source of truth for a snap-together PVC build.
 * Meshes, colliders, fittings, fabric, and serialization all DERIVE from this;
 * never let derived state drift — mutate the graph (via ops.ts), then rebuild
 * the affected derived pieces.
 *
 * Frames: everything is structure-local; `Structure.root` places the whole
 * build in the track world. A pipe's local axis is +Y (matching the sim's
 * cylinder collider, whose axis is local Y), running from -length/2 to
 * +length/2 through the pipe's centre.
 */
import { rotateVector } from '../course-transform';
import { add, normalize, scale, type Vec3 } from './vec';

export type Quat = [number, number, number, number]; // [x, y, z, w]

export interface Pose {
  pos: Vec3;
  quat: Quat;
}

export interface Pipe {
  id: string;
  length: number; // m, parametric
  diameter: number; // m, OD (from shared config)
  pose: Pose;
}

export type SocketKind = 'end' | 'mid';

export interface Socket {
  id: string; // stable: `${pipeId}:end0` | `${pipeId}:end1` | `${pipeId}:mid:${k}`
  pipeId: string;
  kind: SocketKind;
  t: number; // 0 | 1 for ends; mid fraction in (0,1)
}

export type FittingType =
  | 'coupler' | 'elbow90' | 'elbow45' | 'tee' | 'sideOutletElbow'
  | 'cross' | 'fourWayTee' | 'fiveWay' | 'sixWay' | 'endCap' | 'generic';

export interface FittingResolution {
  type: FittingType;
  orientation: Quat;
  irlBuildable: boolean; // false ⇒ 'generic' render + warning badge
}

export interface Junction {
  id: string;
  position: Vec3;
  socketIds: string[];
}

export interface FabricFace {
  id: string;
  cycleJunctionIds: string[];
  color: string;
  /** open = editor-visible, raceable checkpoint with no flight collision/render. */
  pattern: 'solid' | 'checkered' | 'gate' | 'open';
  inset: number;
}

export interface Attachment {
  id: string;
  pipeId: string;
  t: number;
  type: 'flag' | 'banner';
  size: number;
  color: string;
}

export interface Structure {
  id: string;
  pipes: Map<string, Pipe>;
  junctions: Map<string, Junction>;
  fabricFaces: FabricFace[];
  attachments: Attachment[];
  root: Pose;
}

export const IDENTITY_QUAT: Quat = [0, 0, 0, 1];

/** Default shared PVC config: 1" schedule-40 OD, quarter-metre mid interval. */
export const PVC = {
  diameter: 0.0334,
  midInterval: 0.25,
  junctionEps: 0.03, // sockets within 3 cm share a junction
  minLength: 0.1,
  maxLength: 6,
} as const;

export function emptyStructure(id: string, root: Pose = { pos: [0, 0, 0], quat: IDENTITY_QUAT }): Structure {
  return { id, pipes: new Map(), junctions: new Map(), fabricFaces: [], attachments: [], root };
}

// ---------------------------------------------------------------------------
// socket geometry — derived, never stored beyond the (id,kind,t) descriptor
// ---------------------------------------------------------------------------

/** Local-space position of a socket at parameter t along its pipe. */
export function socketPos(pipe: Pipe, t: number): Vec3 {
  const along = rotateVector(pipe.pose.quat, [0, (t - 0.5) * pipe.length, 0]) as Vec3;
  return add(pipe.pose.pos, along);
}

/** Outward unit direction a socket faces (where a connecting pipe extends). */
export function socketAxis(pipe: Pipe, socket: Socket): Vec3 {
  if (socket.kind === 'mid') return normalize(rotateVector(pipe.pose.quat, [0, 1, 0]) as Vec3);
  const sign = socket.t >= 1 ? 1 : -1;
  return normalize(rotateVector(pipe.pose.quat, [0, sign, 0]) as Vec3);
}

/** The two end sockets a fresh pipe always exposes. */
export function endSockets(pipe: Pipe): [Socket, Socket] {
  return [
    { id: `${pipe.id}:end0`, pipeId: pipe.id, kind: 'end', t: 0 },
    { id: `${pipe.id}:end1`, pipeId: pipe.id, kind: 'end', t: 1 },
  ];
}

/** Lazy mid sockets at the configured interval (not stored until connected). */
export function midSocketParams(pipe: Pipe, interval = PVC.midInterval): number[] {
  const n = Math.floor(pipe.length / interval);
  const out: number[] = [];
  for (let k = 1; k < n; k++) out.push((k * interval) / pipe.length);
  return out;
}

export function midSocket(pipe: Pipe, k: number, interval = PVC.midInterval): Socket {
  const t = (k * interval) / pipe.length;
  return { id: `${pipe.id}:mid:${k}`, pipeId: pipe.id, kind: 'mid', t };
}

/**
 * Directions meeting at a junction, for fitting classification. An END socket
 * contributes one outward direction; a MID socket contributes TWO (the pipe
 * passes straight through), so a tee resolves from 3 dirs and a cross from 4.
 */
export function junctionDirs(structure: Structure, junction: Junction): Vec3[] {
  const dirs: Vec3[] = [];
  for (const sid of junction.socketIds) {
    const socket = resolveSocket(structure, sid);
    if (!socket) continue;
    const pipe = structure.pipes.get(socket.pipeId);
    if (!pipe) continue;
    if (socket.kind === 'mid') {
      const axis = socketAxis(pipe, socket);
      dirs.push(axis, scale(axis, -1));
    } else {
      dirs.push(socketAxis(pipe, socket));
    }
  }
  return dirs;
}

/** Parse a socket id back into its descriptor (ids are the stable identity). */
export function resolveSocket(structure: Structure, socketId: string): Socket | null {
  const [pipeId, kind, kStr] = socketId.split(':');
  const pipe = structure.pipes.get(pipeId);
  if (!pipe) return null;
  if (kind === 'end0') return { id: socketId, pipeId, kind: 'end', t: 0 };
  if (kind === 'end1') return { id: socketId, pipeId, kind: 'end', t: 1 };
  if (kind === 'mid') return midSocket(pipe, Number(kStr));
  return null;
}
