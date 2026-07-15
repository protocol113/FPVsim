import { createServer, type Server } from 'node:http';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  attachMultiplayerRelay, type MultiplayerRelay, type MultiplayerRelayOptions,
} from '../../../multiplayer-relay';
import { MULTIPLAYER_PROTOCOL_VERSION, type LobbyRules, type ServerMessage } from '../protocol';
import { arch, gate } from '../../map/course';
import { createTrackPackage, identifyCourse } from '../../map/track-package';
import { encodeLobbyTrack, hashLobbyConfiguration } from '../configuration';
import { definitionFromAuthoredRace, deriveStartGridPoses, type RaceDefinition } from '../../race/tracker';
import type { VerifiedHeat } from '../../../verified-leaderboard';

let rules: LobbyRules;
let oneSlotRules: LobbyRules;
let oneLapRules: LobbyRules;
let oneSlotOneLapRules: LobbyRules;
let raceDefinition: RaceDefinition;
let hostGridNed: [number, number, number];
let guestGridNed: [number, number, number];

beforeAll(async () => {
  const course = identifyCourse([arch(0, 0, 0), gate(0, -10, 0)]);
  const terrain = { profile: 'flat', theme: 'grass', seed: 7331, amplitudeScale: 1 } as const;
  const track = createTrackPackage('Relay Test', course, undefined, {
    laps: 3, checkpointIds: [course[0].id!, course[1].id!],
    startGrid: { slots: 8, spacingM: 1.5, setbackM: 4 },
  }, terrain);
  raceDefinition = definitionFromAuthoredRace(track.course, track.race!, track.name)!;
  const gridPoses = deriveStartGridPoses(raceDefinition, track.race!.startGrid);
  const hostGrid = gridPoses[0].position;
  const guestGrid = gridPoses[1].position;
  hostGridNed = [-hostGrid[2], hostGrid[0], -hostGrid[1]];
  guestGridNed = [-guestGrid[2], guestGrid[0], -guestGrid[1]];
  const trackFields = await encodeLobbyTrack(track);
  const fields: Omit<LobbyRules, 'configurationHash'> = {
    ...trackFields, raceMode: 'race', laps: 3, gridSlots: 8, aircraft: 'justin-5',
    batteryMode: 'realistic', terrain,
    damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
    wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815 },
    videoLink: { enabled: false, powerMw: 25, rangeScale: 1, interference: 0 },
  };
  rules = { ...fields, configurationHash: await hashLobbyConfiguration(fields) };
  const oneSlotFields = { ...fields, gridSlots: 1 };
  oneSlotRules = { ...oneSlotFields, configurationHash: await hashLobbyConfiguration(oneSlotFields) };
  const oneLapFields = { ...fields, laps: 1 };
  oneLapRules = { ...oneLapFields, configurationHash: await hashLobbyConfiguration(oneLapFields) };
  const oneSlotOneLapFields = { ...fields, laps: 1, gridSlots: 1 };
  oneSlotOneLapRules = {
    ...oneSlotOneLapFields, configurationHash: await hashLobbyConfiguration(oneSlotOneLapFields),
  };
});

let server: Server | undefined;
let relay: MultiplayerRelay | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await relay?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
  relay = undefined;
  server = undefined;
});

