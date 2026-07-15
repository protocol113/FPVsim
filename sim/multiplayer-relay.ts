import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  encodeMessage, MAX_MULTIPLAYER_MESSAGE_BYTES, parseClientMessage,
  type ClientMessage, type LobbyRules, type ServerMessage,
} from './src/multiplayer/protocol';
import { MultiplayerRooms, type RoomDelivery } from './src/multiplayer/room';
import { decodeLobbyTrack, verifyLobbyConfiguration } from './src/multiplayer/configuration';
import { conformCourseToTerrain, TerrainField } from './src/map/terrain';
import { compileStructures } from './src/map/snap/compile';
import { definitionFromAuthoredRace, deriveRaceDefinition, deriveStartGridPoses, type RaceDefinition } from './src/race/tracker';
import { HostRaceAuthority } from './src/multiplayer/authority';
import type { AuthoredRace } from './src/map/track-package';
import type { RaceMode } from './src/race/results';
import type { VerifiedHeat } from './verified-leaderboard';

interface ClientRecord {
  socket: WebSocket;
  roomCode?: string;
  messages: number[];
  address: string;
  alive: boolean;
  pilotId?: string;
  queue: Promise<void>;
}

interface RelayRaceConfig {
  definition: RaceDefinition;
  grid: AuthoredRace['startGrid'];
  trackName: string;
}

export interface MultiplayerRelay {
  close(): Promise<void>;
  clientCount(): number;
}

export interface MultiplayerRelayOptions {
  allowedOrigins?: readonly string[];
  maxClients?: number;
  maxClientsPerAddress?: number;
  heartbeatMs?: number;
  /** Deterministic server clock injection for authority tests. */
  now?: () => number;
  /** Receives terminal results produced by relay authority, never client claims. */
  onVerifiedHeat?: (heat: VerifiedHeat) => void;
}

