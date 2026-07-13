import {
  encodeMessage, MAX_CHAT_HISTORY, MULTIPLAYER_PROTOCOL_VERSION, type ClientMessage, type LobbyRules,
  type PilotSnapshot, type PilotStanding, type RoomChatMessage, type RoomPilot, type ServerMessage,
} from './protocol';

export interface MultiplayerState {
  status: 'offline' | 'connecting' | 'lobby' | 'error';
  pilotId: string;
  roomCode: string;
  host: boolean;
  spectator: boolean;
  raceActive: boolean;
  pilots: RoomPilot[];
  rules: LobbyRules | null;
  error: string;
  clockOffsetMs: number;
  roundTripMs: number;
  standings: PilotStanding[];
  chat: RoomChatMessage[];
}

type StateListener = (state: Readonly<MultiplayerState>) => void;
type SnapshotListener = (pilotId: string, snapshot: PilotSnapshot) => void;

export class MultiplayerClient {
  private socket: WebSocket | null = null;
  private stateListeners = new Set<StateListener>();
  private snapshotListeners = new Set<SnapshotListener>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private nonce = 0;
  private pings = new Map<number, number>();
  private offsetSamples: Array<{ offset: number; rtt: number }> = [];
  private reconnectToken = '';
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly intentionalSockets = new WeakSet<WebSocket>();
  readonly state: MultiplayerState = {
    status: 'offline', pilotId: '', roomCode: '', host: false, spectator: false, raceActive: false, pilots: [], rules: null,
    error: '', clockOffsetMs: 0, roundTripMs: 0, standings: [], chat: [],
  };

  constructor(private readonly url: string) {}

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  async create(pilotName: string, rules: LobbyRules): Promise<void> {
    await this.connect();
    this.send({ type: 'create', version: MULTIPLAYER_PROTOCOL_VERSION, pilotName, rules });
  }

  async join(roomCode: string, pilotName: string, spectator = false): Promise<void> {
    await this.connect();
    this.send({ type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, roomCode, pilotName, spectator });
  }

  setReady(ready: boolean): void {
    const configurationHash = this.state.rules?.configurationHash;
    if (configurationHash) this.send({ type: 'ready', ready, configurationHash });
  }
  setRules(rules: LobbyRules): void { this.send({ type: 'rules', rules }); }
  start(serverTimeMs = this.serverTimeMs() + 5_000): void { this.send({ type: 'start', serverTimeMs }); }
  abort(): void { this.send({ type: 'abort' }); }
  remove(targetPilotId: string): void { this.send({ type: 'remove', targetPilotId }); }
  sendSnapshot(snapshot: PilotSnapshot): void { this.send({ type: 'snapshot', snapshot }); }
  sendChat(text: string): void { this.send({ type: 'chat', text }); }
  serverTimeMs(): number { return performance.now() + this.state.clockOffsetMs; }

