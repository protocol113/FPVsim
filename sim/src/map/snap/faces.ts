/**
 * Planar-cycle detection for fabric fill. Finds a cycle basis of the
 * junction/pipe graph (fundamental cycles from a spanning forest — a valid
 * basis; structures are small so this is ample), then keeps cycles that are
 * near-planar and 3–8 junctions long. Cached by the caller; invalidate only on
 * topology change.
 */
import { type FabricFace, type Structure } from './graph';
import { junctionAdjacency } from './topology';
import { cross, dot, normalize, sub, type Vec3 } from './vec';

const PLANARITY_EPS = 0.05; // m — max out-of-plane deviation
const MIN_CYCLE = 3;
const MAX_CYCLE = 8;

export interface DetectedFace {
  junctionIds: string[];
  normal: Vec3;
  centroid: Vec3;
}

/** Best-fit plane normal + centroid for a set of local points (Newell). */
export function bestFitPlane(points: Vec3[]): { normal: Vec3; centroid: Vec3 } {
  const centroid: Vec3 = [0, 0, 0];
  for (const p of points) { centroid[0] += p[0]; centroid[1] += p[1]; centroid[2] += p[2]; }
  const n = points.length || 1;
  centroid[0] /= n; centroid[1] /= n; centroid[2] /= n;
  // Newell's method — robust normal for a (possibly non-convex) polygon
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const normal = normalize([nx, ny, nz]);
  return { normal: Math.hypot(...normal) > 0 ? normal : fallbackNormal(points), centroid };
}

function fallbackNormal(points: Vec3[]): Vec3 {
  for (let i = 1; i < points.length - 1; i++) {
    const n = cross(sub(points[i], points[0]), sub(points[i + 1], points[0]));
    if (Math.hypot(...n) > 1e-6) return normalize(n);
  }
  return [0, 1, 0];
}

function maxPlaneDeviation(points: Vec3[], normal: Vec3, centroid: Vec3): number {
  let max = 0;
  for (const p of points) max = Math.max(max, Math.abs(dot(sub(p, centroid), normal)));
  return max;
}

/** Fundamental cycles of the junction graph via a BFS spanning forest. */
export function cycleBasis(structure: Structure): string[][] {
  const adj = junctionAdjacency(structure);
  const parent = new Map<string, string | null>();
  const parentEdge = new Map<string, string>(); // junctionId → pipeId to parent
  const depth = new Map<string, number>();
  const visited = new Set<string>();
  const usedTreeEdge = new Set<string>();
  const cycles: string[][] = [];

  for (const start of adj.keys()) {
    if (visited.has(start)) continue;
    parent.set(start, null); depth.set(start, 0); visited.add(start);
    const queue = [start];
    while (queue.length) {
      const u = queue.shift()!;
      for (const { pipeId, other: v } of adj.get(u)!) {
        if (!visited.has(v)) {
          visited.add(v); parent.set(v, u); parentEdge.set(v, pipeId);
          depth.set(v, depth.get(u)! + 1); usedTreeEdge.add(pipeId); queue.push(v);
        } else if (!usedTreeEdge.has(pipeId)) {
          usedTreeEdge.add(pipeId); // avoid emitting the same non-tree edge twice
          const cyc = treePathCycle(u, v, parent, depth);
          if (cyc) cycles.push(cyc);
        }
      }
    }
  }
  return cycles;
}

/** Junction cycle formed by the tree path u↔v plus the closing edge. */
function treePathCycle(
  u: string, v: string, parent: Map<string, string | null>, depth: Map<string, number>,
): string[] | null {
  const up: string[] = [], vp: string[] = [];
  let a = u, b = v;
  while (depth.get(a)! > depth.get(b)!) { up.push(a); a = parent.get(a)!; }
  while (depth.get(b)! > depth.get(a)!) { vp.push(b); b = parent.get(b)!; }
  while (a !== b) { up.push(a); vp.push(b); a = parent.get(a)!; b = parent.get(b)!; if (!a || !b) return null; }
  return [...up, a, ...vp.reverse()];
}

/** Planar cycles suitable for a fabric face. */
export function findFaces(structure: Structure): DetectedFace[] {
  const out: DetectedFace[] = [];
  const seen = new Set<string>();
  for (const cycle of cycleBasis(structure)) {
    if (cycle.length < MIN_CYCLE || cycle.length > MAX_CYCLE) continue;
    const key = [...cycle].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const pts = cycle.map((jid) => structure.junctions.get(jid)!.position);
    const { normal, centroid } = bestFitPlane(pts);
    if (maxPlaneDeviation(pts, normal, centroid) < PLANARITY_EPS) {
      out.push({ junctionIds: cycle, normal, centroid });
    }
  }
  return out;
}

/** Build a FabricFace record for a detected cycle (default gate look). */
export function makeFabricFace(id: string, face: DetectedFace, radius: number): FabricFace {
  return { id, cycleJunctionIds: face.junctionIds, color: '#e8622a', pattern: 'gate', inset: radius };
}
