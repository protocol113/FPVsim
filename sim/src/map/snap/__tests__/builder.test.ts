import { describe, expect, it } from 'vitest';
import { arch, gate } from '../../course';
import {
  createTrackPackage, parseTrackPackage, validAuthoredRace, validCourse, validStructures,
  TRACK_PACKAGE_VERSION,
} from '../../track-package';
import { definitionFromAuthoredRace, deriveRaceDefinition } from '../../../race/tracker';
import { DEFAULT_TERRAIN } from '../../terrain';
import { itemAxes } from '../../course-transform';
import {
  nextAimDirection, nextSiblingLength, SnapBuildSession, quatFromTo, type BuildRay, type GroundHit,
} from '../builder-controller';
import { compileStructure, compileStructures, FABRIC_BAND, fabricItem } from '../compile';
import { resolveFitting, structureIsIrlBuildable } from '../fittings';
import { evaluateGrounding } from '../grounding';
import { emptyStructure, PVC, type Quat, type Structure } from '../graph';
import { applyOps, resetJunctionCounter, type GraphOp } from '../ops';
import { deserializeStructure, serializeStructure } from '../serialize';
import { MGP_PRESET_SPECS } from '../presets';
import { add, dist, normalize, scale, sub, type Vec3 } from '../vec';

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

  it('treats a socket stranded in a legacy one-member junction as open', () => {
    const { session, structure } = groundedSession();
    structure.junctions.set('legacy-artifact', {
      id: 'legacy-artifact', position: [0, 1, 0], socketIds: ['p1:end1'],
    });
    const marker = session.openSockets().find((entry) => entry.socketId === 'p1:end1');
    expect(marker).toMatchObject({ kind: 'end', structureId: structure.id });
    expect(session.plan(rayTo([0, 1, 0]), GROUND)).toMatchObject({
      kind: 'anchor', socketId: 'p1:end1', structureId: structure.id,
    });
  });

  it('prefers a short overlapping stub when pipe picks are within 2 cm', () => {
    const { session, structure } = groundedSession();
    structure.pipes.set('short-stub', {
      id: 'short-stub', length: 0.2, diameter: PVC.diameter,
      pose: { pos: [0, 0.5, 0], quat: [0, 0, 0, 1] },
    });
    expect(session.pickPipe(rayTo([0, 0.5, 0]))).toMatchObject({ pipeId: 'short-stub' });
  });

  it('deleting an L beam restores the post top as a selectable anchor', () => {
    const session = new SnapBuildSession();
    session.apply(session.plan(rayTo([0, 0, 0]), GROUND)!);
    session.apply(session.plan(rayTo([0, 1, 0]), GROUND)!);
    session.apply(session.plan({ origin: [1.5, 5, 0], dir: [0, -1, 0] }, GROUND)!);
    session.release();

    const deletion = session.plan(rayTo([0.75, 1, 0]), GROUND, { delete: true });
    expect(deletion).toMatchObject({ kind: 'delete', pipeId: 'p2' });
    session.apply(deletion!);

    const marker = session.openSockets().find((entry) => entry.socketId === 'p1:end1');
    expect(marker).toMatchObject({ kind: 'end' });
    expect(session.plan(rayTo([0, 1, 0]), GROUND)).toMatchObject({
      kind: 'anchor', socketId: 'p1:end1',
    });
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

describe('corners, world-vertical, keyboard aim', () => {
  /** Ground pipe + 90° top beam: an L with an elbow corner at [0,1,0]. */
  function lSession(): SnapBuildSession {
    const session = new SnapBuildSession();
    session.apply(session.plan(rayTo([0, 0, 0]), GROUND)!);
    session.apply(session.plan(rayTo([0, 1, 0]), GROUND)!);
    session.apply(session.plan({ origin: [1.5, 5, 0], dir: [0, -1, 0] }, GROUND)!);
    session.release();
    return session;
  }

  it('occupied corners stay snappable and upgrade the fitting on commit', () => {
    const session = lSession();
    const corner = session.openSockets().find((marker) => marker.kind === 'corner')!;
    expect(corner).toBeDefined();
    expect(corner.pos[0]).toBeCloseTo(0, 6);
    expect(corner.pos[1]).toBeCloseTo(1, 6);
    // the pointer can anchor there
    const planned = session.plan(rayTo(corner.pos), GROUND);
    expect(planned).toMatchObject({ kind: 'anchor', socketId: corner.socketId });
    session.apply(planned!);
    // commit a +Z leg out of the elbow: three mutually orthogonal directions
    session.apply(session.planGhost([0, 0, 1], 1)!);
    const structure = session.all()[0];
    const junction = [...structure.junctions.values()].find((j) => j.socketIds.length === 3)!;
    expect(junction).toBeDefined();
    expect(resolveFitting(structure, junction).type).toBe('sideOutletElbow');
  });

  it('excludes directions already occupied by pipe bodies at a corner', () => {
    const session = lSession();
    const corner = session.openSockets().find((marker) => marker.kind === 'corner')!;
    session.apply(session.plan(rayTo(corner.pos), GROUND)!);
    const candidates = session.aimCandidates();
    // vertical pipe body lies at -Y from the elbow, beam body at +X
    for (const blocked of [[0, -1, 0], [1, 0, 0]] as Vec3[]) {
      expect(candidates.some((c) => c[0] * blocked[0] + c[1] * blocked[1] + c[2] * blocked[2] > 0.985)).toBe(false);
    }
    // straight continuations remain offered (up through the corner, back along -X)
    expect(candidates.some((c) => c[1] > 0.996)).toBe(true);
    expect(candidates.some((c) => c[0] < -0.996)).toBe(true);
  });

  it('world-vertical is aimable from a 45° pipe end and judged honestly', () => {
    const { session } = groundedSession();
    anchoredAtTop(session, session.all()[0]);
    session.apply(session.plan(equidistantRay([0, 1, 0], add([0, 1, 0], normalize([1, 1, 0]))), GROUND)!);
    // anchored at the 45° pipe's far end now — vertical must be offered
    const candidates = session.aimCandidates();
    expect(candidates.some((c) => c[1] > 0.996)).toBe(true);
    // up from a 45° run = a 135° direction change: no such catalogue elbow
    expect(session.ghostAt([0, -1, 0], 1)!.irl).toBe(false);
    // straight up IS a 45° elbow (run direction change of 45°)
    expect(session.ghostAt([0, 1, 0], 1)!.irl).toBe(true);
  });

  it('arrow keys walk elevation rings and rotate headings sensibly', () => {
    const { session } = groundedSession();
    anchoredAtTop(session, session.all()[0]);
    const candidates = session.aimCandidates();
    // from a level heading, ↑ climbs to the 45° ring, ↑ again to vertical
    const level: Vec3 = [1, 0, 0];
    const ring45 = nextAimDirection(candidates, level, 'up')!;
    expect(Math.asin(ring45[1]) * 180 / Math.PI).toBeCloseTo(45, 0);
    const vertical = nextAimDirection(candidates, ring45, 'up')!;
    expect(vertical[1]).toBeCloseTo(1, 5);
    // at the pole, ↑ stays put rather than wrapping
    expect(nextAimDirection(candidates, vertical, 'up')![1]).toBeCloseTo(1, 5);
    // ←/→ rotate within the level ring and are inverses
    const right = nextAimDirection(candidates, level, 'right')!;
    expect(Math.abs(right[1])).toBeLessThan(0.01);
    expect(nextAimDirection(candidates, right, 'left')![0]).toBeCloseTo(1, 5);
  });

  it('guards misclick ground plants: sockets nearby never plant, elsewhere needs confirmation', () => {
    const { session } = groundedSession();
    // 0.5 m from the pipe: a missed socket, not a new build — never plants
    const near = session.plan(rayTo([0.5, 0, 0]), { x: 0.5, y: 0, z: 0 });
    expect(near).toMatchObject({ kind: 'reject' });
    expect((near as { confirmable?: boolean }).confirmable).toBeUndefined();
    // any other spot: one click warns (confirmable), the confirmed repeat plants
    for (const spot of [{ x: 5, y: 0, z: 0 }, { x: 30, y: 0, z: 0 }]) {
      const first = session.plan(rayTo([spot.x, 0, spot.z]), spot);
      expect(first).toMatchObject({ kind: 'reject', confirmable: true });
      expect(session.plan(rayTo([spot.x, 0, spot.z]), spot, { confirmFar: true })?.kind).toBe('ground');
    }
  });

  it('keyboard commit runs the same op pipeline as a click', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure);
    session.apply(session.planGhost([0, 1, 0], 1.5)!);
    expect(structure.pipes.size).toBe(2);
    const junction = [...structure.junctions.values()].find((j) => j.socketIds.length === 2)!;
    expect(resolveFitting(structure, junction).type).toBe('coupler');
    expect(session.anchored?.socketId).toBe('p2:end1'); // aim continues from the tip
  });

  it('magnetically matches a mouse ghost to a sibling length only within tolerance', () => {
    const { session, structure } = groundedSession();
    anchoredAtTop(session, structure); // existing sibling is 1.00 m
    const inside = session.hover({ origin: [1.14, 5, 0], dir: [0, -1, 0] }, GROUND).ghost!;
    expect(dist(inside.start, inside.end)).toBeCloseTo(1, 6);
    expect(inside.matched).toBe(true);

    const outside = session.hover({ origin: [1.21, 5, 0], dir: [0, -1, 0] }, GROUND).ghost!;
    expect(dist(outside.start, outside.end)).toBeCloseTo(1.25, 6);
    expect(outside.matched).toBe(false);
  });

  it('deduplicates sibling lengths and cycles them in ascending order', () => {
    const { session, structure } = groundedSession();
    applyOps(structure, [
      { kind: 'addPipe', pipe: { id: 'same', length: 1, diameter: PVC.diameter, pose: { pos: [3, 0.5, 0], quat: [0, 0, 0, 1] } } },
      { kind: 'addPipe', pipe: { id: 'long', length: 1.5, diameter: PVC.diameter, pose: { pos: [5, 0.75, 0], quat: [0, 0, 0, 1] } } },
    ]);
    anchoredAtTop(session, structure);
    expect(session.siblingLengths()).toEqual([1, 1.5]);
    expect(nextSiblingLength(session.siblingLengths(), 1)).toBe(1.5);
    expect(nextSiblingLength(session.siblingLengths(), 1.5)).toBe(1);
    expect(session.ghostAt([1, 0, 0], 1.5)!.matched).toBe(true);
  });
});

