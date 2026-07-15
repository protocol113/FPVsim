import { describe, expect, it } from 'vitest';
import { MultiplayerRooms } from '../room';
import type { LobbyRules } from '../protocol';

const rules: LobbyRules = {
  trackId: 'field-track', trackHash: 'a'.repeat(64), configurationHash: 'b'.repeat(64), trackShare: 'abcdefghijklmnop', raceMode: 'race', laps: 3, gridSlots: 8,
  aircraft: 'justin-5',
  batteryMode: 'realistic',
  terrain: { profile: 'flat', theme: 'grass', seed: 7331, amplitudeScale: 1 },
  damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
  wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815 },
  videoLink: { enabled: false, powerMw: 25, rangeScale: 1, interference: 0 },
};

describe('authoritative multiplayer rooms', () => {
  it('creates, joins, readies, and schedules a bounded host start', () => {
    let now = 10_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    const created = rooms.handle('host', { type: 'create', version: 1, pilotName: 'Host', rules });
    expect(created[0].message).toMatchObject({ type: 'welcome', roomCode: 'AAAAAA', host: true });
    const joined = rooms.handle('guest', { type: 'join', version: 7, pilotName: 'Guest', roomCode: 'AAAAAA', spectator: false });
    expect(joined[0].message).toMatchObject({ type: 'welcome', host: false });
    expect(rooms.handle('host', { type: 'start', serverTimeMs: now + 5_000 })[0].message).toMatchObject({ code: 'NOT_READY' });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    const start = rooms.handle('host', { type: 'start', serverTimeMs: now + 5_000 });
    expect(start[0].message).toEqual({ type: 'start', serverTimeMs: 15_000 });
  });

  it('prevents guests changing rules or starting', () => {
    const rooms = new MultiplayerRooms(() => 1_000, () => 0);
    rooms.handle('host', { type: 'create', version: 1, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    expect(rooms.handle('guest', { type: 'rules', rules: { ...rules, laps: 8 } })[0].message).toMatchObject({ code: 'HOST_ONLY' });
    expect(rooms.handle('guest', { type: 'start', serverTimeMs: 4_000 })[0].message).toMatchObject({ code: 'HOST_ONLY' });
    expect(rooms.handle('guest', { type: 'standings', standings: [] })[0].message).toMatchObject({ code: 'SERVER_AUTHORITY' });
    expect(rooms.handle('guest', { type: 'ready', ready: true, configurationHash: 'c'.repeat(64) })[0].message)
      .toMatchObject({ code: 'CONFIG_MISMATCH' });
  });

  it('broadcasts bounded pilot and spectator chat with server-owned identity', () => {
    let now = 1_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    rooms.handle('host', { type: 'create', version: 9, pilotName: 'Host', rules });
    rooms.handle('viewer', { type: 'join', version: 9, pilotName: 'Viewer', roomCode: 'AAAAAA', spectator: true });
    const delivery = rooms.handle('viewer', { type: 'chat', text: 'Nice line!' });
    expect(delivery).toEqual([{
      recipients: 'room',
      message: { type: 'chat', message: {
        id: 1, pilotId: 'viewer', pilotName: 'Viewer', text: 'Nice line!', serverTimeMs: 1_000,
      } },
    }]);

    for (let i = 0; i < 4; i++) {
      now += 1;
      expect(rooms.handle('viewer', { type: 'chat', text: `message ${i}` })[0].message).toMatchObject({ type: 'chat' });
    }
    expect(rooms.handle('viewer', { type: 'chat', text: 'too fast' })[0].message)
      .toMatchObject({ type: 'error', code: 'CHAT_RATE' });

    now += 10_001;
    rooms.handle('viewer', { type: 'chat', text: 'back again' });
    const lateJoin = rooms.handle('guest', {
      type: 'join', version: 9, pilotName: 'Guest', roomCode: 'AAAAAA', spectator: false,
    })[0].message;
    expect(lateJoin).toMatchObject({
      type: 'welcome', chat: [
        { id: 1, pilotName: 'Viewer', text: 'Nice line!' },
        { id: 2, text: 'message 0' },
        { id: 3, text: 'message 1' },
        { id: 4, text: 'message 2' },
        { id: 5, text: 'message 3' },
        { id: 6, text: 'back again' },
      ],
    });
  });

  it('retains only the newest fifty chat messages', () => {
    let now = 0;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    rooms.handle('host', { type: 'create', version: 9, pilotName: 'Host', rules });
    for (let i = 0; i < 55; i++) {
      rooms.handle('host', { type: 'chat', text: `line ${i}` });
      now += 10_001;
    }
    const welcome = rooms.handle('guest', {
      type: 'join', version: 9, pilotName: 'Guest', roomCode: 'AAAAAA', spectator: false,
    })[0].message;
    if (welcome.type !== 'welcome') throw new Error('expected welcome');
    expect(welcome.chat).toHaveLength(50);
    expect(welcome.chat[0].text).toBe('line 5');
    expect(welcome.chat.at(-1)?.text).toBe('line 54');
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
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 2, clientTimeMs: 105 } })).toEqual([]);
    now += 20;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 1, clientTimeMs: 125 } })).toEqual([]);
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 3, clientTimeMs: 125 } })).toHaveLength(1);
  });

  it('drops impossible armed teleports but permits high-speed flight and disarmed resets', () => {
    let now = 1_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    rooms.handle('host', { type: 'create', version: 9, pilotName: 'H', rules });
    const base = {
      clientTimeMs: 1_000, position: [0, 0, 0] as const, rotation: [1, 0, 0, 0] as const,
      velocity: [40, 0, 0] as const, angularVelocity: [0, 0, 0] as const, armed: true, crashed: false,
    };
    expect(rooms.handle('host', { type: 'snapshot', snapshot: { ...base, sequence: 1 } })).toHaveLength(1);
    now += 33;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: {
      ...base, sequence: 2, clientTimeMs: 1_033, position: [1.32, 0, 0],
    } })).toHaveLength(1);
    now += 33;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: {
      ...base, sequence: 3, clientTimeMs: 1_066, position: [20, 0, 0],
    } })).toEqual([]);
    now += 33;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: {
      ...base, sequence: 4, clientTimeMs: 1_099, position: [50, 0, 0], armed: false,
    } })).toHaveLength(1);
  });

  it('does not let reconnect reset the armed-flight movement envelope', () => {
    let now = 1_000;
    const rooms = new MultiplayerRooms(() => now, () => 0, () => 'd'.repeat(32));
    rooms.handle('host', { type: 'create', version: 9, pilotName: 'H', rules });
    rooms.handle('host', { type: 'snapshot', snapshot: {
      sequence: 1, clientTimeMs: 1_000, position: [0, 0, 0], rotation: [1, 0, 0, 0],
      velocity: [0, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
    } });
    const disconnected = rooms.disconnect('host')!;
    now += 33;
    rooms.handle('resumed', {
      type: 'resume', version: 9, roomCode: 'AAAAAA', pilotId: disconnected.pilotId,
      reconnectToken: disconnected.reconnectToken,
    });
    expect(rooms.handle('resumed', { type: 'snapshot', snapshot: {
      sequence: 1, clientTimeMs: 10, position: [20, 0, 0], rotation: [1, 0, 0, 0],
      velocity: [0, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
    } })).toEqual([]);
  });

  it('rejects snapshot clocks that diverge from relay time', () => {
    let now = 10_000;
    const rooms = new MultiplayerRooms(() => now, () => 0);
    rooms.handle('host', { type: 'create', version: 9, pilotName: 'H', rules });
    const base = {
      sequence: 1, clientTimeMs: now, position: [0, 0, 0] as const, rotation: [1, 0, 0, 0] as const,
      velocity: [0, 0, 0] as const, angularVelocity: [0, 0, 0] as const, armed: true, crashed: false,
    };
    expect(rooms.handle('host', { type: 'snapshot', snapshot: base })).toHaveLength(1);
    now += 20;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: {
      ...base, sequence: 2, clientTimeMs: now + 10_000,
    } })).toEqual([]);
    now += 20;
    expect(rooms.handle('host', { type: 'snapshot', snapshot: {
      ...base, sequence: 3, clientTimeMs: now,
    } })).toHaveLength(1);
  });

  it('reserves a disconnected identity, then migrates host and removes the room on expiry', () => {
    const rooms = new MultiplayerRooms(() => 0, () => 0, () => 'a'.repeat(32));
    rooms.handle('host', { type: 'create', version: 1, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    const disconnected = rooms.disconnect('host')!;
    expect(disconnected.deliveries.at(-1)?.message).toMatchObject({
      type: 'roster', pilots: [{ id: 'host', host: true, connected: false }, { id: 'guest', host: false }],
    });
    const expiredHost = rooms.expireDisconnected('host', disconnected.reconnectToken)!;
    expect(expiredHost.deliveries.at(-1)?.message).toMatchObject({
      type: 'roster', pilots: [{ id: 'guest', host: true, connected: true }],
    });
    const guest = rooms.disconnect('guest')!;
    rooms.expireDisconnected('guest', guest.reconnectToken);
    expect(rooms.roomCount()).toBe(0);
  });

  it('resumes the same pilot identity and grid order only with its secret token', () => {
    const rooms = new MultiplayerRooms(() => 0, () => 0, () => 'b'.repeat(32));
    const welcome = rooms.handle('host', { type: 'create', version: 7, pilotName: 'H', rules })[0].message;
    if (welcome.type !== 'welcome') throw new Error('expected welcome');
    rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: welcome.roomCode, spectator: false });
    const disconnected = rooms.disconnect('guest')!;
    expect(rooms.handle('attacker', {
      type: 'resume', version: 7, roomCode: welcome.roomCode, pilotId: 'guest', reconnectToken: 'c'.repeat(32),
    })[0].message).toMatchObject({ code: 'RESUME_FAILED' });
    const resumed = rooms.handle('guest-new-socket', {
      type: 'resume', version: 7, roomCode: welcome.roomCode,
      pilotId: disconnected.pilotId, reconnectToken: disconnected.reconnectToken,
    });
    expect(resumed[0].message).toMatchObject({
      type: 'welcome', pilotId: 'guest', reconnectToken: 'b'.repeat(32),
      pilots: [{ id: 'host' }, { id: 'guest', connected: true }],
    });
    expect(rooms.expireDisconnected('guest', disconnected.reconnectToken)).toBeNull();
  });

  it('never admits more pilots than the authored starting grid', () => {
    const rooms = new MultiplayerRooms(() => 0, () => 0);
    rooms.handle('host', { type: 'create', version: 2, pilotName: 'H', rules: { ...rules, gridSlots: 1 } });
    expect(rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: 'AAAAAA', spectator: false })[0].message)
      .toMatchObject({ code: 'ROOM_FULL' });
  });

  it('admits bounded spectators without consuming a grid slot or race authority', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 7, pilotName: 'H', rules: { ...rules, gridSlots: 1 } });
    const watched = rooms.handle('viewer', {
      type: 'join', version: 7, pilotName: 'Viewer', roomCode: 'AAAAAA', spectator: true,
    });
    expect(watched[0].message).toMatchObject({ type: 'welcome', spectator: true });
    expect(rooms.handle('viewer', { type: 'ready', ready: true, configurationHash: rules.configurationHash })[0].message)
      .toMatchObject({ code: 'SPECTATOR' });
    expect(rooms.handle('viewer', { type: 'snapshot', snapshot: {
      sequence: 1, clientTimeMs: 0, position: [0, 0, 0], rotation: [1, 0, 0, 0],
      velocity: [0, 0, 0], angularVelocity: [0, 0, 0], armed: false, crashed: false,
    } })).toEqual([]);
    expect(rooms.handle('host', { type: 'start', serverTimeMs: 15_000 })[0].message)
      .toEqual({ type: 'start', serverTimeMs: 15_000 });
    rooms.publishStandings('AAAAAA', [{
      pilotId: 'host', lap: 2, nextCheckpoint: 4, finished: false, dnf: false,
      raceTimeMs: null, bestLapMs: 28_000, bestThreeMs: null,
    }]);
    expect(rooms.handle('viewer2', {
      type: 'join', version: 7, pilotName: 'Viewer 2', roomCode: 'AAAAAA', spectator: true,
    })[0].message).toMatchObject({
      type: 'welcome', raceActive: true, standings: [{ pilotId: 'host', lap: 2, nextCheckpoint: 4 }],
    });
    expect(rooms.handle('pilot2', {
      type: 'join', version: 7, pilotName: 'P2', roomCode: 'AAAAAA', spectator: false,
    })[0].message).toMatchObject({ code: 'RACE_ACTIVE' });
    expect(rooms.handle('host', { type: 'start', serverTimeMs: 16_000 })[0].message)
      .toMatchObject({ code: 'RACE_ACTIVE' });
    expect(rooms.handle('host', { type: 'rules', rules: { ...rules, laps: 5 } })[0].message)
      .toMatchObject({ code: 'RACE_ACTIVE' });
  });

  it('aborts an active race instead of silently changing authority', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 3, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    const messages = rooms.disconnect('host')!.deliveries.map((delivery) => delivery.message);
    expect(messages).toContainEqual({
      type: 'race-aborted', reason: 'The race host disconnected. Return to the grid for a restart.',
    });
    expect(messages.at(-1)).toMatchObject({
      type: 'roster', pilots: [{ id: 'host', host: false, connected: false }, { id: 'guest', host: true, ready: true }],
    });
  });

  it('treats an explicit host leave as a heat abort before migrating lobby authority', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 7, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 7, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    const messages = rooms.handle('host', { type: 'leave' }).map((delivery) => delivery.message);
    expect(messages[0]).toEqual({
      type: 'race-aborted', reason: 'The race host left. Return to the grid for a restart.',
    });
    expect(messages.at(-1)).toMatchObject({ type: 'roster', pilots: [{ id: 'guest', host: true }] });
  });

  it('preserves an explicit mid-heat guest departure as DNF without blocking the next grid', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 10, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 10, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });

    const departure = rooms.handle('guest', { type: 'leave' });
    expect(departure.map((delivery) => delivery.message)).toEqual([
      { type: 'pilot-left', pilotId: 'guest' },
      expect.objectContaining({
        type: 'roster', pilots: expect.arrayContaining([
          expect.objectContaining({ id: 'guest', connected: false, retired: true }),
        ]),
      }),
    ]);
    expect(rooms.publishStandings('AAAAAA', [
      { pilotId: 'host', lap: 3, nextCheckpoint: 0, finished: true, dnf: false, raceTimeMs: 60_000, bestLapMs: 19_000, bestThreeMs: 60_000 },
      { pilotId: 'guest', lap: 1, nextCheckpoint: 2, finished: false, dnf: true, raceTimeMs: null, bestLapMs: null, bestThreeMs: null },
    ])[0].message).toMatchObject({
      type: 'standings', standings: expect.arrayContaining([
        expect.objectContaining({ pilotId: 'guest', dnf: true }),
      ]),
    });

    rooms.handle('replacement', { type: 'join', version: 10, pilotName: 'R', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('replacement', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    const nextStart = rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    expect(nextStart.map((delivery) => delivery.message.type)).toEqual(['start', 'roster']);
    expect(rooms.roomState('AAAAAA')?.pilots.map((pilot) => pilot.id)).toEqual(['host', 'replacement']);
  });

  it('retires a disconnected active racer only after reconnect grace expires', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0, () => 'e'.repeat(32));
    rooms.handle('host', { type: 'create', version: 10, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 10, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });

    const disconnected = rooms.disconnect('guest')!;
    expect(rooms.roomState('AAAAAA')?.pilots.find((pilot) => pilot.id === 'guest')).toMatchObject({
      connected: false, retired: false,
    });
    const expired = rooms.expireDisconnected(disconnected.pilotId, disconnected.reconnectToken)!;
    expect(expired.deliveries[0].message).toMatchObject({
      type: 'roster', pilots: expect.arrayContaining([
        expect.objectContaining({ id: 'guest', connected: false, retired: true }),
      ]),
    });
    expect(rooms.handle('guest-new', {
      type: 'resume', version: 10, roomCode: 'AAAAAA', pilotId: 'guest', reconnectToken: disconnected.reconnectToken,
    })[0].message).toMatchObject({ type: 'error', code: 'RESUME_FAILED' });
  });

  it('lets only the host abort a heat and requires a fresh guest ready state', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 11, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 11, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    expect(rooms.handle('host', { type: 'abort' })[0].message).toMatchObject({ code: 'NO_ACTIVE_RACE' });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    expect(rooms.handle('guest', { type: 'abort' })[0].message).toMatchObject({ code: 'HOST_ONLY' });

    const aborted = rooms.handle('host', { type: 'abort' }).map((delivery) => delivery.message);
    expect(aborted).toEqual([
      { type: 'race-aborted', reason: 'The host stopped the heat. Return to the grid for a restart.' },
      expect.objectContaining({
        type: 'roster', pilots: [
          expect.objectContaining({ id: 'host', ready: true }),
          expect.objectContaining({ id: 'guest', ready: false }),
        ],
      }),
    ]);
    expect(rooms.roomState('AAAAAA')?.started).toBe(false);
    expect(rooms.handle('host', { type: 'start', serverTimeMs: 15_000 })[0].message).toMatchObject({ code: 'NOT_READY' });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    expect(rooms.handle('host', { type: 'start', serverTimeMs: 15_000 })[0].message).toEqual({
      type: 'start', serverTimeMs: 15_000,
    });
  });

  it('lets the host remove a lobby member and immediately frees the grid slot', () => {
    const twoSlots = { ...rules, gridSlots: 2 };
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 12, pilotName: 'H', rules: twoSlots });
    rooms.handle('guest', { type: 'join', version: 12, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    expect(rooms.handle('guest', { type: 'remove', targetPilotId: 'host' })[0].message)
      .toMatchObject({ code: 'HOST_ONLY' });
    expect(rooms.handle('host', { type: 'remove', targetPilotId: 'host' })[0].message)
      .toMatchObject({ code: 'INVALID_TARGET' });
    const removed = rooms.handle('host', { type: 'remove', targetPilotId: 'guest' });
    expect(removed.map((delivery) => delivery.message)).toEqual([
      { type: 'removed', reason: 'The host removed you from the room.' },
      { type: 'pilot-left', pilotId: 'guest' },
      expect.objectContaining({ type: 'roster', pilots: [expect.objectContaining({ id: 'host' })] }),
    ]);
    expect(rooms.handle('guest', { type: 'chat', text: 'still here' })[0].message)
      .toMatchObject({ code: 'NOT_IN_ROOM' });
    expect(rooms.handle('replacement', {
      type: 'join', version: 12, pilotName: 'R', roomCode: 'AAAAAA', spectator: false,
    })[0].message).toMatchObject({ type: 'welcome', spectator: false });
  });

  it('turns a host-removed active racer into a retained authoritative DNF', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 12, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 12, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });

    const removed = rooms.handle('host', { type: 'remove', targetPilotId: 'guest' });
    expect(removed[0]).toEqual({ recipients: ['guest'], message: { type: 'removed', reason: 'The host assigned you a DNF.' } });
    expect(rooms.roomState('AAAAAA')?.pilots.find((pilot) => pilot.id === 'guest')).toMatchObject({
      connected: false, retired: true,
    });
    expect(rooms.publishStandings('AAAAAA', [
      { pilotId: 'host', lap: 2, nextCheckpoint: 1, finished: false, dnf: false, raceTimeMs: null, bestLapMs: null, bestThreeMs: null },
      { pilotId: 'guest', lap: 0, nextCheckpoint: 0, finished: false, dnf: true, raceTimeMs: null, bestLapMs: null, bestThreeMs: null },
    ])[0].message).toMatchObject({
      type: 'standings', standings: expect.arrayContaining([expect.objectContaining({ pilotId: 'guest', dnf: true })]),
    });
    expect(rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash })[0].message)
      .toMatchObject({ code: 'NOT_IN_ROOM' });
  });

  it('preserves a completed result and pilot identity when the host removes them after the heat', () => {
    const rooms = new MultiplayerRooms(() => 10_000, () => 0);
    rooms.handle('host', { type: 'create', version: 12, pilotName: 'H', rules });
    rooms.handle('guest', { type: 'join', version: 12, pilotName: 'G', roomCode: 'AAAAAA', spectator: false });
    rooms.handle('guest', { type: 'ready', ready: true, configurationHash: rules.configurationHash });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    rooms.publishStandings('AAAAAA', [
      { pilotId: 'host', lap: 3, nextCheckpoint: 0, finished: true, dnf: false, raceTimeMs: 60_000, bestLapMs: 19_000, bestThreeMs: 60_000 },
      { pilotId: 'guest', lap: 3, nextCheckpoint: 0, finished: true, dnf: false, raceTimeMs: 62_000, bestLapMs: 20_000, bestThreeMs: 62_000 },
    ]);
    expect(rooms.handle('host', { type: 'remove', targetPilotId: 'guest' })[0].message).toEqual({
      type: 'removed', reason: 'The host removed you from the room.',
    });
    expect(rooms.roomState('AAAAAA')?.pilots.find((pilot) => pilot.id === 'guest')).toMatchObject({
      name: 'G', connected: false, retired: true,
    });
    rooms.handle('host', { type: 'start', serverTimeMs: 15_000 });
    expect(rooms.roomState('AAAAAA')?.pilots.map((pilot) => pilot.id)).toEqual(['host']);
  });
});
