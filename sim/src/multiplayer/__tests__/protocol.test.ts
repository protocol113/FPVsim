import { describe, expect, it } from 'vitest';
import {
  MULTIPLAYER_PROTOCOL_VERSION,
  cleanChatText,
  cleanPilotName,
  isPilotSnapshot,
  normalizeRoomCode,
  parseClientMessage,
  type LobbyRules,
  type PilotSnapshot,
} from '../protocol';
import { encodeHeightmapLuma, HEIGHTMAP_RESOLUTION } from '../../map/terrain';

const rules: LobbyRules = {
  trackId: 'multigp-field', trackHash: 'a'.repeat(64), configurationHash: 'b'.repeat(64), trackShare: 'abcdefghijklmnop', raceMode: 'race', laps: 3, gridSlots: 8,
  aircraft: 'aer-elite-11',
  batteryMode: 'realistic',
  terrain: { profile: 'flat', theme: 'grass', seed: 7331, amplitudeScale: 1 },
  damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
  wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815 },
  videoLink: { enabled: false, powerMw: 25, rangeScale: 1, interference: 0 },
};

const snapshot: PilotSnapshot = {
  sequence: 42, clientTimeMs: 1234,
  position: [1, 2, -3], rotation: [0, 0, 0, 1],
  velocity: [20, 0, -2], angularVelocity: [0.2, -0.1, 1.5],
  armed: true, crashed: false,
};

describe('multiplayer protocol boundary', () => {
  it('normalizes human room input and pilot display names', () => {
    expect(normalizeRoomCode(' ab-10iz ')).toBe('ABIZ');
    expect(cleanPilotName('  Justin\n   FPV  ')).toBe('Justin FPV');
  });

  it('keeps room chat plain, readable, and bounded', () => {
    expect(cleanChatText('  meet\n at   gate 4 \u202eabc  ')).toBe('meet at gate 4 abc');
    expect(parseClientMessage(JSON.stringify({ type: 'chat', text: '  Good luck!  ' })))
      .toEqual({ type: 'chat', text: 'Good luck!' });
    expect(parseClientMessage(JSON.stringify({ type: 'chat', text: '\n\t' }))).toBeNull();
    expect(cleanChatText('x'.repeat(300))).toHaveLength(240);
  });

  it('accepts only authenticated protocol-current room resumes', () => {
    const resume = {
      type: 'resume', version: MULTIPLAYER_PROTOCOL_VERSION, roomCode: 'abc234',
      pilotId: 'pilot_identity', reconnectToken: 'a'.repeat(32),
    };
    expect(parseClientMessage(JSON.stringify(resume))).toMatchObject({ type: 'resume', roomCode: 'ABC234' });
    expect(parseClientMessage(JSON.stringify({ ...resume, reconnectToken: 'guess' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ ...resume, version: MULTIPLAYER_PROTOCOL_VERSION - 1 }))).toBeNull();
  });

  it('requires an explicit pilot or spectator role when joining', () => {
    const join = { type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, roomCode: 'ABC234', pilotName: 'Viewer' };
    expect(parseClientMessage(JSON.stringify(join))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ ...join, spectator: true }))).toEqual({ ...join, spectator: true });
    expect(parseClientMessage(JSON.stringify({ ...join, spectator: false }))).toEqual({ ...join, spectator: false });
  });

  it('accepts a valid create and sanitizes the name', () => {
    expect(parseClientMessage(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION,
      pilotName: '  Justin   FPV ', rules,
    }))).toEqual({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION,
      pilotName: 'Justin FPV', rules,
    });
  });

  it('accepts normalized snapshots and rejects impossible quaternions', () => {
    expect(isPilotSnapshot(snapshot)).toBe(true);
    expect(isPilotSnapshot({ ...snapshot, rotation: [0, 0, 0, 0] })).toBe(false);
    expect(isPilotSnapshot({ ...snapshot, position: [Number.NaN, 0, 0] })).toBe(false);
    expect(isPilotSnapshot({ ...snapshot, velocity: [1001, 0, 0] })).toBe(false);
    expect(isPilotSnapshot({ ...snapshot, velocity: [81, 0, 0] })).toBe(false);
    expect(isPilotSnapshot({ ...snapshot, angularVelocity: [31, 0, 0] })).toBe(false);
  });

  it('accepts the bounded host heat-control command', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'abort' }))).toEqual({ type: 'abort' });
    expect(parseClientMessage(JSON.stringify({ type: 'remove', targetPilotId: 'a'.repeat(32) })))
      .toEqual({ type: 'remove', targetPilotId: 'a'.repeat(32) });
    expect(parseClientMessage(JSON.stringify({ type: 'remove', targetPilotId: 'short' }))).toBeNull();
  });

  it('rejects malformed, oversized, and unsupported messages', () => {
    expect(parseClientMessage('{nope')).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'create', version: 99, pilotName: 'J', rules }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'join', version: 1, roomCode: 'ABC', pilotName: 'J' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'snapshot', snapshot: { ...snapshot, sequence: -1 } }))).toBeNull();
    expect(parseClientMessage(' '.repeat(262_145))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'admin' }))).toBeNull();
  });

  it('bounds lobby rules used by the authoritative host', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, aircraft: 'ozr-5x' } }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, laps: 100 } }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, batteryMode: 'magic' } }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, terrain: { ...rules.terrain, profile: 'lava' } } }))).toBeNull();
    const heightmap = encodeHeightmapLuma(new Uint8ClampedArray(HEIGHTMAP_RESOLUTION * HEIGHTMAP_RESOLUTION * 4));
    expect(parseClientMessage(JSON.stringify({
      type: 'rules', rules: { ...rules, terrain: { ...rules.terrain, profile: 'heightmap', heightmap } },
    }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({
      type: 'rules', rules: { ...rules, terrain: { ...rules.terrain, profile: 'heightmap', heightmap: 'short' } },
    }))).toBeNull();
  });

  it('bounds host-published standings', () => {
    const standing = {
      pilotId: 'p1', lap: 2, nextCheckpoint: 4, finished: false, dnf: false,
      raceTimeMs: null, bestLapMs: 12_300, bestThreeMs: null,
    };
    expect(parseClientMessage(JSON.stringify({ type: 'standings', standings: [standing] }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'standings', standings: [{ ...standing, lap: 10_000 }] }))).toBeNull();
  });
});