export function attachMultiplayerRelay(
  server: HttpServer, path = '/__multiplayer', options: MultiplayerRelayOptions = {},
): MultiplayerRelay {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MULTIPLAYER_MESSAGE_BYTES });
  const nowMs = options.now ?? (() => Date.now());
  const rooms = new MultiplayerRooms(nowMs);
  const clients = new Map<string, ClientRecord>();
  const reconnectExpiry = new Map<string, ReturnType<typeof setTimeout>>();
  const raceConfigs = new Map<string, RelayRaceConfig>();
  const raceAuthorities = new Map<string, HostRaceAuthority>();
  const lastStandingsAtMs = new Map<string, number>();
  const terminalStandingCounts = new Map<string, number>();
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const maxClients = Math.max(1, options.maxClients ?? 512);
  const maxClientsPerAddress = Math.max(1, options.maxClientsPerAddress ?? 8);

  const send = (record: ClientRecord | undefined, message: ServerMessage): void => {
    if (record?.socket.readyState === WebSocket.OPEN) record.socket.send(encodeMessage(message));
  };

  const deliver = (senderId: string, roomCode: string | undefined, deliveries: RoomDelivery[]): void => {
    let effectiveRoom = roomCode;
    for (const delivery of deliveries) {
      if (delivery.message.type === 'welcome') {
        const recipient = clients.get(senderId);
        if (recipient) {
          recipient.roomCode = delivery.message.roomCode;
          recipient.pilotId = delivery.message.pilotId;
        }
        const expiry = reconnectExpiry.get(delivery.message.pilotId);
        if (expiry) clearTimeout(expiry);
        reconnectExpiry.delete(delivery.message.pilotId);
        effectiveRoom = delivery.message.roomCode;
      }
      if (delivery.recipients === 'room') {
        if (!effectiveRoom) continue;
        for (const [id, record] of clients) {
          if (record.roomCode === effectiveRoom && id !== delivery.except) send(record, delivery.message);
        }
      } else {
        for (const id of delivery.recipients) send(clients.get(id), delivery.message);
      }
    }
    const sender = clients.get(senderId);
    if (sender && deliveries.some((d) => d.message.type === 'welcome')) {
      const welcome = deliveries.find((d) => d.message.type === 'welcome')!.message;
      if (welcome.type === 'welcome') sender.roomCode = welcome.roomCode;
    }
  };

  const validateRaceConfig = async (rules: LobbyRules): Promise<RelayRaceConfig> => {
    await verifyLobbyConfiguration(rules);
    const track = await decodeLobbyTrack(rules);
    const field = new TerrainField(track.terrain);
    // Snap fabric gates are raceable: the relay times against the same
    // combined authored+derived course every client flies.
    const course = conformCourseToTerrain(
      [...track.course, ...compileStructures(track.structures, (x, z) => field.heightAtWorld(x, z))],
      field,
    );
    const definition = track.race
      ? definitionFromAuthoredRace(course, track.race, track.name)
      : deriveRaceDefinition(course, track.name);
    if (!definition) throw new Error('The shared track has no valid race route.');
    return {
      definition: { ...definition, laps: rules.laps, checkpoints: definition.checkpoints },
      grid: track.race?.startGrid ?? { slots: rules.gridSlots, spacingM: 1.5, setbackM: 4 },
      trackName: track.name,
    };
  };

  const publishAuthority = (roomCode: string, force = false): void => {
    const authority = raceAuthorities.get(roomCode);
    const state = rooms.roomState(roomCode);
    if (!authority || !state) return;
    authority.retainPilots(state.pilots
      .filter((pilot) => pilot.connected && !pilot.spectator && !pilot.retired)
      .map((pilot) => pilot.id));
    const standings = authority.standings();
    const terminalCount = standings.filter((standing) => standing.finished || standing.dnf).length;
    const terminalChanged = terminalCount > (terminalStandingCounts.get(roomCode) ?? 0);
    const now = nowMs();
    if (!force && !terminalChanged && now - (lastStandingsAtMs.get(roomCode) ?? -Infinity) < 100) return;
    lastStandingsAtMs.set(roomCode, now);
    terminalStandingCounts.set(roomCode, terminalCount);
    const completed = standings.length > 0 && standings.every((standing) => standing.finished || standing.dnf);
    deliver('', roomCode, rooms.publishStandings(roomCode, standings));
    if (completed) {
      const config = raceConfigs.get(roomCode);
      if (config) {
        try {
          options.onVerifiedHeat?.({
            rules: state.rules, trackName: config.trackName,
            pilots: state.pilots, standings, finishedAtMs: now,
          });
        } catch { /* persistence failure must not corrupt room lifecycle */ }
      }
    }
    if (!rooms.roomState(roomCode)?.started) raceAuthorities.delete(roomCode);
  };

  const cleanupClosedRoom = (roomCode: string): void => {
    if (rooms.roomState(roomCode)) return;
    raceConfigs.delete(roomCode);
    raceAuthorities.delete(roomCode);
    lastStandingsAtMs.delete(roomCode);
    terminalStandingCounts.delete(roomCode);
  };

  const processMessage = async (id: string, record: ClientRecord, message: ClientMessage): Promise<void> => {
    let validatedConfig: RelayRaceConfig | null = null;
    const currentState = record.roomCode ? rooms.roomState(record.roomCode) : null;
    const mayChangeRules = message.type === 'rules'
      && currentState?.pilots.some((pilot) => pilot.id === record.pilotId && pilot.host && !pilot.spectator)
      && !currentState.started;
    if ((message.type === 'create' && !record.roomCode) || mayChangeRules) {
      try { validatedConfig = await validateRaceConfig(message.rules); }
      catch (error) {
        send(record, {
          type: 'error', code: 'INVALID_CONFIGURATION',
          message: error instanceof Error ? error.message : 'Room configuration is invalid.',
        });
        return;
      }
    }
    const priorRoom = record.roomCode;
    const deliveries = rooms.handle(id, message);
    // A removed socket must not receive subsequent room-wide roster traffic or
    // retain a relay identity after its room membership has been invalidated.
    for (const delivery of deliveries) {
      if (delivery.message.type !== 'removed' || delivery.recipients === 'room') continue;
      for (const connectionId of delivery.recipients) {
        const removed = clients.get(connectionId);
        if (removed) { removed.roomCode = undefined; removed.pilotId = undefined; }
      }
    }
    if (message.type === 'remove') {
      const expiry = reconnectExpiry.get(message.targetPilotId);
      if (expiry) clearTimeout(expiry);
      reconnectExpiry.delete(message.targetPilotId);
    }
    deliver(id, priorRoom ?? record.roomCode, deliveries);
    const welcome = deliveries.find((delivery) => delivery.message.type === 'welcome')?.message;
    const acceptedRules = deliveries.some((delivery) => delivery.message.type === 'rules');
    const roomCode = welcome?.type === 'welcome' ? welcome.roomCode : priorRoom ?? record.roomCode;
    if (validatedConfig && roomCode && (message.type === 'create' || acceptedRules)) {
      raceConfigs.set(roomCode, validatedConfig);
      raceAuthorities.delete(roomCode);
    }
    const start = deliveries.find((delivery) => delivery.message.type === 'start')?.message;
    if (roomCode && start?.type === 'start') {
      const state = rooms.roomState(roomCode);
      const config = raceConfigs.get(roomCode);
      if (state && config) {
        const mode: RaceMode = state.rules.raceMode === 'qualify' ? 'qualifying' : state.rules.raceMode;
        const authority = new HostRaceAuthority(config.definition, mode);
        const pilotIds = state.pilots.filter((pilot) => !pilot.spectator && !pilot.retired).map((pilot) => pilot.id);
        const poses = deriveStartGridPoses(config.definition, config.grid).slice(0, pilotIds.length);
        authority.begin(pilotIds, start.serverTimeMs, poses.map((pose) => [
          -pose.position[2], pose.position[0], -pose.position[1],
        ]));
        raceAuthorities.set(roomCode, authority);
        lastStandingsAtMs.set(roomCode, -Infinity);
        terminalStandingCounts.set(roomCode, 0);
      }
    }
    if (roomCode && message.type === 'snapshot'
      && deliveries.some((delivery) => delivery.message.type === 'snapshot') && record.pilotId) {
      raceAuthorities.get(roomCode)?.update(record.pilotId, message.snapshot, nowMs());
      publishAuthority(roomCode);
    }
    if (roomCode && message.type === 'leave') {
      publishAuthority(roomCode, true);
      record.roomCode = undefined;
      cleanupClosedRoom(roomCode);
    }
    if (roomCode && message.type === 'remove') publishAuthority(roomCode, true);
    if (roomCode && deliveries.some((delivery) => delivery.message.type === 'race-aborted')) {
      raceAuthorities.delete(roomCode);
      lastStandingsAtMs.delete(roomCode);
      terminalStandingCounts.delete(roomCode);
    }
  };

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== path) return;
    const origin = request.headers.origin;
    if (allowedOrigins.size > 0 && (!origin || !allowedOrigins.has(origin))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const address = request.socket.remoteAddress ?? 'unknown';
    const fromAddress = [...clients.values()].filter((client) => client.address === address).length;
    if (clients.size >= maxClients || fromAddress >= maxClientsPerAddress) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });

  wss.on('connection', (socket, request) => {
    const id = randomUUID().replaceAll('-', '');
    clients.set(id, {
      socket, messages: [], address: request.socket.remoteAddress ?? 'unknown', alive: true, queue: Promise.resolve(),
    });
    socket.on('pong', () => { const record = clients.get(id); if (record) record.alive = true; });

    socket.on('message', (data, binary) => {
      const record = clients.get(id);
      if (!record || binary) return socket.close(1003, 'Text messages only');
      const now = nowMs();
      record.messages = record.messages.filter((time) => now - time < 1_000);
      if (record.messages.length >= 90) return socket.close(1008, 'Rate limit exceeded');
      record.messages.push(now);
      const message = parseClientMessage(data.toString());
      if (!message) return send(record, { type: 'error', code: 'BAD_MESSAGE', message: 'Invalid multiplayer message.' });
      record.queue = record.queue.then(() => processMessage(id, record, message)).catch(() => {
        send(record, { type: 'error', code: 'SERVER_ERROR', message: 'The multiplayer relay could not process that message.' });
      });
    });

    socket.on('close', () => {
      const record = clients.get(id);
      if (!record) return;
      void record.queue.finally(() => {
        const roomCode = record.roomCode;
        const disconnected = rooms.disconnect(id);
        clients.delete(id);
        if (!disconnected) return;
        deliver(id, roomCode, disconnected.deliveries);
        if (roomCode) publishAuthority(roomCode, true);
        if (disconnected.deliveries.some((delivery) => delivery.message.type === 'race-aborted')) {
          raceAuthorities.delete(disconnected.roomCode);
        }
        const expiry = setTimeout(() => {
          reconnectExpiry.delete(disconnected.pilotId);
          const expired = rooms.expireDisconnected(disconnected.pilotId, disconnected.reconnectToken);
          if (expired) {
            deliver('', expired.roomCode, expired.deliveries);
            cleanupClosedRoom(expired.roomCode);
          }
        }, 30_000);
        expiry.unref();
        reconnectExpiry.set(disconnected.pilotId, expiry);
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const record of clients.values()) {
      if (!record.alive) { record.socket.terminate(); continue; }
      record.alive = false;
      record.socket.ping();
    }
  }, Math.max(5_000, options.heartbeatMs ?? 30_000));
  heartbeat.unref();

  return {
    close: () => new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const expiry of reconnectExpiry.values()) clearTimeout(expiry);
      for (const { socket } of clients.values()) socket.close(1001, 'Server shutting down');
      wss.close(() => resolve());
    }),
    clientCount: () => clients.size,
  };
}