describe('fabric: face pick → toggle → real colliders', () => {
  const ALONG_X: Quat = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];

  /** 1 m square frame standing in the XY plane, loaded into a session. */
  function squareSession(): SnapBuildSession {
    resetJunctionCounter();
    const s = emptyStructure('st9');
    const pipes = [
      { id: 'p90', pos: [0.5, 0, 0], quat: ALONG_X }, { id: 'p91', pos: [1, 0.5, 0], quat: [0, 0, 0, 1] as Quat },
      { id: 'p92', pos: [0.5, 1, 0], quat: ALONG_X }, { id: 'p93', pos: [0, 0.5, 0], quat: [0, 0, 0, 1] as Quat },
    ];
    const ops: GraphOp[] = pipes.map((p) => ({
      kind: 'addPipe', pipe: { id: p.id, length: 1, diameter: PVC.diameter, pose: { pos: p.pos as Vec3, quat: p.quat } },
    }));
    ops.push(
      { kind: 'connect', socketA: 'p90:end0', socketB: 'p93:end0' },
      { kind: 'connect', socketA: 'p90:end1', socketB: 'p91:end0' },
      { kind: 'connect', socketA: 'p91:end1', socketB: 'p92:end1' },
      { kind: 'connect', socketA: 'p92:end0', socketB: 'p93:end1' },
    );
    applyOps(s, ops);
    const session = new SnapBuildSession();
    session.load(JSON.parse(JSON.stringify([serializeStructure(s)])));
    return session;
  }

  const THROUGH_CENTER: BuildRay = { origin: [0.5, 0.5, 5], dir: [0, 0, -1] };

  it('picks the face and cycles gate fabric → open checkpoint → none', () => {
    const session = squareSession();
    const face = session.pickFace(THROUGH_CENTER);
    expect(face).not.toBeNull();
    expect(face!.hasFabric).toBe(false);
    expect(face!.polygon).toHaveLength(4);

    const addPlan = session.planFabric(THROUGH_CENTER);
    expect(addPlan?.kind).toBe('fabric');
    session.apply(addPlan!);
    expect(session.pickFace(THROUGH_CENTER)!.hasFabric).toBe(true);

    const openPlan = session.planFabric(THROUGH_CENTER);
    session.apply(openPlan!);
    expect(session.all()[0].fabricFaces[0].pattern).toBe('open');
    expect(session.pickFace(THROUGH_CENTER)!.hasFabric).toBe(true);

    const removePlan = session.planFabric(THROUGH_CENTER);
    session.apply(removePlan!);
    expect(session.pickFace(THROUGH_CENTER)!.hasFabric).toBe(false);
  });

  it('misses rays outside the polygon', () => {
    const session = squareSession();
    expect(session.pickFace({ origin: [3, 0.5, 5], dir: [0, 0, -1] })).toBeNull();
  });

  it('compiles gate fabric to four border-band colliders with an open aperture', () => {
    const session = squareSession();
    session.apply(session.planFabric(THROUGH_CENTER)!);
    const structure = session.all()[0];
    const item = fabricItem(structure, structure.fabricFaces[0], () => 0);
    expect(item).not.toBeNull();
    expect(item!.colliders).toHaveLength(4);
    expect(item!.aperture).toBeDefined();
    expect(item!.aperture!.width).toBeLessThan(1);
    expect(item!.aperture!.width).toBeGreaterThan(0.2);
    expect(validCourse([item!])).toBe(true);
    // the aperture region itself is open: no collider overlaps the centre
    for (const c of item!.colliders) {
      if (c.kind !== 'box') continue;
      expect(Math.abs(c.center[0]) + c.size[0] / 2 > item!.aperture!.width / 2
        || Math.abs(c.center[1]) + c.size[1] / 2 > item!.aperture!.height / 2).toBe(true);
      expect(Math.abs(c.center[0]) - c.size[0] / 2 >= item!.aperture!.width / 2 - 1e-9
        || Math.abs(c.center[1]) - c.size[1] / 2 >= item!.aperture!.height / 2 - 1e-9).toBe(true);
    }
    // whole-structure compile includes the fabric item
    const compiled = compileStructure(structure);
    expect(compiled.some((entry) => entry.id!.startsWith('snap_fab_'))).toBe(true);
  });

  it('compiles an open face to a full-size phantom checkpoint', () => {
    const session = squareSession();
    session.apply(session.planFabric(THROUGH_CENTER)!); // gate bands
    session.apply(session.planFabric(THROUGH_CENTER)!); // open checkpoint
    const structure = session.all()[0];
    const item = fabricItem(structure, structure.fabricFaces[0], () => 0)!;
    expect(item.phantom).toBe(true);
    expect(item.type).toBe('gate');
    expect(item.colliders).toHaveLength(1); // nominal schema shape; phantom skips physics
    expect(item.aperture!.width).toBeCloseTo(1 - PVC.diameter, 6);
    expect(item.aperture!.height).toBeCloseTo(1 - PVC.diameter, 6);
    expect(validCourse([item])).toBe(true);
  });

  it('refuses colliders for a non-rectangular cycle', () => {
    const session = squareSession();
    session.apply(session.planFabric(THROUGH_CENTER)!);
    const structure = session.all()[0];
    // skew one corner: still planar-ish, no longer rectangular
    [...structure.junctions.values()][0].position[0] += 0.4;
    expect(fabricItem(structure, structure.fabricFaces[0], () => 0)).toBeNull();
  });
});

