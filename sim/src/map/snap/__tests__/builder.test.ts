import { describe, expect, it } from 'vitest';
import { gate } from '../../course';
import {
  createTrackPackage, parseTrackPackage, validStructures, TRACK_PACKAGE_VERSION,
} from '../../track-package';
import { DEFAULT_TERRAIN } from '../../terrain';
import { SnapBuildSession, quatFromTo, type BuildRay, type GroundHit } from '../builder-controller';
import { compileStructure, compileStructures } from '../compile';
import { resolveFitting } from '../fittings';
import { evaluateGrounding } from '../grounding';
import { PVC, type Structure } from '../graph';
import { applyOps } from '../ops';
import { add, normalize, scale, sub, type Vec3 } from '../vec';

const GROUND: GroundHit = { x: 0, y: 0, z: 0 };

/** Ray from `origin` aimed exactly at `target`. */
function rayTo(target: Vec3, origin: Vec3 = [8, 6, 8]): BuildRay {
  return { origin, dir: normalize(sub(target, origin)) };
}

/**
 * Ray whose view-sphere point at the anchor's camera distance is EXACTLY `p`
 * (free-aim direction from anchor J = normalize(p − J)): origin equidistant
 * from J and p, aimed at p.
 */
function equidistantRay(J: Vec3, p: Vec3): BuildRay {
  const axis = normalize(sub(p, J));
  // any unit vector ⊥ axis
  const seed: Vec3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
  const n = normalize([
    seed[1] * axis[2] - seed[2] * axis[1],
    seed[2] * axis[0] - seed[0] * axis[2],
    seed[0] * axis[1] - seed[1] * axis[0],
  ]);
  const origin = add(scale(add(J, p), 0.5), scale(n, 3));
  return { origin, dir: normalize(sub(p, origin)) };
}

function groundedSession(): { session: SnapBuildSession; structure: Structure } {
  const session = new SnapBuildSession();
  const planned = session.plan(rayTo([0, 0, 0]), GROUND);
  expect(planned?.kind).toBe('ground');
  session.apply(planned!);
  const structure = session.all()[0];
  return { session, structure };
}

/** Anchor the session at the ground pipe's top socket. */
function anchoredAtTop(session: SnapBuildSession, structure: Structure): void {
  const anchor = session.plan(rayTo([0, 1, 0]), GROUND);
  expect(anchor).toMatchObject({ kind: 'anchor', socketId: 'p1:end1', structureId: structure.id });
  session.apply(anchor!);
}

