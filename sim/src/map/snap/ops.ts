/**
 * GraphOps — the single mutation entry point. Every user action becomes an op;
 * `applyOp` mutates the structure and RETURNS its inverse, so a caller can push
 * the inverse onto an op stack OR (as this editor does) snapshot around it. Ops
 * are the substrate for mirror duplication and deterministic tests.
 *
 * Note (integration plan §deviations): the editor's undo is snapshot-based, so
 * these inverses are used for mirroring and testing rather than a bespoke op
 * stack.
 */
import {
  midSocket, PVC, resolveSocket, socketPos, type FabricFace, type Junction,
  type Pipe, type Pose, type Socket, type Structure,
} from './graph';
import { mid, near, type Vec3 } from './vec';

export type GraphOp =
  | { kind: 'addPipe'; pipe: Pipe }
  | { kind: 'removePipe'; pipeId: string; restore?: { pipe: Pipe; memberships: string[] } }
  | { kind: 'setLength'; pipeId: string; length: number; prev?: number }
  | { kind: 'movePipe'; pipeId: string; pose: Pose; prev?: Pose }
  | { kind: 'connect'; socketA: string; socketB: string; createdJunction?: string }
  | { kind: 'disconnect'; socketId: string; prev?: { junctionId: string } }
  | { kind: 'addFabric'; face: FabricFace }
  | { kind: 'removeFabric'; faceId: string; prev?: FabricFace };

let junctionCounter = 0;
export function resetJunctionCounter(n = 0): void { junctionCounter = n; } // deterministic tests
function nextJunctionId(): string { return `j${junctionCounter++}`; }

/** Ensure a socket sits in a junction, creating/merging as needed. Returns id. */
function attachSocket(structure: Structure, socketId: string, atPos: Vec3): string {
  // already in a junction?
  for (const j of structure.junctions.values()) {
    if (j.socketIds.includes(socketId)) return j.id;
  }
  // coincident existing junction?
  for (const j of structure.junctions.values()) {
    if (near(j.position, atPos, PVC.junctionEps)) { j.socketIds.push(socketId); return j.id; }
  }
  const junction: Junction = { id: nextJunctionId(), position: atPos, socketIds: [socketId] };
  structure.junctions.set(junction.id, junction);
  return junction.id;
}

function socketWorldLike(structure: Structure, socket: Socket): Vec3 {
  const pipe = structure.pipes.get(socket.pipeId)!;
  return socketPos(pipe, socket.t);
}

function removeSocketFromJunctions(structure: Structure, socketId: string): void {
  for (const j of [...structure.junctions.values()]) {
    const i = j.socketIds.indexOf(socketId);
    if (i >= 0) {
      j.socketIds.splice(i, 1);
      if (j.socketIds.length === 0) structure.junctions.delete(j.id);
    }
  }
}

/** Apply an op in place; return the inverse op (capturing any prior state). */
export function applyOp(structure: Structure, op: GraphOp): GraphOp {
  switch (op.kind) {
    case 'addPipe': {
      structure.pipes.set(op.pipe.id, op.pipe);
      return { kind: 'removePipe', pipeId: op.pipe.id };
    }
    case 'removePipe': {
      const pipe = structure.pipes.get(op.pipeId);
      if (!pipe) return op;
      const memberships: string[] = [];
      for (const j of structure.junctions.values()) {
        for (const sid of j.socketIds) if (sid.startsWith(`${op.pipeId}:`)) memberships.push(sid);
      }
      for (const sid of memberships) removeSocketFromJunctions(structure, sid);
      structure.pipes.delete(op.pipeId);
      // A junction left with one socket is a deletion artifact: dissolve it so
      // the survivor's socket reads as OPEN again (snappable, marker shown).
      for (const j of [...structure.junctions.values()]) {
        if (j.socketIds.length < 2) structure.junctions.delete(j.id);
      }
      // drop fabric faces that referenced now-gone junctions
      structure.fabricFaces = structure.fabricFaces.filter((f) =>
        f.cycleJunctionIds.every((jid) => structure.junctions.has(jid)));
      return { kind: 'addPipe', pipe }; // memberships restored by subsequent connect ops in a composite
    }
    case 'setLength': {
      const pipe = structure.pipes.get(op.pipeId);
      if (!pipe) return op;
      const prev = pipe.length;
      pipe.length = Math.max(PVC.minLength, Math.min(PVC.maxLength, op.length));
      return { kind: 'setLength', pipeId: op.pipeId, length: prev };
    }
    case 'movePipe': {
      const pipe = structure.pipes.get(op.pipeId);
      if (!pipe) return op;
      const prev = { pos: [...pipe.pose.pos] as Vec3, quat: [...pipe.pose.quat] as [number, number, number, number] };
      pipe.pose = { pos: [...op.pose.pos] as Vec3, quat: [...op.pose.quat] as [number, number, number, number] };
      return { kind: 'movePipe', pipeId: op.pipeId, pose: prev };
    }
    case 'connect': {
      const a = resolveSocket(structure, op.socketA);
      const b = resolveSocket(structure, op.socketB);
      if (!a || !b) return op;
      const posA = socketWorldLike(structure, a);
      const posB = socketWorldLike(structure, b);
      const jid = attachSocket(structure, op.socketA, posA);
      // merge B into A's junction at their shared point
      const j = structure.junctions.get(jid)!;
      if (!j.socketIds.includes(op.socketB)) j.socketIds.push(op.socketB);
      j.position = mid(posA, posB);
      return { kind: 'disconnect', socketId: op.socketB, prev: { junctionId: jid } };
    }
    case 'disconnect': {
      removeSocketFromJunctions(structure, op.socketId);
      return { kind: 'connect', socketA: op.socketId, socketB: op.socketId };
    }
    case 'addFabric': {
      structure.fabricFaces.push(op.face);
      return { kind: 'removeFabric', faceId: op.face.id };
    }
    case 'removeFabric': {
      const face = structure.fabricFaces.find((f) => f.id === op.faceId);
      structure.fabricFaces = structure.fabricFaces.filter((f) => f.id !== op.faceId);
      return face ? { kind: 'addFabric', face } : op;
    }
  }
}

/** Apply a sequence, returning inverses in reverse order (composite undo). */
export function applyOps(structure: Structure, ops: GraphOp[]): GraphOp[] {
  const inverses: GraphOp[] = [];
  for (const op of ops) inverses.unshift(applyOp(structure, op));
  return inverses;
}

/** Mid-socket helper for callers building tee/cross connects. */
export function midSocketId(structure: Structure, pipeId: string, k: number): string | null {
  const pipe = structure.pipes.get(pipeId);
  return pipe ? midSocket(pipe, k).id : null;
}
