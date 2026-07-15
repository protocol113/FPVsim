import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { itemAxes, rotateVector } from '../course-transform';
import { definitionFromAuthoredRace, RaceTracker, type RaceEvent } from '../../race/tracker';
import { MAX_TRACK_OBJECTS, parseTrackPackage } from '../track-package';
import { VELOCIDRONE_MESHES } from '../velocidrone-meshes';
import { VELOCIDRONE_PREFABS } from '../velocidrone-prefabs';
import {
  convertPosition, convertRotation, importVelocidroneTrack, isVelocidroneTrack,
  type VelocidroneSkip, type VelocidroneTrack,
} from '../velocidrone-import';

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/velocidrone-track-2865.json', import.meta.url), 'utf8',
)) as VelocidroneTrack;

/** Unity -> Three: mirror the Z axis. */
const mirror = (v: readonly number[]): number[] => [v[0], v[1], -v[2]];

describe('velocidrone coordinate remap', () => {
  it('commutes with the Z mirror for arbitrary rotations (handedness proof)', () => {
    // If M is the Unity->Three mirror and R the rotation, the converted
    // quaternion must satisfy R'(M v) = M (R v) for every vector v — i.e.
    // the remapped rotation acts in Three space exactly like the original
    // acted in Unity space. A wrong axis flip fails this for non-yaw quats.
    const rawQuats = [
      [1000, 0, 0, 0], // identity
      [0, 0, 1000, 0], // 180° yaw
      [707, 0, 707, 0], // 90° yaw
      [707, 707, 0, 0], // 90° pitch
      [707, 0, 0, -707], // -90° roll
      [676, -676, -208, -208], // fixture invisible-pole pose
      [500, 500, -500, -500],
      [924, 383, 0, 0],
    ];
    const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.3, -0.8, 0.52]];
    for (const raw of rawQuats) {
      // Unity applies the same Hamilton rotation formula in its own frame.
      const n = Math.hypot(...raw) / 1000;
      const unityQ = [raw[1] / 1000 / n, raw[2] / 1000 / n, raw[3] / 1000 / n, raw[0] / 1000 / n];
      const threeQ = convertRotation(raw);
      for (const v of vectors) {
        const viaUnity = mirror(rotateVector(unityQ, v));
        const viaThree = rotateVector(threeQ, mirror(v));
        for (let axis = 0; axis < 3; axis++) {
          expect(viaThree[axis]).toBeCloseTo(viaUnity[axis], 3);
        }
      }
    }
  });

  it('converts fixed-point centimetre positions into mirrored metres', () => {
    expect(convertPosition([-6364, -1, 8844])).toEqual([-63.64, -0.01, -88.44]);
  });

  it('spaces the fixture gates like a real MultiGP course (unit-divisor proof)', () => {
    // Gate 0 -> gate 1 must be metres apart, not a centimetre-misread pile.
    const byNumber = new Map(fixture.gates.map((entry) => [entry.gate, entry]));
    const a = convertPosition(byNumber.get(0)!.trans.pos);
    const b = convertPosition(byNumber.get(1)!.trans.pos);
    const spacing = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    expect(spacing).toBeGreaterThan(5);
    expect(spacing).toBeLessThan(30);
  });
});