describe('snap build session: pointer → ghost → ops', () => {
  it('a ground click plants a vertical, grounded, finalizeable pipe', () => {
    const { session, structure } = groundedSession();
    expect(structure.pipes.size).toBe(1);
    const pipe = [...structure.pipes.values()][0];
    expect(pipe.length).toBe(1);
    expect(pipe.pose.pos[1]).toBeCloseTo(0.5, 6);
    const grounding = evaluateGrounding(structure);
    expect(grounding.isFinalizeable).toBe(true);
    expect(session.isEmpty).toBe(false);
  });

  it('anchoring at the top socket and aiming up commits a snapped straight extension (coupler)', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    // horizontal pointer ray crossing the +Y extension axis 1.5 m above the anchor
    const ray: BuildRay = { origin: [5, 2.5, 0], dir: [-1, 0, 0] };
    const hover = session.hover(ray, GROUND);
    expect(hover.ghost).not.toBeNull();
    expect(hover.ghost!.irl).toBe(true);
    const planned = session.plan(ray, GROUND);
    expect(planned?.kind).toBe('pipe');
    session.apply(planned!);
    expect(structure.pipes.size).toBe(2);
    const junction = [...structure.junctions.values()].find((j) => j.socketIds.length === 2)!;
    expect(resolveFitting(structure, junction).type).toBe('coupler');
    // the build continues from the fresh pipe's far end
    expect(session.anchored?.socketId).toBe('p2:end1');
  });

  it('aiming perpendicular commits an elbow90 with ray-driven snapped length', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    // straight-down ray crossing the +X candidate axis at x = 1.5
    const ray: BuildRay = { origin: [1.5, 5, 0], dir: [0, -1, 0] };
    const hover = session.hover(ray, GROUND);
    expect(hover.ghost!.irl).toBe(true);
    expect(hover.ghost!.end[0]).toBeCloseTo(1.5, 6); // length slid along +X to the ray
    expect(hover.ghost!.end[1]).toBeCloseTo(1, 6);
    session.apply(session.plan(ray, GROUND)!);
    const junction = [...structure.junctions.values()].find((j) => j.socketIds.length === 2)!;
    expect(resolveFitting(structure, junction).type).toBe('elbow90');
  });

  it('aiming 45° up commits a gentle bend the fixed classifier calls elbow45', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    const target = add([0, 1, 0], scale(normalize([1, 1, 0]), 1));
    session.apply(session.plan(equidistantRay([0, 1, 0], target), GROUND)!);
    const junction = [...structure.junctions.values()].find((j) => j.socketIds.length === 2)!;
    expect(resolveFitting(structure, junction).type).toBe('elbow45');
  });

  it('an aim far from every canonical direction stays free and flags not-IRL', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    const target = add([0, 1, 0], normalize([1, 1, 1]));
    const hover = session.hover(equidistantRay([0, 1, 0], target), GROUND);
    expect(hover.ghost!.irl).toBe(false);
    session.apply(session.plan(equidistantRay([0, 1, 0], target), GROUND)!);
    expect(structure.pipes.size).toBe(2);
  });

  it('bridges two open sockets of one structure with an exact both-ends-connected pipe', () => {
    const { session, structure } = groundedSession();
    // second disconnected vertical pipe in the SAME structure graph
    applyOps(structure, [{
      kind: 'addPipe',
      pipe: { id: 'pb', length: 1, diameter: PVC.diameter, pose: { pos: [1, 0.5, 0], quat: [0, 0, 0, 1] } },
    }]);
    anchoredAtTop(session, structure);
    const ray = rayTo([1, 1, 0]); // aim at the second pipe's top socket
    const hover = session.hover(ray, GROUND);
    expect(hover.socket?.socketId).toBe('pb:end1');
    expect(hover.ghost!.ok).toBe(true);
    const planned = session.plan(ray, GROUND);
    expect(planned?.kind).toBe('pipe');
    session.apply(planned!);
    const bridge = [...structure.pipes.values()].find((p) => p.id !== 'p1' && p.id !== 'pb')!;
    expect(bridge.length).toBeCloseTo(1, 6);
    // both ends live in junctions; anchor is released after a closing bridge
    const junctionSockets = [...structure.junctions.values()].flatMap((j) => j.socketIds);
    expect(junctionSockets).toContain(`${bridge.id}:end0`);
    expect(junctionSockets).toContain(`${bridge.id}:end1`);
    expect(session.anchored).toBeNull();
  });

  it('modifier-click deletes the pipe under the pointer and drops an emptied structure', () => {
    const { session } = groundedSession();
    const ray = rayTo([0, 0.5, 0]); // through the pipe body
    const planned = session.plan(ray, GROUND, { delete: true });
    expect(planned?.kind).toBe('delete');
    session.apply(planned!);
    expect(session.isEmpty).toBe(true);
  });

  it('round-trips the whole session through serialized JSON', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    session.apply(session.plan({ origin: [1.5, 5, 0], dir: [0, -1, 0] }, GROUND)!);
    const json = JSON.parse(JSON.stringify(session.serializeAll()));
    const restored = new SnapBuildSession();
    restored.load(json);
    expect(restored.all()).toHaveLength(1);
    expect(restored.all()[0].pipes.size).toBe(2);
    expect(restored.all()[0].junctions.size).toBe(structure.junctions.size);
    // id counters cleared the loaded ids: a new ground pipe must not collide
    const planned = restored.plan(rayTo([5, 0, 5]), { x: 5, y: 0, z: 5 });
    restored.apply(planned!);
    const ids = restored.all().flatMap((s) => [...s.pipes.keys()]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('quatFromTo maps +Y onto arbitrary directions including the antiparallel case', () => {
    for (const dir of [[1, 0, 0], [0, -1, 0], normalize([1, 2, -3])] as Vec3[]) {
      const q = quatFromTo([0, 1, 0], dir);
      expect(Math.hypot(...q)).toBeCloseTo(1, 6);
    }
  });
});