describe('race: snap fabric gates are directional checkpoints', () => {
  const ALONG_X: Quat = [0, 0, -Math.SQRT1_2, Math.SQRT1_2];

  function fabricGateSession(): SnapBuildSession {
    resetJunctionCounter();
    const s = emptyStructure('st9', { pos: [0, 0, -20], quat: [0, 0, 0, 1] });
    const S = 3;
    const ops: GraphOp[] = [
      { kind: 'addPipe', pipe: { id: 'p90', length: S, diameter: PVC.diameter, pose: { pos: [0, 0, 0], quat: ALONG_X } } },
      { kind: 'addPipe', pipe: { id: 'p91', length: S, diameter: PVC.diameter, pose: { pos: [S / 2, S / 2, 0], quat: [0, 0, 0, 1] } } },
      { kind: 'addPipe', pipe: { id: 'p92', length: S, diameter: PVC.diameter, pose: { pos: [0, S, 0], quat: ALONG_X } } },
      { kind: 'addPipe', pipe: { id: 'p93', length: S, diameter: PVC.diameter, pose: { pos: [-S / 2, S / 2, 0], quat: [0, 0, 0, 1] } } },
      { kind: 'connect', socketA: 'p90:end0', socketB: 'p93:end0' },
      { kind: 'connect', socketA: 'p90:end1', socketB: 'p91:end0' },
      { kind: 'connect', socketA: 'p91:end1', socketB: 'p92:end1' },
      { kind: 'connect', socketA: 'p92:end0', socketB: 'p93:end1' },
    ];
    applyOps(s, ops);
    const session = new SnapBuildSession();
    session.load(JSON.parse(JSON.stringify([serializeStructure(s)])));
    session.apply(session.planFabric({ origin: [0, 1.5, -15], dir: [0, 0, -1] })!);
    return session;
  }

  it('compiles gate fabric as a raceable type-gate item', () => {
    const session = fabricGateSession();
    const gateItem = compileStructure(session.all()[0]).find((item) => item.id!.startsWith('snap_fab_'))!;
    expect(gateItem.type).toBe('gate');
    expect(gateItem.aperture).toBeDefined();
  });

  it('an authored route may reference a snap gate id — with structure scope only', () => {
    const session = fabricGateSession();
    const structures = session.serializeAll();
    const snapGateId = compileStructure(session.all()[0]).find((item) => item.type === 'gate')!.id!;
    const course = [arch(0, -12, 0)];
    const identified = course.map((item, i) => ({ ...item, id: `obj_startline000000${i}` }));
    const race = {
      laps: 2, checkpointIds: [identified[0].id!, snapGateId],
      startGrid: { slots: 4, spacingM: 1.5, setbackM: 4 },
    };
    expect(validAuthoredRace(race, identified, structures)).toBe(true);
    expect(validAuthoredRace(race, identified)).toBe(false); // no structures, unknown id

    const track = createTrackPackage('pvc race', identified, undefined, race, DEFAULT_TERRAIN, structures);
    const parsed = parseTrackPackage(JSON.parse(JSON.stringify(track)));
    expect(parsed.race?.checkpointIds).toContain(snapGateId);
  });

  it('builds a race definition whose checkpoint sits in the fabric aperture', () => {
    const session = fabricGateSession();
    const compiled = compileStructure(session.all()[0]);
    const snapGate = compiled.find((item) => item.type === 'gate')!;
    const course = [{ ...arch(0, -12, 0), id: 'obj_startline0000000' }, ...compiled];
    const definition = definitionFromAuthoredRace(course, {
      laps: 2, checkpointIds: ['obj_startline0000000', snapGate.id!],
      startGrid: { slots: 4, spacingM: 1.5, setbackM: 4 },
    });
    expect(definition).not.toBeNull();
    const checkpoint = definition!.checkpoints[1];
    expect(checkpoint.position[1]).toBeCloseTo(1.5, 3); // aperture centre height
    expect(checkpoint.position[2]).toBeCloseTo(-20, 3);
    expect(checkpoint.width).toBeCloseTo(snapGate.aperture!.width, 6);
  });

  it('the automatic route never adopts derived snap gates', () => {
    const session = fabricGateSession();
    const compiled = compileStructure(session.all()[0]);
    const course = [arch(0, -12, 0), gate(0, -30, 0, 1.5), ...compiled];
    const definition = deriveRaceDefinition(course);
    expect(definition!.checkpoints).toHaveLength(2); // arch + authored gate only
  });
});

