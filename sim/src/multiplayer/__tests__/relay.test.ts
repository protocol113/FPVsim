import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  attachMultiplayerRelay, type MultiplayerRelay, type MultiplayerRelayOptions,
} from '../../../multiplayer-relay';
import { MULTIPLAYER_PROTOCOL_VERSION, type LobbyRules, type ServerMessage } from '../protocol';

const rules: LobbyRules = {
  trackId: 'field-track', trackHash: 'a'.repeat(64), configurationHash: 'b'.repeat(64), trackShare: 'abcdefghijklmnop', raceMode: 'race', laps: 3, gridSlots: 8,
  aircraft: 'justin-5',
  terrain: { profile: 'flat', theme: 'grass', seed: 7331, amplitudeScale: 1 },
  damage: { enabled: true, thresholdScale: 1, severityScale: 1, opticalScale: 1 },
  wind: { enabled: false, directionDeg: 0, speedMs: 0, gustStrength: 0.25, seed: 4815 },
  videoLink: { enabled: false, powerMw: 25, rangeScale: 1, interference: 0 },
};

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
    guest.send(JSON.stringify({ type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName: 'Guest', roomCode: welcome.roomCode }));
    expect(await guestWelcome).toMatchObject({ type: 'welcome', host: false });
    expect(await hostRoster).toMatchObject({ type: 'roster', pilots: [{ name: 'Host' }, { name: 'Guest' }] });

    const readyForHost = nextMessage(host);
    const readyForGuest = nextMessage(guest);
    guest.send(JSON.stringify({ type: 'ready', ready: true, configurationHash: rules.configurationHash }));
    expect(await readyForHost).toMatchObject({ type: 'roster', pilots: [{ ready: true }, { ready: true }] });
    expect(await readyForGuest).toMatchObject({ type: 'roster' });
  });

  it('returns structured errors for malformed traffic', async () => {
    const client = await openClient();
    const response = nextMessage(client);
    client.send('{bad');
    expect(await response).toEqual({ type: 'error', code: 'BAD_MESSAGE', message: 'Invalid multiplayer message.' });
  });

  it('rejects unapproved browser origins', async () => {
    await expect(openClient('https://evil.example', { allowedOrigins: ['https://fpvsim.example'] })).rejects.toThrow();
  });

  it('caps concurrent clients from one network address', async () => {
    await openClient(undefined, { maxClientsPerAddress: 1 });
    await expect(openClient()).rejects.toThrow();
  });
});