describe('compile: terrain-rigid clearance + scoped ids', () => {
  function plateauStructure(): Structure {
    const session = new SnapBuildSession();
    const planned = session.plan(rayTo([3, 2, 0], [8, 8, 8]), { x: 3, y: 2, z: 0 });
    session.apply(planned!);
    return session.all()[0];
  }

  it('subtracts each item\'s own terrain height so per-item conforming restores the rigid pose', () => {
    const structure = plateauStructure(); // anchored on ground height 2
    const [item] = compileStructure(structure, () => 2);
    expect(item.position[1]).toBeCloseTo(0.5, 6); // clearance, not world y = 2.5
    const [flatItem] = compileStructure(structure);
    expect(flatItem.position[1]).toBeCloseTo(2.5, 6); // no heightAt = flat assumption
  });

  it('scopes derived ids by structure so multi-structure tracks cannot collide', () => {
    const structure = plateauStructure();
    const items = compileStructure(structure);
    expect(items.every((i) => i.id!.includes(`_${structure.id}_`))).toBe(true);
  });

  it('compileStructures flattens serialized structures and skips malformed entries', () => {
    const session = new SnapBuildSession();
    session.apply(session.plan(rayTo([0, 0, 0]), GROUND)!);
    const good = session.serializeAll()[0];
    const items = compileStructures([good, { schemaVersion: 99 } as never]);
    expect(items).toHaveLength(1);
    expect(items[0].colliders[0].kind).toBe('cylinder');
  });
});

describe('track package v8: structures travel with the track', () => {
  function structuresFixture() {
    const session = new SnapBuildSession();
    session.apply(session.plan(rayTo([0, 0, 0]), GROUND)!);
    return session.serializeAll();
  }

  it('create → parse round-trips structures', () => {
    const structures = structuresFixture();
    const track = createTrackPackage('pvc test', [gate(0, -10, 0, 1.5)], undefined, null, DEFAULT_TERRAIN, structures);
    expect(track.version).toBe(TRACK_PACKAGE_VERSION);
    const parsed = parseTrackPackage(JSON.parse(JSON.stringify(track)));
    expect(parsed.structures).toHaveLength(1);
    expect(parsed.structures![0]).toEqual(structures[0]);
  });

  it('rejects invalid structure payloads at create and parse', () => {
    expect(() => createTrackPackage('bad', [gate(0, -10, 0, 1.5)], undefined, null,
      DEFAULT_TERRAIN, [{ schemaVersion: 99 } as never])).toThrow();
    const track = createTrackPackage('ok', [gate(0, -10, 0, 1.5)]);
    const tampered = { ...JSON.parse(JSON.stringify(track)), structures: [{ schemaVersion: 99 }] };
    expect(() => parseTrackPackage(tampered)).toThrow();
    expect(validStructures([{ schemaVersion: 99 }])).toBe(false);
  });

  it('pre-v8 packages load unchanged with empty structures', () => {
    const legacy = JSON.parse(JSON.stringify(createTrackPackage('legacy', [gate(0, -10, 0, 1.5)])));
    legacy.version = 7;
    delete legacy.structures;
    const parsed = parseTrackPackage(legacy);
    expect(parsed.structures).toEqual([]);
    expect(parsed.version).toBe(TRACK_PACKAGE_VERSION);
  });
});
