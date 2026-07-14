/**
 * Graph topology helpers shared by face detection, grounding, and grouping.
 * The connectivity graph has junctions as vertices and pipes as edges: a pipe
 * is an edge when BOTH its ends belong to a junction. Open-ended pipes are
 * pendant edges (they still count for grounding reachability).
 */
import { endSockets, type Pipe, type Structure } from './graph';

/** socketId → junctionId for every connected socket. */
export function socketJunctionIndex(structure: Structure): Map<string, string> {
  const index = new Map<string, string>();
  for (const junction of structure.junctions.values()) {
    for (const sid of junction.socketIds) index.set(sid, junction.id);
  }
  return index;
}

/** The junction each pipe end connects to (null = open/live socket). */
export function pipeEndJunctions(
  structure: Structure, pipe: Pipe, index = socketJunctionIndex(structure),
): [string | null, string | null] {
  const [e0, e1] = endSockets(pipe);
  return [index.get(e0.id) ?? null, index.get(e1.id) ?? null];
}

/** Junction adjacency: junctionId → [{pipeId, other junctionId}] (edges only). */
export function junctionAdjacency(structure: Structure): Map<string, { pipeId: string; other: string }[]> {
  const index = socketJunctionIndex(structure);
  const adj = new Map<string, { pipeId: string; other: string }[]>();
  for (const jid of structure.junctions.keys()) adj.set(jid, []);
  for (const pipe of structure.pipes.values()) {
    const [a, b] = pipeEndJunctions(structure, pipe, index);
    if (a && b && a !== b) {
      adj.get(a)!.push({ pipeId: pipe.id, other: b });
      adj.get(b)!.push({ pipeId: pipe.id, other: a });
    }
  }
  return adj;
}

/** Pipe adjacency: two pipes are neighbours when they share a junction. */
export function pipeAdjacency(structure: Structure): Map<string, Set<string>> {
  const index = socketJunctionIndex(structure);
  const bySocketJunction = new Map<string, string[]>(); // junctionId → pipeIds
  for (const pipe of structure.pipes.values()) {
    for (const [, jid] of [endSockets(pipe)[0], endSockets(pipe)[1]].map((s) => [s, index.get(s.id) ?? null] as const)) {
      if (jid) (bySocketJunction.get(jid) ?? bySocketJunction.set(jid, []).get(jid)!).push(pipe.id);
    }
  }
  const adj = new Map<string, Set<string>>();
  for (const pipe of structure.pipes.values()) adj.set(pipe.id, new Set());
  for (const pipeIds of bySocketJunction.values()) {
    for (const a of pipeIds) for (const b of pipeIds) if (a !== b) adj.get(a)!.add(b);
  }
  return adj;
}
