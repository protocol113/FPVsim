import { describe, expect, it } from 'vitest';
import { MultiplayerRooms } from '../room';
import type { LobbyRules } from '../protocol';

const rules: LobbyRules = {
  trackId: 'field', trackHash: 'hash', raceMode: 'race', laps: 3,
  aircraft: 'justin-5', terrain: 'flat', damage: 'realistic',
};

describe('authoritative multiplayer rooms', () => {
  it('creates, joins, readies, and schedules a bounded host start', () => {
    let now = 10_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    const created = rooms.handle('host', { type: 'create', version: 1, pilotName: 'Host', rules });
    expect(created[0].message).toMatchObject({ type: 'welcome', roomCode: 'AAAAAA', host: true });
    const joined = rooms.handle('guest', { type: 'join', version: 1, pilotName: 'Guest', roomCode: 'AAAAAA' });
    expect(joined[0].message).toMatchObject({ type: 'welcome', host: false });
    expect(rooms.handle('host', { type: 'start', serverTimeMs: now + 5_000 })[0].message).toMatchObject({ code: 'NOT_READY' });
    rooms.handle('guest', { type: 'ready', ready: true });
    const start = rooms.handle('host', { type: 'start', serverTimeMs: now + 5_000 });
    expect(start[0].message).toEqual({ type: 'start', serverTimeMs: 15_000 });
  });

  it('prevents guests changing rules or starting', () => {
    const rooms = new MultiplayerRooms(() => 1_000, () => 0);
    rooms.handle('host', { type: 'create', version: 1, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 1, pilotName: 'G', roomCode: 'AAAAAA' });
    expect(rooms.handle('guest', { type: 'rules', rules: { ...rules, laps: 8 } })[0].message).toMatchObject({ code: 'HOST_ONLY' });
    expect(rooms.handle('guest', { type: 'start', serverTimeMs: 4_000 })[0].message).toMatchObject({ code: 'HOST_ONLY' });
    expect(rooms.handle('guest', { type: 'standings', standings: [] })[0].message).toMatchObject({ code: 'HOST_ONLY' });
  });

  it('drops reordered and excessively frequent snapshots', () => {
    let now = 1_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    rooms.handle('host', { type: 'create', version: 1, pilotName: 'H', rules });
    const base = {
      clientTimeMs: 100, position: [0, 0, 0] as const, rotation: [0, 0, 0, 1] as const,
      velocity: [0, 0, 0] as const, angularVelocity: [0, 0, 0] as const, armed: true, crashed: false,
    };
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 1 } })).toHaveLength(1);
    now += 5;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 2 } })).toEqual([]);
    now += 20;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 1 } })).toEqual([]);
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 3 } })).toHaveLength(1);
  });

  it('migrates host and removes empty rooms', () => {
    const rooms = new MultiplayerRooms(() => 0, () => 0);
    rooms.handle('host', { type: 'create', version: 1, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 1, pilotName: 'G', roomCode: 'AAAAAA' });
    const deliveries = rooms.disconnect('host');
    expect(deliveries[1].message).toMatchObject({ type: 'roster', pilots: [{ id: 'guest', host: true }] });
    rooms.disconnect('guest');
    expect(rooms.roomCount()).toBe(0);
  });
});
