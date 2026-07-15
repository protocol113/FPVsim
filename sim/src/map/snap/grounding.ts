/**
 * Grounding validation — no floating pieces. A structure is finalizeable only
 * when every pipe is reachable (through connected pipes) from a pipe that
 * touches the ground. Editing while floating is always allowed; only finalize
 * requires grounding (or an explicit sim-only override upstream).
 */
import { rotateVector } from '../course-transform';
import { PVC, socketPos, type Pipe, type Structure } from './graph';
import { pipeAdjacency } from './topology';
import { add, type Vec3 } from './vec';

const GROUND_EPS = 0.02; // m

/** Apply the structure root transform to a local point → world space. */
function toWorld(structure: Structure, local: Vec3): Vec3 {
  return add(structure.root.pos, rotateVector(structure.root.quat, local) as Vec3);
}

/** Lowest world-Y the pipe's surface reaches (ends ∓ radius, conservative). */
export function pipeLowestY(structure: Structure, pipe: Pipe): number {
  const a = toWorld(structure, socketPos(pipe, 0));
  const b = toWorld(structure, socketPos(pipe, 1));
  return Math.min(a[1], b[1]) - pipe.diameter / 2;
}

export interface GroundingResult {
  grounded: Set<string>;
  reachable: Set<string>;
  floating: Set<string>;
  isFinalizeable: boolean;
}

export function evaluateGrounding(structure: Structure, groundEps = GROUND_EPS): GroundingResult {
  const grounded = new Set<string>();
  for (const pipe of structure.pipes.values()) {
    if (pipeLowestY(structure, pipe) <= groundEps) grounded.add(pipe.id);
  }

  const adj = pipeAdjacency(structure);
  const reachable = new Set<string>(grounded);
  const queue = [...grounded];
  while (queue.length) {
    const p = queue.shift()!;
    for (const n of adj.get(p) ?? []) {
      if (!reachable.has(n)) { reachable.add(n); queue.push(n); }
    }
  }

  const floating = new Set<string>();
  for (const id of structure.pipes.keys()) if (!reachable.has(id)) floating.add(id);

  return { grounded, reachable, floating, isFinalizeable: floating.size === 0 && structure.pipes.size > 0 };
}

export { PVC };