describe('element groups: save, place, live sockets', () => {
  function memoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
    const backing = new Map<string, string>();
    return {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value); },
    };
  }

  function lSession(): SnapBuildSession {
    // ground pipe + 90° top beam = a two-pipe L with an elbow
    const session = new SnapBuildSession();
    session.apply(session.plan(rayTo([0, 0, 0]), GROUND)!);
    session.apply(session.plan(rayTo([0, 1, 0]), GROUND)!); // anchor top
    session.apply(session.plan({ origin: [1.5, 5, 0], dir: [0, -1, 0] }, GROUND)!); // +X beam
    return session;
  }

  it('normalizes to an origin template and instantiates with fresh, consistent ids', async () => {
    const { normalizeGroupStructure, storeSnapGroup, loadSnapGroups } = await import('../groups');
    const session = lSession();
    const template = normalizeGroupStructure(session.all()[0]);
    expect(template.root.pos).toEqual([0, 0, 0]);

    const storage = memoryStorage();
    storeSnapGroup('practice L', template, storage);
    const groups = loadSnapGroups(storage);
    expect(groups).toHaveLength(1);

    const placedA = session.placeGroup(groups[0].structure, { x: 10, y: 2, z: -5 })!;
    const placedB = session.placeGroup(groups[0].structure, { x: 20, y: 0, z: -5 })!;
    expect(session.all()).toHaveLength(3);
    // no id collisions anywhere
    const pipeIds = session.all().flatMap((s) => [...s.pipes.keys()]);
    expect(new Set(pipeIds).size).toBe(pipeIds.length);
    // junction socket references resolve to remapped pipes
    for (const placed of [placedA, placedB]) {
      for (const junction of placed.junctions.values()) {
        for (const socketId of junction.socketIds) {
          expect(placed.pipes.has(socketId.split(':')[0])).toBe(true);
        }
      }
      expect(resolveFitting(placed, [...placed.junctions.values()][0]).type).toBe('elbow90');
    }
    // placed at the anchor ground height
    expect(placedA.root.pos).toEqual([10, 2, -5]);
  });

  it('placed copies keep live sockets: building continues from them', () => {
    const session = lSession();
    const template = JSON.parse(JSON.stringify(session.serializeAll()[0]));
    const placed = session.placeGroup(template, { x: 30, y: 0, z: 0 })!;
    session.release(); // let go of the build anchor left over from the L
    const openBefore = session.openSockets().filter((s) => s.structureId === placed.id);
    expect(openBefore.length).toBeGreaterThan(0);
    // anchor the placed copy's first open socket through the normal pointer path
    const target = openBefore[0];
    const anchorPlan = session.plan(rayTo(target.pos), GROUND);
    expect(anchorPlan).toMatchObject({ kind: 'anchor', structureId: placed.id });
  });

  it('rejects malformed stored groups on load', async () => {
    const { loadSnapGroups, SNAP_GROUP_KEY } = await import('../groups');
    const storage = memoryStorage();
    storage.setItem(SNAP_GROUP_KEY, JSON.stringify([{ name: 'bad', savedAt: 'x', structure: { schemaVersion: 99 } }, 42]));
    expect(loadSnapGroups(storage)).toEqual([]);
  });
});

