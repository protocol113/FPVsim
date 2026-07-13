import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { encodeMessage, MAX_MULTIPLAYER_MESSAGE_BYTES, parseClientMessage, type ServerMessage } from './src/multiplayer/protocol';
import { MultiplayerRooms, type RoomDelivery } from './src/multiplayer/room';

interface ClientRecord {
  socket: WebSocket;
  roomCode?: string;
  messages: number[];
  address: string;
  alive: boolean;
  pilotId?: string;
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
}

export function attachMultiplayerRelay(
  server: HttpServer, path = '/__multiplayer', options: MultiplayerRelayOptions = {},
): MultiplayerRelay {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MULTIPLAYER_MESSAGE_BYTES });
  const rooms = new MultiplayerRooms();
  const clients = new Map<string, ClientRecord>();
  const reconnectExpiry = new Map<string, ReturnType<typeof setTimeout>>();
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
      socket, messages: [], address: request.socket.remoteAddress ?? 'unknown', alive: true,
    });
    socket.on('pong', () => { const record = clients.get(id); if (record) record.alive = true; });

    socket.on('message', (data, binary) => {
      const record = clients.get(id);
      if (!record || binary) return socket.close(1003, 'Text messages only');
      const now = Date.now();
      record.messages = record.messages.filter((time) => now - time < 1_000);
      if (record.messages.length >= 90) return socket.close(1008, 'Rate limit exceeded');
      record.messages.push(now);
      const message = parseClientMessage(data.toString());
      if (!message) return send(record, { type: 'error', code: 'BAD_MESSAGE', message: 'Invalid multiplayer message.' });
      const priorRoom = record.roomCode;
      const deliveries = rooms.handle(id, message);
      deliver(id, priorRoom ?? record.roomCode, deliveries);
      if (message.type === 'leave') record.roomCode = undefined;
    });

    socket.on('close', () => {
      const record = clients.get(id);
      const roomCode = record?.roomCode;
      const disconnected = rooms.disconnect(id);
      clients.delete(id);
      if (!disconnected) return;
      deliver(id, roomCode, disconnected.deliveries);
      const expiry = setTimeout(() => {
        reconnectExpiry.delete(disconnected.pilotId);
        const expired = rooms.expireDisconnected(disconnected.pilotId, disconnected.reconnectToken);
        if (expired) deliver('', expired.roomCode, expired.deliveries);
      }, 30_000);
      expiry.unref();
      reconnectExpiry.set(disconnected.pilotId, expiry);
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
