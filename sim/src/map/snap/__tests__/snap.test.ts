import { describe, expect, it, beforeEach } from 'vitest';
import { validCourse } from '../../track-package';
import {
  emptyStructure, IDENTITY_QUAT, PVC, type Pipe, type Quat, type Structure,
} from '../graph';
import { classifyFitting, resolveFitting, structureIsIrlBuildable } from '../fittings';
import { findFaces } from '../faces';
import { evaluateGrounding } from '../grounding';
import { applyOp, applyOps, resetJunctionCounter, type GraphOp } from '../ops';
import { compileStructure } from '../compile';
import { serializeStructure, deserializeStructure } from '../serialize';
import type { Vec3 } from '../vec';

// quats mapping the pipe's +Y local axis onto a world direction
const ALONG_Y: Quat = [...IDENTITY_QUAT];
const ALONG_X: Quat = [0, 0, -Math.SQRT1_2, Math.SQRT1_2]; // -90° about Z: +Y→+X
const ALONG_Z: Quat = [Math.SQRT1_2, 0, 0, Math.SQRT1_2]; // +90° about X: +Y→+Z

function pipe(id: string, center: Vec3, quat: Quat, length = 1): Pipe {
  return { id, length, diameter: PVC.diameter, pose: { pos: center, quat } };
}

function build(pipes: Pipe[], connects: [string, string][] = []): Structure {
  resetJunctionCounter();
  const s = emptyStructure('s');
  const ops: GraphOp[] = pipes.map((p) => ({ kind: 'addPipe', pipe: p }));
  for (const [a, b] of connects) ops.push({ kind: 'connect', socketA: a, socketB: b });
  applyOps(s, ops);
  return s;
}

describe('connector inference table', () => {
  it('classifies canonical junctions from their meeting directions', () => {
    expect(classifyFitting([[0, 1, 0]])).toBe('endCap');
    expect(classifyFitting([[0, 1, 0], [0, -1, 0]])).toBe('coupler');
    expect(classifyFitting([[0, 1, 0], [1, 0, 0]])).toBe('elbow90');
    // outward axes 135° apart = the run bends by 45° = a real 45° elbow;
    // axes 45° apart would be a doubled-back pipe no catalogue sells
    expect(classifyFitting([[0, 1, 0], [Math.SQRT1_2, -Math.SQRT1_2, 0]])).toBe('elbow45');
    expect(classifyFitting([[0, 1, 0], [Math.SQRT1_2, Math.SQRT1_2, 0]])).toBe('generic');
    expect(classifyFitting([[0, 1, 0], [0, -1, 0], [1, 0, 0]])).toBe('tee');
    expect(classifyFitting([[1, 0, 0], [0, 1, 0], [0, 0, 1]])).toBe('sideOutletElbow');
    expect(classifyFitting([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]])).toBe('cross');
    expect(classifyFitting([[0, 1, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1]])).toBe('fourWayTee');
    expect(classifyFitting([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1]])).toBe('fiveWay');
    expect(classifyFitting([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]])).toBe('sixWay');
  });

  it('tolerates off-angle placement within ±7° and flags the rest as generic', () => {
    const rad = (d: number): number => (d * Math.PI) / 180;
    const at = (deg: number): Vec3 => [Math.cos(rad(deg)), Math.sin(rad(deg)), 0];
    expect(classifyFitting([[0, 1, 0], at(2)])).toBe('elbow90'); // 88° from +Y ≈ elbow90
    expect(classifyFitting([[0, 1, 0], at(60)])).toBe('generic'); // 30° — not buildable
  });

  it('orients a resolved fitting toward the actual meeting directions', () => {
    // an L: horizontal pipe + vertical pipe sharing a corner → elbow90
    const s = build(
      [pipe('h', [0.5, 0, 0], ALONG_X), pipe('v', [1, 0.5, 0], ALONG_Y)],
      [['h:end1', 'v:end0']],
    );
    const j = [...s.junctions.values()][0];
    const fit = resolveFitting(s, j);
    expect(fit.type).toBe('elbow90');
    expect(fit.irlBuildable).toBe(true);
    // orientation is a unit quaternion
    expect(Math.hypot(...fit.orientation)).toBeCloseTo(1, 6);
  });
});

describe('planar face detection', () => {
  it('finds exactly one fabric face for a square frame', () => {
    const s = build([
      pipe('bottom', [0.5, 0, 0], ALONG_X), pipe('right', [1, 0.5, 0], ALONG_Y),
      pipe('top', [0.5, 1, 0], ALONG_X), pipe('left', [0, 0.5, 0], ALONG_Y),
    ], [
      ['bottom:end0', 'left:end0'], ['bottom:end1', 'right:end0'],
      ['right:end1', 'top:end1'], ['top:end0', 'left:end1'],
    ]);
    expect(s.junctions.size).toBe(4);
    const faces = findFaces(s);
    expect(faces).toHaveLength(1);
    expect(faces[0].junctionIds).toHaveLength(4);
    // square lies in the XY plane → normal is ±Z
    expect(Math.abs(faces[0].normal[2])).toBeCloseTo(1, 5);
  });

  it('rejects a non-planar cycle', () => {
    const s = build([
      pipe('bottom', [0.5, 0, 0], ALONG_X), pipe('right', [1, 0.5, 0], ALONG_Y),
      pipe('top', [0.5, 1, 0], ALONG_X), pipe('left', [0, 0.5, 0], ALONG_Y),
    ], [
      ['bottom:end0', 'left:end0'], ['bottom:end1', 'right:end0'],
      ['right:end1', 'top:end1'], ['top:end0', 'left:end1'],
    ]);
    // shove one corner out of plane
    [...s.junctions.values()][0].position[2] = 0.5;
    expect(findFaces(s)).toHaveLength(0);
  });
});