describe('built-in MultiGP presets: exact, grounded, composable checkpoints', () => {
  it.each(MGP_PRESET_SPECS)('$label', (preset) => {
    expect(validStructures([preset.structure])).toBe(true);
    const structure = deserializeStructure(preset.structure);
    expect(evaluateGrounding(structure).isFinalizeable).toBe(true);
    expect(structureIsIrlBuildable(structure)).toBe(true);

    const compiled = compileStructure(structure);
    expect(validCourse(compiled)).toBe(true);
    const checkpoint = compiled.find((item) => item.type === 'gate');
    expect(checkpoint).toBeDefined();
    expect(checkpoint!.aperture!.width).toBeCloseTo(preset.aperture.width, 2);
    expect(checkpoint!.aperture!.height).toBeCloseTo(preset.aperture.height, 2);
    if (preset.id.startsWith('mgp_gate_') || preset.id.startsWith('mgp_tower_')) {
      expect(checkpoint!.phantom).not.toBe(true);
      expect(checkpoint!.colliders).toHaveLength(4);
      for (const band of checkpoint!.colliders) {
        expect(band.kind).toBe('box');
        if (band.kind !== 'box') continue;
        expect(Math.min(band.size[0], band.size[1])).toBeCloseTo(FABRIC_BAND, 6);
      }
    } else {
      expect(checkpoint!.phantom).toBe(true);
    }
    const axes = itemAxes(checkpoint!);
    expect(Math.abs(axes.right[0])).toBeCloseTo(1, 6);
    expect(Math.abs(axes.up[1])).toBeCloseTo(1, 6);
    expect(Math.abs(axes.forward[2])).toBeCloseTo(1, 6);

    const session = new SnapBuildSession();
    session.load([preset.structure]);
    expect(session.openSockets().length).toBeGreaterThan(0);
  });

  it('instantiates a preset intact with fresh ids', async () => {
    const { instantiateGroup } = await import('../groups');
    let structureId = 0, pipeId = 0, fabricId = 0;
    const template = MGP_PRESET_SPECS[0].structure;
    const placed = instantiateGroup(template, { x: 12, y: 3, z: -7 }, {
      structureId: () => `placed${++structureId}`,
      pipeId: () => `pipe${++pipeId}`,
      fabricId: () => `fabric${++fabricId}`,
    });
    expect(placed.root.pos).toEqual([12, 3, -7]);
    expect(placed.pipes.size).toBe(template.pipes.length);
    expect(placed.fabricFaces).toHaveLength(template.fabric.length);
    expect(placed.fabricFaces[0].pattern).toBe('gate');
  });

  it('lists built-ins before user groups and marks them immutable', async () => {
    const { availableSnapGroups } = await import('../groups');
    const storage = memoryStorageForPresets();
    const groups = availableSnapGroups(storage);
    expect(groups.slice(0, MGP_PRESET_SPECS.length).every((group) => group.builtin)).toBe(true);
    expect(groups[0].name.startsWith('★ MGP')).toBe(true);
  });
});

function memoryStorageForPresets(): Pick<Storage, 'getItem'> {
  return { getItem: () => null };
}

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
