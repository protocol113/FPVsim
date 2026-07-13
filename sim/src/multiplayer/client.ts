import {
  encodeMessage, MULTIPLAYER_PROTOCOL_VERSION, type ClientMessage, type LobbyRules,
  type PilotSnapshot, type PilotStanding, type RoomPilot, type ServerMessage,
} from './protocol';

export interface MultiplayerState {
  status: 'offline' | 'connecting' | 'lobby' | 'error';
  pilotId: string;
  roomCode: string;
  host: boolean;
  pilots: RoomPilot[];
  rules: LobbyRules | null;
  error: string;
  clockOffsetMs: number;
  roundTripMs: number;
  standings: PilotStanding[];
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
  readonly state: MultiplayerState = {
    status: 'offline', pilotId: '', roomCode: '', host: false, pilots: [], rules: null,
    error: '', clockOffsetMs: 0, roundTripMs: 0, standings: [],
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

  async join(roomCode: string, pilotName: string): Promise<void> {
    await this.connect();
    this.send({ type: 'join', version: MULTIPLAYER_PROTOCOL_VERSION, roomCode, pilotName });
  }

  setReady(ready: boolean): void {
    const configurationHash = this.state.rules?.configurationHash;
    if (configurationHash) this.send({ type: 'ready', ready, configurationHash });
  }
  setRules(rules: LobbyRules): void { this.send({ type: 'rules', rules }); }
  start(serverTimeMs = this.serverTimeMs() + 5_000): void { this.send({ type: 'start', serverTimeMs }); }
  sendSnapshot(snapshot: PilotSnapshot): void { this.send({ type: 'snapshot', snapshot }); }
  sendStandings(standings: PilotStanding[]): void { this.send({ type: 'standings', standings }); }
  serverTimeMs(): number { return performance.now() + this.state.clockOffsetMs; }

  leave(): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.send({ type: 'leave' });
    this.closeSocket();
    Object.assign(this.state, {
      status: 'offline', pilotId: '', roomCode: '', host: false, pilots: [], rules: null, error: '', standings: [],
    });
    this.emit();
  }

  private connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    this.closeSocket();
    this.state.status = 'connecting';
    this.state.error = '';
    this.emit();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      socket.addEventListener('open', () => {
        this.ping();
        this.pingTimer = setInterval(() => this.ping(), 2_000);
        resolve();
      }, { once: true });
      socket.addEventListener('message', (event) => this.receive(String(event.data)));
      socket.addEventListener('error', () => {
        this.fail('Could not reach the multiplayer relay.');
        reject(new Error(this.state.error));
      }, { once: true });
      socket.addEventListener('close', () => {
        if (this.state.status !== 'offline') this.fail('Disconnected from the multiplayer relay.');
      });
    });
  }

  private receive(raw: string): void {
    let message: ServerMessage;
    try { message = JSON.parse(raw) as ServerMessage; } catch { return; }
    switch (message.type) {
      case 'welcome':
        Object.assign(this.state, {
          status: 'lobby', pilotId: message.pilotId, roomCode: message.roomCode,
          host: message.host, pilots: message.pilots, rules: message.rules, error: '',
        });
        break;
      case 'roster':
        this.state.pilots = message.pilots;
        this.state.host = message.pilots.find((pilot) => pilot.id === this.state.pilotId)?.host ?? false;
        break;
      case 'rules': this.state.rules = message.rules; break;
      case 'snapshot':
        for (const listener of this.snapshotListeners) listener(message.pilotId, message.snapshot);
        return;
      case 'standings': this.state.standings = message.standings; break;
      case 'pong': this.acceptPong(message); break;
      case 'error': this.state.error = message.message; break;
      case 'start': window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-start', { detail: message.serverTimeMs })); break;
      case 'race-aborted': window.dispatchEvent(new CustomEvent('fpvsim:multiplayer-aborted', { detail: message.reason })); break;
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

  private closeSocket(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.socket?.close();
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