  leave(): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.send({ type: 'leave' });
    this.closeSocket();
    Object.assign(this.state, {
      status: 'offline', pilotId: '', roomCode: '', host: false, spectator: false, raceActive: false, pilots: [], rules: null, error: '', standings: [], chat: [],
    });
    this.reconnectToken = '';
    this.reconnectAttempts = 0;
    this.emit();
  }

  private connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    this.closeSocket();
    this.state.status = 'connecting';
    this.state.error = '';
    this.emit();
    return this.openSocket().catch((error) => {
      this.fail('Could not reach the multiplayer relay.');
      throw error;
    });
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      let opened = false;
      socket.addEventListener('open', () => {
        opened = true;
        this.ping();
        this.pingTimer = setInterval(() => this.ping(), 2_000);
        resolve();
      }, { once: true });
      socket.addEventListener('message', (event) => this.receive(String(event.data)));
      socket.addEventListener('error', () => {
        if (!opened) reject(new Error('Could not reach the multiplayer relay.'));
      }, { once: true });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.socket = null;
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (!this.intentionalSockets.has(socket) && this.state.roomCode && this.reconnectToken) {
          this.scheduleReconnect();
        } else if (!this.intentionalSockets.has(socket) && this.state.status !== 'offline') {
          this.fail('Disconnected from the multiplayer relay.');
        }
      });
    });
  }

  private receive(raw: string): void {
    let message: ServerMessage;
    try { message = JSON.parse(raw) as ServerMessage; } catch { return; }
    switch (message.type) {
      case 'welcome': {
        const resumed = this.reconnectAttempts > 0;
        Object.assign(this.state, {
          status: 'lobby', pilotId: message.pilotId, roomCode: message.roomCode,
          host: message.host, spectator: message.spectator, raceActive: message.raceActive,
          pilots: message.pilots, rules: message.rules, standings: message.standings, chat: message.chat, error: '',
        });
        this.reconnectToken = message.reconnectToken;
        this.reconnectAttempts = 0;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        if (resumed) window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-resumed', { detail: message.raceActive }));
        break;
      }
      case 'roster':
        this.state.pilots = message.pilots;
        this.state.host = message.pilots.find((pilot) => pilot.id === this.state.pilotId)?.host ?? false;
        break;
      case 'rules': this.state.rules = message.rules; break;
      case 'snapshot':
        for (const listener of this.snapshotListeners) listener(message.pilotId, message.snapshot);
        return;
      case 'standings':
        this.state.standings = message.standings;
        if (message.standings.length > 0
          && message.standings.every((standing) => standing.finished || standing.dnf)) this.state.raceActive = false;
        break;
      case 'chat':
        this.state.chat = [...this.state.chat, message.message].slice(-MAX_CHAT_HISTORY);
        break;
      case 'pong': this.acceptPong(message); break;
      case 'error':
        this.state.error = message.message;
        if (message.code === 'RESUME_FAILED' || message.code === 'ROOM_CLOSED') {
          this.reconnectToken = '';
          this.state.status = 'error';
          this.state.roomCode = '';
          this.state.raceActive = false;
          this.state.pilots = [];
          this.state.standings = [];
          this.state.chat = [];
        }
        break;
      case 'start':
        this.state.raceActive = true;
        this.state.standings = [];
        window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-start', { detail: message.serverTimeMs }));
        break;
      case 'race-aborted':
        this.state.raceActive = false;
        window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-aborted', { detail: message.reason }));
        break;
      case 'removed': {
        const reason = message.reason;
        this.closeSocket();
        Object.assign(this.state, {
          status: 'offline', pilotId: '', roomCode: '', host: false, spectator: false,
          raceActive: false, pilots: [], rules: null, error: reason, standings: [], chat: [],
        });
        this.reconnectToken = '';
        this.reconnectAttempts = 0;
        window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-removed', { detail: reason }));
        break;
      }
      case 'pilot-left': return;
    }
    this.emit();
  }

  private acceptPong(message: Extract<ServerMessage, { type: 'pong' }>): void {
    const sentAt = this.pings.get(message.nonce);
    if (sentAt === undefined) return;
    this.pings.delete(message.nonce);
    const receivedAt = performance.now();
    const rtt = receivedAt - sentAt;
    const offset = message.serverTimeMs - (sentAt + rtt / 2);
    this.offsetSamples.push({ offset, rtt });
    this.offsetSamples.sort((a, b) => a.rtt - b.rtt);
    this.offsetSamples = this.offsetSamples.slice(0, 8);
    const best = this.offsetSamples[0];
    this.state.clockOffsetMs = best.offset;
    this.state.roundTripMs = best.rtt;
  }

  private ping(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const nonce = ++this.nonce;
    const clientTimeMs = performance.now();
    this.pings.set(nonce, clientTimeMs);
    this.send({ type: 'ping', nonce, clientTimeMs });
  }

  private send(message: ClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(encodeMessage(message));
  }

  private fail(error: string): void {
    this.state.status = 'error';
    this.state.error = error;
    this.emit();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    if (this.reconnectAttempts >= 7) {
      this.reconnectToken = '';
      this.fail('Could not reconnect to the multiplayer room.');
      return;
    }
    const delays = [0, 250, 500, 1_000, 2_000, 4_000, 8_000];
    const delay = delays[this.reconnectAttempts++];
    this.state.error = 'Connection interrupted — reclaiming your room place…';
    this.emit();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket().then(() => {
        this.send({
          type: 'resume', version: MULTIPLAYER_PROTOCOL_VERSION,
          roomCode: this.state.roomCode, pilotId: this.state.pilotId,
          reconnectToken: this.reconnectToken,
        });
      }).catch(() => this.scheduleReconnect());
    }, delay);
  }

  private closeSocket(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.socket) {
      this.intentionalSockets.add(this.socket);
      this.socket.close();
    }
    this.socket = null;
    this.pings.clear();
  }

  private emit(): void { for (const listener of this.stateListeners) listener(this.state); }
}

export function defaultMultiplayerUrl(): string {
  const configured = import.meta.env.VITE_MULTIPLAYER_URL as string | undefined;
  if (configured) return configured;
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/__multiplayer`;
}