async function openClient(origin?: string, options?: MultiplayerRelayOptions): Promise<WebSocket> {
  if (!server) {
    server = createServer();
    relay = attachMultiplayerRelay(server, '/__multiplayer', options);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No relay address');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__multiplayer`, origin ? { headers: { Origin: origin } } : undefined);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

function nextMessage(socket: WebSocket): Promise<ServerMessage> {
  return new Promise((resolve) => socket.once('message', (data) => resolve(JSON.parse(data.toString()) as ServerMessage)));
}

function nextMessages(socket: WebSocket, count: number): Promise<ServerMessage[]> {
  return new Promise((resolve) => {
    const messages: ServerMessage[] = [];
    const receive = (data: WebSocket.RawData): void => {
      messages.push(JSON.parse(data.toString()) as ServerMessage);
      if (messages.length === count) { socket.off('message', receive); resolve(messages); }
    };
    socket.on('message', receive);
  });
}

function waitForMessage(socket: WebSocket, accept: (message: ServerMessage) => boolean): Promise<ServerMessage> {
  return new Promise((resolve) => {
    const receive = (data: WebSocket.RawData): void => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      if (accept(message)) { socket.off('message', receive); resolve(message); }
    };
    socket.on('message', receive);
  });
}

function checkpointNed(index: number, distance: number): [number, number, number] {
  const checkpoint = raceDefinition.checkpoints[index];
  const world = checkpoint.position.map((value, axis) => value + checkpoint.forward![axis] * distance);
  return [-world[2], world[0], -world[1]];
}

describe('WebSocket multiplayer relay', () => {
  it('creates and joins a real room, then broadcasts readiness', async () => {
    const host = await openClient();
    const hostWelcome = nextMessage(host);
    host.send(JSON.stringify({ type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules }));
    const welcome = await hostWelcome;
    expect(welcome).toMatchObject({ type: 'welcome', host: true });
    if (welcome.type !== 'welcome') throw new Error('Expected welcome');

    const guest = await openClient();
    const guestWelcome = nextMessage(guest);
    const hostRoster = nextMessage(host);
    guest.send(JSON.stringify({ type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest', roomCode: welcome.roomCode, spectator: false }));
    expect(await guestWelcome).toMatchObject({ type: 'welcome', host: false });
    expect(await hostRoster).toMatchObject({ type: 'roster', pilots: [{ name: 'Host' }, { name: 'Guest' }] });

    const readyForHost = nextMessage(host);
    const readyForGuest = nextMessage(guest);
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: rules.configurationHash }));
    expect(await readyForHost).toMatchObject({ type: 'roster', pilots: [{ ready: true }, { ready: true }] });
    expect(await readyForGuest).toMatchObject({ type: 'roster' });
  });

  it('broadcasts sanitized room chat over real WebSockets', async () => {
    const host = await openClient();
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({ type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const viewer = await openClient();
    const viewerWelcome = nextMessage(viewer);
    const hostRoster = nextMessage(host);
    viewer.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Viewer',
      roomCode: hostWelcome.roomCode, spectator: true,
    }));
    await viewerWelcome;
    await hostRoster;

    const hostChat = waitForMessage(host, (message) => message.type === 'chat');
    const viewerChat = waitForMessage(viewer, (message) => message.type === 'chat');
    viewer.send(JSON.stringify({ type: 'chat', text: '  send it\n clean  ' }));
    expect(await hostChat).toMatchObject({
      type: 'chat', message: { pilotId: expect.any(String), pilotName: 'Viewer', text: 'send it clean' },
    });
    expect(await viewerChat).toMatchObject({ type: 'chat', message: { text: 'send it clean' } });
  });

  it('returns structured errors for malformed traffic', async () => {
    const client = await openClient();
    const response = nextMessage(client);
    client.send('{bad');
    expect(await response).toEqual({ type: 'error', code: 'BAD_MESSAGE', message: 'Invalid multiplayer message.' });
  });

  it('rejects a room whose portable track integrity does not match its rules', async () => {
    const client = await openClient();
    const response = nextMessage(client);
    client.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host',
      rules: { ...rules, trackHash: 'f'.repeat(64) },
    }));
    expect(await response).toMatchObject({ type: 'error', code: 'INVALID_CONFIGURATION' });
  });

  it('derives standings from accepted poses and rejects forged host results', async () => {
    let now = 10_000;
    const host = await openClient(undefined, { now: () => now });
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({ type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules: oneLapRules }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const guest = await openClient();
    const guestWelcomeMessage = nextMessage(guest);
    const joinedRoster = nextMessage(host);
    guest.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest',
      roomCode: hostWelcome.roomCode, spectator: false,
    }));
    const guestWelcome = await guestWelcomeMessage;
    await joinedRoster;
    if (guestWelcome.type !== 'welcome') throw new Error('Expected guest welcome');
    const hostReady = waitForMessage(host, (message) => message.type === 'roster');
    const guestReady = waitForMessage(guest, (message) => message.type === 'roster');
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: oneLapRules.configurationHash }));
    await hostReady; await guestReady;

    const hostStart = waitForMessage(host, (message) => message.type === 'start');
    const guestStart = waitForMessage(guest, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: 11_500 }));
    expect(await hostStart).toEqual({ type: 'start', serverTimeMs: 11_500 });
    expect(await guestStart).toEqual({ type: 'start', serverTimeMs: 11_500 });

    const forged = nextMessage(host);
    host.send(JSON.stringify({ type: 'standings', standings: [{
      pilotId: guestWelcome.pilotId, lap: 3, nextCheckpoint: 0, finished: true, dnf: false,
      raceTimeMs: 1, bestLapMs: 1, bestThreeMs: 3,
    }] }));
    expect(await forged).toMatchObject({ type: 'error', code: 'SERVER_AUTHORITY' });

    let sequence = 0;
    const sendPose = async (clientTimeMs: number, position: readonly [number, number, number]): Promise<void> => {
      now = clientTimeMs;
      guest.send(JSON.stringify({ type: 'snapshot', snapshot: {
        sequence: ++sequence, clientTimeMs, position, rotation: [1, 0, 0, 0],
        velocity: [40, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
      } }));
      await new Promise((resolve) => setTimeout(resolve, 2));
    };
    const observed: ServerMessage[] = [];
    const observe = (data: WebSocket.RawData): void => { observed.push(JSON.parse(data.toString()) as ServerMessage); };
    guest.on('message', observe);
    await sendPose(11_000, guestGridNed);
    await sendPose(11_510, checkpointNed(0, -1));
    await sendPose(11_540, checkpointNed(0, 1));
    await sendPose(11_640, checkpointNed(1, -1));
    await sendPose(11_670, checkpointNed(1, 1));
    await sendPose(11_830, checkpointNed(0, -1));
    await sendPose(11_860, checkpointNed(0, 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    guest.off('message', observe);
    expect(observed.find((message) => message.type === 'standings'
      && message.standings.some((standing) => standing.pilotId === guestWelcome.pilotId && standing.finished))).toMatchObject({
      type: 'standings', standings: expect.arrayContaining([
        expect.objectContaining({ pilotId: guestWelcome.pilotId, finished: true, dnf: false }),
      ]),
    });
  });

  it('emits one terminal heat sourced from relay-derived standings', async () => {
    let now = 10_000;
    const verified: VerifiedHeat[] = [];
    const host = await openClient(undefined, { now: () => now, onVerifiedHeat: (heat) => verified.push(heat) });
    const welcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Record Pilot', rules: oneSlotOneLapRules,
    }));
    const welcome = await welcomeMessage;
    if (welcome.type !== 'welcome') throw new Error('Expected host welcome');
    const started = waitForMessage(host, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: 11_500 }));
    await started;

    let sequence = 0;
    const pose = async (clientTimeMs: number, position: readonly [number, number, number]): Promise<void> => {
      now = clientTimeMs;
      host.send(JSON.stringify({ type: 'snapshot', snapshot: {
        sequence: ++sequence, clientTimeMs, position, rotation: [1, 0, 0, 0],
        velocity: [40, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
      } }));
      await new Promise((resolve) => setTimeout(resolve, 2));
    };
    await pose(11_000, hostGridNed);
    await pose(11_510, checkpointNed(0, -1));
    await pose(11_540, checkpointNed(0, 1));
    await pose(11_640, checkpointNed(1, -1));
    await pose(11_670, checkpointNed(1, 1));
    await pose(11_830, checkpointNed(0, -1));
    await pose(11_860, checkpointNed(0, 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({
      trackName: 'Relay Test', rules: { configurationHash: oneSlotOneLapRules.configurationHash },
      pilots: [{ name: 'Record Pilot' }],
      standings: [{ finished: true, dnf: false, raceTimeMs: expect.any(Number) }],
    });
  });

  it('rejects a physically plausible snapshot pair whose swept start crossing occurred before GO', async () => {
    let now = 10_000;
    const host = await openClient(undefined, { now: () => now });
    const welcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules: oneSlotRules,
    }));
    const welcome = await welcomeMessage;
    if (welcome.type !== 'welcome') throw new Error('Expected host welcome');
    const started = waitForMessage(host, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: 11_500 }));
    expect(await started).toEqual({ type: 'start', serverTimeMs: 11_500 });

    const before = hostGridNed;
    const after = checkpointNed(0, 1);
    const dnf = waitForMessage(host, (message) => message.type === 'standings'
      && message.standings.some((standing) => standing.pilotId === welcome.pilotId && standing.dnf));
    now = 11_400;
    host.send(JSON.stringify({ type: 'snapshot', snapshot: {
      sequence: 1, clientTimeMs: now, position: before, rotation: [1, 0, 0, 0],
      velocity: [40, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
    } }));
    await new Promise((resolve) => setTimeout(resolve, 2));
    now = 11_510;
    host.send(JSON.stringify({ type: 'snapshot', snapshot: {
      sequence: 2, clientTimeMs: now, position: after, rotation: [1, 0, 0, 0],
      velocity: [40, 0, 0], angularVelocity: [0, 0, 0], armed: true, crashed: false,
    } }));
    expect(await dnf).toMatchObject({
      type: 'standings', standings: [expect.objectContaining({ pilotId: welcome.pilotId, dnf: true })],
    });
  });

  it('publishes a relay-owned DNF while retaining a guest who explicitly leaves mid-heat', async () => {
    let now = 10_000;
    const host = await openClient(undefined, { now: () => now });
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules: oneLapRules,
    }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const guest = await openClient();
    const guestWelcomeMessage = nextMessage(guest);
    const joinedRoster = nextMessage(host);
    guest.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest',
      roomCode: hostWelcome.roomCode, spectator: false,
    }));
    const guestWelcome = await guestWelcomeMessage;
    await joinedRoster;
    if (guestWelcome.type !== 'welcome') throw new Error('Expected guest welcome');

    const hostReady = nextMessage(host), guestReady = nextMessage(guest);
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: oneLapRules.configurationHash }));
    await hostReady; await guestReady;
    const hostStart = nextMessage(host), guestStart = nextMessage(guest);
    host.send(JSON.stringify({ type: 'start', serverTimeMs: 11_500 }));
    await hostStart; await guestStart;

    const retiredRoster = waitForMessage(host, (message) => message.type === 'roster'
      && message.pilots.some((pilot) => pilot.id === guestWelcome.pilotId && pilot.retired));
    const retiredStanding = waitForMessage(host, (message) => message.type === 'standings'
      && message.standings.some((standing) => standing.pilotId === guestWelcome.pilotId && standing.dnf));
    guest.send(JSON.stringify({ type: 'leave' }));
    expect(await retiredRoster).toMatchObject({
      type: 'roster', pilots: expect.arrayContaining([
        expect.objectContaining({ id: guestWelcome.pilotId, name: 'Guest', connected: false, retired: true }),
      ]),
    });
    expect(await retiredStanding).toMatchObject({
      type: 'standings', standings: expect.arrayContaining([
        expect.objectContaining({ pilotId: guestWelcome.pilotId, finished: false, dnf: true }),
      ]),
    });
    now += 100;
  });

  it('lets the host abort a live relay heat and restart only after fresh readiness', async () => {
    const host = await openClient();
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules,
    }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const guest = await openClient();
    const guestWelcome = nextMessage(guest), joinedRoster = nextMessage(host);
    guest.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest',
      roomCode: hostWelcome.roomCode, spectator: false,
    }));
    await guestWelcome; await joinedRoster;
    const hostReady = waitForMessage(host, (message) => message.type === 'roster');
    const guestReady = waitForMessage(guest, (message) => message.type === 'roster');
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: rules.configurationHash }));
    await hostReady; await guestReady;
    const hostStart = waitForMessage(host, (message) => message.type === 'start');
    const guestStart = waitForMessage(guest, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: Date.now() + 5_000 }));
    await hostStart; await guestStart;

    const hostAbort = nextMessages(host, 2);
    const guestAbort = waitForMessage(guest, (message) => message.type === 'race-aborted');
    host.send(JSON.stringify({ type: 'abort' }));
    expect(await hostAbort).toEqual([
      { type: 'race-aborted', reason: 'The host stopped the heat. Return to the grid for a restart.' },
      expect.objectContaining({
        type: 'roster', pilots: expect.arrayContaining([expect.objectContaining({ name: 'Guest', ready: false })]),
      }),
    ]);
    expect(await guestAbort).toMatchObject({ type: 'race-aborted' });

    const refusedRestart = nextMessage(host);
    host.send(JSON.stringify({ type: 'start', serverTimeMs: Date.now() + 5_000 }));
    expect(await refusedRestart).toMatchObject({ type: 'error', code: 'NOT_READY' });
    const hostReReady = waitForMessage(host, (message) => message.type === 'roster');
    const guestReReady = waitForMessage(guest, (message) => message.type === 'roster');
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: rules.configurationHash }));
    await hostReReady; await guestReReady;
    const restartedHost = waitForMessage(host, (message) => message.type === 'start');
    const restartedGuest = waitForMessage(guest, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: Date.now() + 5_000 }));
    expect(await restartedHost).toMatchObject({ type: 'start' });
    expect(await restartedGuest).toMatchObject({ type: 'start' });
  });

  it('lets the host assign one active racer a relay-owned DNF without aborting the heat', async () => {
    const host = await openClient();
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules,
    }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const guest = await openClient();
    const guestWelcomeMessage = nextMessage(guest), joinedRoster = nextMessage(host);
    guest.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest',
      roomCode: hostWelcome.roomCode, spectator: false,
    }));
    const guestWelcome = await guestWelcomeMessage;
    await joinedRoster;
    if (guestWelcome.type !== 'welcome') throw new Error('Expected guest welcome');
    const hostReady = waitForMessage(host, (message) => message.type === 'roster');
    const guestReady = waitForMessage(guest, (message) => message.type === 'roster');
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: rules.configurationHash }));
    await hostReady; await guestReady;
    const hostStart = waitForMessage(host, (message) => message.type === 'start');
    const guestStart = waitForMessage(guest, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: Date.now() + 5_000 }));
    await hostStart; await guestStart;

    const guestRemoved = waitForMessage(guest, (message) => message.type === 'removed');
    const retiredRoster = waitForMessage(host, (message) => message.type === 'roster'
      && message.pilots.some((pilot) => pilot.id === guestWelcome.pilotId && pilot.retired));
    const dnfStanding = waitForMessage(host, (message) => message.type === 'standings'
      && message.standings.some((standing) => standing.pilotId === guestWelcome.pilotId && standing.dnf));
    host.send(JSON.stringify({ type: 'remove', targetPilotId: guestWelcome.pilotId }));
    expect(await guestRemoved).toEqual({ type: 'removed', reason: 'The host assigned you a DNF.' });
    expect(await retiredRoster).toMatchObject({
      type: 'roster', pilots: expect.arrayContaining([
        expect.objectContaining({ id: guestWelcome.pilotId, connected: false, retired: true }),
      ]),
    });
    expect(await dnfStanding).toMatchObject({
      type: 'standings', standings: expect.arrayContaining([
        expect.objectContaining({ pilotId: guestWelcome.pilotId, finished: false, dnf: true }),
      ]),
    });

    const rejected = nextMessage(guest);
    guest.send(JSON.stringify({ type: 'chat', text: 'rejoin bypass' }));
    expect(await rejected).toMatchObject({ type: 'error', code: 'NOT_IN_ROOM' });
  });

  it('reclaims a dropped pilot identity and roster slot with the welcome secret', async () => {
    const host = await openClient();
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({ type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const guest = await openClient();
    const guestWelcomeMessage = nextMessage(guest);
    const joinedRoster = nextMessage(host);
    guest.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest', roomCode: hostWelcome.roomCode, spectator: false,
    }));
    const guestWelcome = await guestWelcomeMessage;
    await joinedRoster;
    if (guestWelcome.type !== 'welcome') throw new Error('Expected guest welcome');

    const departure = nextMessages(host, 2);
    guest.close();
    const [left, disconnectedRoster] = await departure;
    expect(left).toEqual({ type: 'pilot-left', pilotId: guestWelcome.pilotId });
    expect(disconnectedRoster).toMatchObject({
      type: 'roster', pilots: [{ name: 'Host', connected: true }, { name: 'Guest', connected: false }],
    });

    const resumed = await openClient();
    const resumeWelcome = nextMessage(resumed);
    const restoredRoster = nextMessage(host);
    resumed.send(JSON.stringify({
      type: 'resume', version: MULTIPLAYER_PROTOCOL_VERSION, roomCode: hostWelcome.roomCode,
      pilotId: guestWelcome.pilotId, reconnectToken: guestWelcome.reconnectToken,
    }));
    expect(await resumeWelcome).toMatchObject({
      type: 'welcome', pilotId: guestWelcome.pilotId, reconnectToken: guestWelcome.reconnectToken,
    });
    expect(await restoredRoster).toMatchObject({
      type: 'roster', pilots: [{ name: 'Host' }, { name: 'Guest', connected: true }],
    });
  });

  it('lets a viewer watch a full grid without blocking the synchronized start', async () => {
    const host = await openClient();
    const hostWelcomeMessage = nextMessage(host);
    host.send(JSON.stringify({
      type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Host', rules: oneSlotRules,
    }));
    const hostWelcome = await hostWelcomeMessage;
    if (hostWelcome.type !== 'welcome') throw new Error('Expected host welcome');

    const viewer = await openClient();
    const viewerWelcome = nextMessage(viewer);
    const hostRoster = nextMessage(host);
    viewer.send(JSON.stringify({
      type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Viewer',
      roomCode: hostWelcome.roomCode, spectator: true,
    }));
    expect(await viewerWelcome).toMatchObject({ type: 'welcome', spectator: true });
    expect(await hostRoster).toMatchObject({
      type: 'roster', pilots: [{ name: 'Host', spectator: false }, { name: 'Viewer', spectator: true }],
    });

    const hostStart = waitForMessage(host, (message) => message.type === 'start');
    const viewerStart = waitForMessage(viewer, (message) => message.type === 'start');
    host.send(JSON.stringify({ type: 'start', serverTimeMs: Date.now() + 5_000 }));
    expect(await hostStart).toMatchObject({ type: 'start' });
    expect(await viewerStart).toMatchObject({ type: 'start' });
  });

  it('rejects unapproved browser origins', async () => {
    await expect(openClient('https://evil.example', { allowedOrigins: ['https://fpvsim.example'] })).rejects.toThrow();
  });

  it('caps concurrent clients from one network address', async () => {
    await openClient(undefined, { maxClientsPerAddress: 1 });
    await expect(openClient()).rejects.toThrow();
  });
});
