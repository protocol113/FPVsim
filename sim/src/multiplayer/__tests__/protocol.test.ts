import { describe, expect, it } from 'vitest';
import {
  MULTIPLAYER_PROTOCOL_VERSION,
  cleanPilotName,
  isPilotSnapshot,
  normalizeRoomCode,
  parseClientMessage,
  type LobbyRules,
  type PilotSnapshot,
} from '../protocol';

const rules: LobbyRules = {
  trackId: 'multigp-field', trackHash: 'sha256-test', raceMode: 'race', laps: 3,
  aircraft: 'aer-elite-11', terrain: 'flat', damage: 'realistic',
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
  });

  it('rejects malformed, oversized, and unsupported messages', () => {
    expect(parseClientMessage('{nope')).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'create', version: 99, pilotName: 'J', rules }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'join', version: 1, roomCode: 'ABC', pilotName: 'J' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'snapshot', snapshot: { ...snapshot, sequence: -1 } }))).toBeNull();
    expect(parseClientMessage(' '.repeat(16_385))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'admin' }))).toBeNull();
  });

  it('bounds lobby rules used by the authoritative host', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, laps: 100 } }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'rules', rules: { ...rules, terrain: 'lava' } }))).toBeNull();
  });

  it('bounds host-published standings', () => {
    const standing = { pilotId: 'p1', lap: 2, nextCheckpoint: 4, finished: false, raceTimeMs: null, bestLapMs: 12_300 };
    expect(parseClientMessage(JSON.stringify({ type: 'standings', standings: [standing] }))).not.toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: 'standings', standings: [{ ...standing, lap: 100 }] }))).toBeNull();
  });
});