describe('grounding BFS', () => {
  it('propagates grounded → reachable and isolates floaters', () => {
    const s = build([
      pipe('post', [0, 0.5, 0], ALONG_Y),      // touches ground at y=0
      pipe('beam', [0.5, 1, 0], ALONG_X),       // top, connected to post
      pipe('sky', [10, 10, 0], ALONG_X),        // disconnected, high up
    ], [['post:end1', 'beam:end0']]);
    const g = evaluateGrounding(s);
    expect(g.grounded.has('post')).toBe(true);
    expect(g.reachable.has('beam')).toBe(true);   // reached through the junction
    expect(g.floating.has('sky')).toBe(true);
    expect(g.isFinalizeable).toBe(false);         // a floater remains
  });

  it('is finalizeable when every pipe reaches the ground', () => {
    const s = build([pipe('post', [0, 0.5, 0], ALONG_Y)]);
    expect(evaluateGrounding(s).isFinalizeable).toBe(true);
  });
});

describe('graph ops + inverses', () => {
  beforeEach(() => resetJunctionCounter());

  it('addPipe/removePipe and setLength round-trip through their inverses', () => {
    const s = emptyStructure('s');
    const inv = applyOp(s, { kind: 'addPipe', pipe: pipe('p', [0, 0, 0], ALONG_Y) });
    expect(s.pipes.size).toBe(1);
    applyOp(s, inv);
    expect(s.pipes.size).toBe(0);

    applyOp(s, { kind: 'addPipe', pipe: pipe('p', [0, 0, 0], ALONG_Y, 2) });
    const undoLen = applyOp(s, { kind: 'setLength', pipeId: 'p', length: 3 });
    expect(s.pipes.get('p')!.length).toBe(3);
    applyOp(s, undoLen);
    expect(s.pipes.get('p')!.length).toBe(2);
  });

  it('disconnect removes a socket from its junction', () => {
    const s = build(
      [pipe('a', [0, 0.5, 0], ALONG_Y), pipe('b', [0, 1.5, 0], ALONG_Y)],
      [['a:end1', 'b:end0']],
    );
    expect(s.junctions.size).toBe(1);
    applyOp(s, { kind: 'disconnect', socketId: 'b:end0' });
    const remaining = [...s.junctions.values()][0]?.socketIds ?? [];
    expect(remaining).not.toContain('b:end0');
  });
});

describe('serialization round-trip', () => {
  it('re-derives an identical structure through JSON', () => {
    const s = build(
      [pipe('h', [0.5, 0, 0], ALONG_X), pipe('v', [1, 0.5, 0], ALONG_Y)],
      [['h:end1', 'v:end0']],
    );
    const json = serializeStructure(s, 'L-brace', structureIsIrlBuildable(s));
    const round = deserializeStructure(JSON.parse(JSON.stringify(json)));
    expect(round.pipes.size).toBe(s.pipes.size);
    expect(round.junctions.size).toBe(s.junctions.size);
    expect([...round.pipes.values()][0].length).toBe(1);
    expect(round.junctions.get([...s.junctions.keys()][0])!.socketIds.sort())
      .toEqual([...s.junctions.values()][0].socketIds.sort());
    // fittings are NOT serialized — they re-derive identically
    expect(resolveFitting(round, [...round.junctions.values()][0]).type).toBe('elbow90');
  });

  it('rejects malformed structure JSON', () => {
    expect(() => deserializeStructure({ schemaVersion: 99 })).toThrow();
    expect(() => deserializeStructure(null)).toThrow();
  });
});

describe('compile → existing collider model', () => {
  it('produces schema-valid course items for pipes and fittings', () => {
    const s = build(
      [pipe('h', [0.5, 0, 0], ALONG_X), pipe('v', [1, 0.5, 0], ALONG_Y), pipe('z', [1, 1, 0.5], ALONG_Z)],
      [['h:end1', 'v:end0'], ['v:end1', 'z:end0']],
    );
    const items = compileStructure(s);
    expect(items.filter((i) => i.id?.startsWith('snap_fit_')).length).toBe(2); // two junctions
    expect(items.filter((i) => !i.id?.startsWith('snap_fit_')).length).toBe(3); // three pipes
    expect(validCourse(items)).toBe(true); // plugs straight into physics/render
  });
});