describe('velocidrone track import (fixture: 26-gate MultiGP track 2865)', () => {
  const skips: VelocidroneSkip[] = [];
  const track = importVelocidroneTrack(fixture, {
    name: '2026 TOG MultiGP Qualifier',
    onSkip: (skip) => skips.push(skip),
  });

  it('detects the plaintext VelociDrone shape and nothing else', () => {
    expect(isVelocidroneTrack(fixture)).toBe(true);
    expect(isVelocidroneTrack(track)).toBe(false);
    expect(() => importVelocidroneTrack({ gates: [], barriers: [] })).toThrow();
  });

  it('produces a valid TrackPackage that survives a parse round-trip', () => {
    expect(parseTrackPackage(track)).toEqual(track);
    expect(track.name).toBe('2026 TOG MultiGP Qualifier');
  });

  it('builds 26 checkpoints ordered by VelociDrone gate number', () => {
    expect(track.race?.checkpointIds).toHaveLength(26);
    const byId = new Map(track.course.map((item) => [item.id, item]));
    const checkpoints = track.race!.checkpointIds.map((id) => byId.get(id)!);
    expect(checkpoints[0].type).toBe('arch');
    expect(checkpoints.slice(1).every((item) => item.type === 'gate')).toBe(true);

    // The fixture stores entries out of order (e.g. gate 11 before 10);
    // imported checkpoints must follow the sequence numbers regardless.
    const expected = [...fixture.gates]
      .sort((a, b) => a.gate! - b.gate!)
      .map((entry) => convertPosition(entry.trans.pos));
    checkpoints.forEach((item, index) => {
      expect(item.position[0]).toBeCloseTo(expected[index][0], 6);
      expect(item.position[1]).toBeCloseTo(expected[index][1], 6);
      expect(item.position[2]).toBeCloseTo(expected[index][2], 6);
    });
  });

  it('places the start arch at the mirrored start-gate pose', () => {
    const start = track.course[0];
    expect(start.type).toBe('arch');
    expect(start.position[0]).toBeCloseTo(-63.64, 6);
    expect(start.position[1]).toBeCloseTo(-0.01, 6);
    expect(start.position[2]).toBeCloseTo(-88.44, 6);
    // VelociDrone local +Z becomes CourseItem local -Z, so this raw 180° yaw
    // imports as a zero-yaw course checkpoint.
    expect(start.rotation).toBeUndefined();
    expect(start.yaw).toBeCloseTo(0, 6);
  });

  it('maps VelociDrone local +Z to CourseItem forward for every checkpoint', () => {
    const byId = new Map(track.course.map((item) => [item.id, item]));
    const checkpoints = track.race!.checkpointIds.map((id) => byId.get(id)!);
    const authored = [...fixture.gates].sort((a, b) => a.gate! - b.gate!);
    checkpoints.forEach((item, index) => {
      const sourceForward = rotateVector(convertRotation(authored[index].trans.rot), [0, 0, 1]);
      const actual = itemAxes(item).forward;
      expect(actual[0]).toBeCloseTo(sourceForward[0], 6);
      expect(actual[1]).toBeCloseTo(sourceForward[1], 6);
      expect(actual[2]).toBeCloseTo(sourceForward[2], 6);
    });
  });

  it('counts a complete imported lap through the authored checkpoint order', () => {
    const definition = definitionFromAuthoredRace(track.course, track.race!)!;
    const events: RaceEvent[] = [];
    const tracker = new RaceTracker(definition, (event) => events.push(event));
    let atUs = 0;
    const updateWorld = (world: readonly number[]): void => {
      // Three world -> NED, inverse of the renderer/tracker's mapping.
      tracker.update([-world[2], world[0], -world[1]], atUs += 1_000, true);
    };
    for (const checkpoint of [...definition.checkpoints, definition.checkpoints[0]]) {
      const forward = checkpoint.forward!;
      const entrySign = checkpoint.bidirectional ? 1 : -1;
      updateWorld(checkpoint.position.map((value, axis) => value + forward[axis] * entrySign) as number[]);
      updateWorld(checkpoint.position.map((value, axis) => value - forward[axis] * entrySign) as number[]);
    }
    expect(events[0]?.type).toBe('start');
    expect(events.filter((event) => event.type === 'checkpoint')).toHaveLength(25);
    expect(events.filter((event) => event.type === 'lap')).toHaveLength(1);
  });

  it('applies the documented mapping policy to barriers', () => {
    const count = (type: string): number =>
      track.course.filter((item) => item.type === type).length;
    expect(count('pylon')).toBe(34); // cones
    expect(count('box')).toBe(18); // Block* walls and platforms
    expect(count('flag')).toBe(9); // AttoFlag + WDCFlag2
    expect(track.course).toHaveLength(26 + 34 + 18 + 9);

    // Everything else is skipped loudly, never silently.
    expect(skips).toHaveLength(fixture.barriers.length - 34 - 18 - 9);
    expect(skips.every((skip) => skip.reason.length > 0)).toBe(true);
    expect(skips.filter((skip) => skip.reason === 'spline barrier')).toHaveLength(11);
    expect(skips.some((skip) => skip.type === 'Trees')).toBe(true);
  });

  it('uses the real VelociDrone gate assets with measured apertures', () => {
    const byId = new Map(track.course.map((item) => [item.id, item]));
    const checkpoints = track.race!.checkpointIds.map((id) => byId.get(id)!);
    // 150 -> MultiGP square (visible), 170 -> MGP 4m flag (visible),
    // 88/2231 -> invisible triggers -> phantom direction checkpoints.
    const squares = checkpoints.filter((item) => item.mesh === 'DefaultMultiGPSquare');
    const flags = checkpoints.filter((item) => item.mesh === 'DefaultMGP4MFlag');
    expect(squares).toHaveLength(13);
    expect(flags).toHaveLength(5);
    expect(flags.every((item) => item.bidirectional)).toBe(true);
    expect(checkpoints.filter((item) => item.mesh !== 'DefaultMGP4MFlag')
      .every((item) => item.bidirectional === undefined)).toBe(true);
    expect(checkpoints.filter((item) => !item.mesh)).toHaveLength(8);
    // measured 5 ft aperture: 1.524 m opening centred on VelociDrone's own
    // trigger height (0.7 m), floor-to-1.52 m tall.
    expect(squares[0].aperture).toEqual({ width: 1.524, height: 1.52, center: [0, 0.7, 0] });
    expect(squares[0].size).toBeCloseTo(1.524, 6);
    // flag checkpoint: crossing zone offset beside the pole, pole collider only
    expect(flags[0].aperture?.center).toEqual([-2, 2.5, 0]);
    expect(flags[0].colliders).toEqual(VELOCIDRONE_MESHES.DefaultMGP4MFlag.colliders);
  });

  it('imports VelociDrone invisible checkpoints as pass-through phantom triggers', () => {
    const byId = new Map(track.course.map((item) => [item.id, item]));
    const checkpoints = track.race!.checkpointIds.map((id) => byId.get(id)!);
    // The fixture's 8 invisible checkpoints (prefabs 88 + 2231) become phantom
    // direction gates: still ordered timing planes, but not solid or drawn.
    const phantoms = checkpoints.filter((item) => item.phantom);
    expect(phantoms).toHaveLength(8);
    expect(phantoms.every((item) => item.mesh === undefined)).toBe(true);
    expect(phantoms.every((item) => item.aperture !== undefined)).toBe(true);
    // A phantom is a checkpoint, so it must carry the minimal placeholder
    // collider the schema requires, and it must be a gate (never solid frame).
    expect(phantoms.every((item) => item.type === 'gate')).toBe(true);
    expect(phantoms.every((item) => item.colliders.length === 1)).toBe(true);
    // No visible gate is ever flagged phantom.
    expect(track.course.filter((item) => item.mesh && item.phantom)).toEqual([]);
    // The whole package still validates and round-trips.
    expect(parseTrackPackage(track).course.filter((item) => item.phantom)).toHaveLength(8);
  });

  it('places race checkpoints at the authored aperture, not the item origin', () => {
    const definition = definitionFromAuthoredRace(track.course, track.race!);
    expect(definition).not.toBeNull();
    const byId = new Map(track.course.map((item) => [item.id, item]));
    const flagIndex = track.race!.checkpointIds.findIndex((id) => byId.get(id)!.mesh === 'DefaultMGP4MFlag');
    const item = byId.get(track.race!.checkpointIds[flagIndex])!;
    const checkpoint = definition!.checkpoints[flagIndex];
    // world position = item pose applied to the local aperture centre
    const q = item.rotation ?? [0, Math.sin(item.yaw / 2), 0, Math.cos(item.yaw / 2)];
    const offset = rotateVector(q, [-2, 2.5, 0]);
    expect(checkpoint.position[0]).toBeCloseTo(item.position[0] + offset[0], 6);
    expect(checkpoint.position[1]).toBeCloseTo(item.position[1] + offset[1], 6);
    expect(checkpoint.position[2]).toBeCloseTo(item.position[2] + offset[2], 6);
    expect(checkpoint.width).toBe(4);
    // the start arch keeps its measured square-gate aperture
    expect(definition!.checkpoints[0].width).toBeCloseTo(1.524, 6);
    expect(definition!.checkpoints[0].height).toBeCloseTo(1.52, 6);
  });

  it('scales Block barriers into their authored wall dimensions', () => {
    // Fixture blocks include a 0.22 x 1 x 31.85 m course-boundary wall.
    const walls = track.course.filter((item) => item.type === 'box');
    expect(walls.some((item) => {
      const collider = item.colliders[0];
      return collider.kind === 'box'
        && Math.abs(collider.size[0] - 0.22) < 1e-6
        && Math.abs(collider.size[1] - 1) < 1e-6
        && Math.abs(collider.size[2] - 31.85) < 1e-6;
    })).toBe(true);
  });

  it('preserves the race route and trims excess scenery to the package budget', () => {
    const supported = fixture.barriers.find((entry) => /^Block/.test(
      VELOCIDRONE_PREFABS.get(entry.prefab)?.name ?? '',
    ))!;
    const crowded: VelocidroneTrack = {
      gates: fixture.gates,
      barriers: Array.from({ length: 700 }, (_, index) => ({
        ...structuredClone(supported),
        trans: { ...structuredClone(supported.trans), pos: [index * 10, 0, 0] },
      })),
    };
    const crowdedSkips: VelocidroneSkip[] = [];
    const imported = importVelocidroneTrack(crowded, { onSkip: (skip) => crowdedSkips.push(skip) });
    expect(imported.course).toHaveLength(MAX_TRACK_OBJECTS);
    expect(imported.race?.checkpointIds).toHaveLength(26);
    expect(crowdedSkips.some((skip) => skip.reason.includes('track object limit'))).toBe(true);
    expect(() => parseTrackPackage(imported)).not.toThrow();
  });
});
