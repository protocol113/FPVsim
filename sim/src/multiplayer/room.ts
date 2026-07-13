import {
  MAX_CHAT_HISTORY,
  MAX_SNAPSHOT_SPEED_MS,
  MAX_ROOM_PILOTS,
  type ClientMessage,
  type LobbyRules,
  type PilotStanding,
  type PilotSnapshot,
  type RoomPilot,
  type RoomChatMessage,
  type ServerMessage,
} from './protocol';

export interface RoomDelivery {
  recipients: 'room' | readonly string[];
  except?: string;
  message: ServerMessage;
}

interface Member extends RoomPilot {
  roomCode: string;
  connectionId: string | null;
  reconnectToken: string;
  lastSnapshotSequence: number;
  lastSnapshotAtMs: number;
  chatTimesMs: number[];
  lastSnapshot: PilotSnapshot | null;
  /** True from grid lock until a fresh heat/rule set replaces that result. */
  raceParticipant: boolean;
}

interface Room {
  code: string;
  rules: LobbyRules;
  /** Stable pilot identity preserves roster/grid insertion order across resume. */
  members: Map<string, Member>;
  started: boolean;
  standings: PilotStanding[];
  chat: RoomChatMessage[];
  nextChatId: number;
}

export interface ExpiredPilotDeliveries { roomCode: string; deliveries: RoomDelivery[] }
export interface PublicRoomState {
  code: string;
  rules: LobbyRules;
  pilots: RoomPilot[];
  started: boolean;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class MultiplayerRooms {
  private readonly rooms = new Map<string, Room>();
  /** Ephemeral socket/relay connection ID -> stable member. */
  private readonly connections = new Map<string, Member>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = Math.random,
    private readonly token: () => string = () => crypto.randomUUID().replaceAll('-', ''),
  ) {}

  handle(id: string, message: ClientMessage): RoomDelivery[] {
    const member = this.connections.get(id);
    if (!member && !['create', 'join', 'resume', 'ping'].includes(message.type)) {
      return [this.error(id, 'NOT_IN_ROOM', 'Create or join a room first.')];
    }

    switch (message.type) {
      case 'create': return this.create(id, message.pilotName, message.rules);
      case 'join': return this.join(id, message.roomCode, message.pilotName, message.spectator);
      case 'resume': return this.resume(id, message.roomCode, message.pilotId, message.reconnectToken);
      case 'leave': return this.leaveConnection(id);
      case 'ready': {
        if (member!.spectator) return [this.error(id, 'SPECTATOR', 'Spectators do not occupy a starting-grid slot.')];
        if (member!.retired) return [this.error(id, 'LEFT_HEAT', 'This pilot has left the completed grid and must join the next heat.')];
        const room = this.rooms.get(member!.roomCode)!;
        if (message.ready && message.configurationHash !== room.rules.configurationHash) {
          return [this.error(id, 'CONFIG_MISMATCH', 'Install the current room setup before readying.')];
        }
        member!.ready = message.ready;
        return [this.roster(room.code)];
      }
      case 'rules': {
        if (!member!.host || member!.spectator) return [this.error(id, 'HOST_ONLY', 'Only the host can change room rules.')];
        const room = this.rooms.get(member!.roomCode)!;
        if (room.started) return [this.error(id, 'RACE_ACTIVE', 'Finish or abort the current heat before changing its rules.')];
        room.rules = message.rules;
        room.standings = [];
        this.discardRetired(room);
        for (const pilot of room.members.values()) {
          pilot.raceParticipant = false;
          pilot.ready = pilot.host && pilot.connected;
        }
        return [{ recipients: 'room', message: { type: 'rules', rules: room.rules } }, this.roster(room.code)];
      }
      case 'start': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can start the race.')];
        const room = this.rooms.get(member!.roomCode)!;
        if (room.started) return [this.error(id, 'RACE_ACTIVE', 'That heat is already running.')];
        if ([...room.members.values()].some((pilot) => !pilot.spectator && !pilot.retired && (!pilot.connected || !pilot.ready))) {
          return [this.error(id, 'NOT_READY', 'Every pilot must be connected and ready before the start.')];
        }
        const removedRetired = this.discardRetired(room);
        const earliest = this.now() + 1_500;
        const startAt = Math.max(earliest, Math.min(message.serverTimeMs, this.now() + 15_000));
        room.started = true;
        room.standings = [];
        for (const pilot of room.members.values()) pilot.raceParticipant = !pilot.spectator && !pilot.retired;
        return [
          { recipients: 'room', message: { type: 'start', serverTimeMs: startAt } },
          ...(removedRetired ? [this.roster(room.code)] : []),
        ];
      }
      case 'abort': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can stop the current heat.')];
        const room = this.rooms.get(member!.roomCode)!;
        if (!room.started) return [this.error(id, 'NO_ACTIVE_RACE', 'There is no active heat to stop.')];
        room.started = false;
        room.standings = [];
        this.discardRetired(room);
        for (const pilot of room.members.values()) {
          pilot.raceParticipant = false;
          pilot.ready = pilot.host && pilot.connected;
        }
        return [
          { recipients: 'room', message: { type: 'race-aborted', reason: 'The host stopped the heat. Return to the grid for a restart.' } },
          this.roster(room.code),
        ];
      }
      case 'remove': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can remove a room member.')];
        const room = this.rooms.get(member!.roomCode)!;
        const target = room.members.get(message.targetPilotId);
        if (!target || target.host || target.id === member!.id) {
          return [this.error(id, 'INVALID_TARGET', 'Choose another pilot or spectator in this room.')];
        }
        if (target.retired) return [this.error(id, 'ALREADY_LEFT', 'That pilot has already left this heat.')];
        const targetConnection = target.connectionId;
        const existingResult = room.standings.find((standing) => standing.pilotId === target.id);
        const activeRacer = room.started && target.raceParticipant && !target.spectator
          && !existingResult?.finished && !existingResult?.dnf;
        const preserveHeatResult = target.raceParticipant && !target.spectator
          && (room.started || room.standings.length > 0);
        const removed: RoomDelivery[] = targetConnection ? [{
          recipients: [targetConnection],
          message: { type: 'removed', reason: activeRacer ? 'The host assigned you a DNF.' : 'The host removed you from the room.' },
        }] : [];
        if (preserveHeatResult) {
          if (targetConnection) this.connections.delete(targetConnection);
          target.connectionId = null;
          target.connected = false;
          target.ready = false;
          target.retired = true;
          target.reconnectToken = '';
          return [
            ...removed,
            { recipients: 'room', message: { type: 'pilot-left', pilotId: target.id } },
            this.roster(room.code),
          ];
        }
        return [...removed, ...this.removeMember(room, target)];
      }
      case 'snapshot': {
        if (member!.spectator) return [];
        const now = this.now();
        if (message.snapshot.sequence <= member!.lastSnapshotSequence) return [];
        if (now - member!.lastSnapshotAtMs < 12) return [];
        if (!this.plausibleSnapshot(member!, message.snapshot, now)) return [];
        member!.lastSnapshotSequence = message.snapshot.sequence;
        member!.lastSnapshotAtMs = now;
        member!.lastSnapshot = {
          ...message.snapshot,
          position: [...message.snapshot.position], rotation: [...message.snapshot.rotation],
          velocity: [...message.snapshot.velocity], angularVelocity: [...message.snapshot.angularVelocity],
        };
        return [{
          recipients: 'room', except: member!.connectionId ?? undefined,
          message: { type: 'snapshot', pilotId: member!.id, snapshot: message.snapshot },
        }];
      }
      case 'standings': {
        return [this.error(id, 'SERVER_AUTHORITY', 'Race standings are derived by the relay.')];
      }
      case 'chat': {
        const room = this.rooms.get(member!.roomCode)!;
        const now = this.now();
        member!.chatTimesMs = member!.chatTimesMs.filter((sentAt) => now - sentAt < 10_000);
        if (member!.chatTimesMs.length >= 5) {
          return [this.error(id, 'CHAT_RATE', 'Please wait a moment before sending another message.')];
        }
        member!.chatTimesMs.push(now);
        const chat: RoomChatMessage = {
          id: room.nextChatId++, pilotId: member!.id, pilotName: member!.name,
          text: message.text, serverTimeMs: now,
        };
        room.chat.push(chat);
        if (room.chat.length > MAX_CHAT_HISTORY) room.chat.splice(0, room.chat.length - MAX_CHAT_HISTORY);
        return [{ recipients: 'room', message: { type: 'chat', message: chat } }];
      }
      case 'ping': return [{
        recipients: [id],
        message: { type: 'pong', nonce: message.nonce, clientTimeMs: message.clientTimeMs, serverTimeMs: this.now() },
      }];
    }
  }

  /** Unexpected socket loss reserves identity/slot until relay grace expires. */
  disconnect(id: string): { pilotId: string; reconnectToken: string; roomCode: string; deliveries: RoomDelivery[] } | null {
    const member = this.connections.get(id);
    if (!member) return null;
    this.connections.delete(id);
    member.connectionId = null;
    member.connected = false;
    member.ready = false;
    const room = this.rooms.get(member.roomCode)!;
    const deliveries: RoomDelivery[] = [
      { recipients: 'room', message: { type: 'pilot-left', pilotId: member.id } },
    ];
    if (member.host && room.started) {
      room.started = false;
      room.standings = [];
      member.host = false;
      const next = [...room.members.values()].find((pilot) => pilot.connected && !pilot.spectator && !pilot.retired);
      if (next) { next.host = true; next.ready = true; }
      else member.host = true;
      for (const pilot of room.members.values()) if (!pilot.host) pilot.ready = false;
      for (const pilot of room.members.values()) pilot.raceParticipant = false;
      deliveries.push({
        recipients: 'room',
        message: { type: 'race-aborted', reason: 'The race host disconnected. Return to the grid for a restart.' },
      });
    }
    deliveries.push(this.roster(room.code));
    return { pilotId: member.id, reconnectToken: member.reconnectToken, roomCode: room.code, deliveries };
  }

  /** Permanently remove a still-disconnected reservation after relay grace. */
  expireDisconnected(pilotId: string, reconnectToken: string): ExpiredPilotDeliveries | null {
    const room = [...this.rooms.values()].find((candidate) => candidate.members.has(pilotId));
    const member = room?.members.get(pilotId);
    if (!room || !member || member.connected || member.reconnectToken !== reconnectToken) return null;
    if (member.raceParticipant) {
      member.retired = true;
      member.reconnectToken = '';
      return { roomCode: room.code, deliveries: [this.roster(room.code)] };
    }
    return { roomCode: room.code, deliveries: this.removeMember(room, member) };
  }

  roomCount(): number { return this.rooms.size; }

  roomState(code: string): PublicRoomState | null {
    const room = this.rooms.get(code);
    return room ? { code, rules: room.rules, pilots: this.publicRoster(room), started: room.started } : null;
  }

  /** Server-only publication path after relay-owned checkpoint derivation. */
  publishStandings(code: string, standings: readonly PilotStanding[]): RoomDelivery[] {
    const room = this.rooms.get(code);
    if (!room || !room.started) return [];
    const pilotIds = new Set([...room.members.values()].filter((pilot) => !pilot.spectator).map((pilot) => pilot.id));
    if (standings.length !== pilotIds.size || new Set(standings.map((standing) => standing.pilotId)).size !== standings.length
      || standings.some((standing) => !pilotIds.has(standing.pilotId))) return [];
    room.standings = standings.map((standing) => ({ ...standing }));
    if (room.standings.every((standing) => standing.finished || standing.dnf)) room.started = false;
    return [{ recipients: 'room', message: { type: 'standings', standings: room.standings } }];
  }

  private create(id: string, name: string, rules: LobbyRules): RoomDelivery[] {
    if (this.connections.has(id)) return [this.error(id, 'ALREADY_IN_ROOM', 'Leave the current room first.')];
    let code = '';
    do { code = this.newCode(); } while (this.rooms.has(code));
    const room: Room = { code, rules, members: new Map(), started: false, standings: [], chat: [], nextChatId: 1 };
    this.rooms.set(code, room);
    const member = this.addMember(room, id, name, true, false);
    member.ready = true;
    return [{ recipients: [id], message: this.welcome(room, member) }];
  }

  private join(id: string, code: string, name: string, spectator: boolean): RoomDelivery[] {
    if (this.connections.has(id)) return [this.error(id, 'ALREADY_IN_ROOM', 'Leave the current room first.')];
    const room = this.rooms.get(code);
    if (!room) return [this.error(id, 'ROOM_NOT_FOUND', 'That room no longer exists.')];
    if (room.started && !spectator) {
      return [this.error(id, 'RACE_ACTIVE', 'That heat is already running. Watch now or join the next grid.')];
    }
    const gridPilots = [...room.members.values()].filter((pilot) => !pilot.spectator && !pilot.retired).length;
    const spectators = [...room.members.values()].filter((pilot) => pilot.spectator && !pilot.retired).length;
    if (spectator && spectators >= MAX_ROOM_PILOTS) {
      return [this.error(id, 'SPECTATORS_FULL', 'Every spectator place in that room is occupied.')];
    }
    if (!spectator && gridPilots >= Math.min(MAX_ROOM_PILOTS, room.rules.gridSlots)) {
      return [this.error(id, 'ROOM_FULL', 'Every starting-grid slot in that room is occupied.')];
    }
    const member = this.addMember(room, id, name, false, spectator);
    return [{ recipients: [id], message: this.welcome(room, member) }, this.roster(code)];
  }

  private resume(id: string, code: string, pilotId: string, reconnectToken: string): RoomDelivery[] {
    if (this.connections.has(id)) return [this.error(id, 'ALREADY_IN_ROOM', 'Leave the current room first.')];
    const room = this.rooms.get(code);
    const member = room?.members.get(pilotId);
    if (!room || !member || member.connected || member.reconnectToken !== reconnectToken) {
      return [this.error(id, 'RESUME_FAILED', 'Your reserved room place is no longer available.')];
    }
    member.connectionId = id;
    member.connected = true;
    member.ready = member.host;
    member.lastSnapshotSequence = -1;
    this.connections.set(id, member);
    return [{ recipients: [id], message: this.welcome(room, member) }, this.roster(code)];
  }

  private leaveConnection(id: string): RoomDelivery[] {
    const member = this.connections.get(id);
    if (!member) return [];
    this.connections.delete(id);
    const room = this.rooms.get(member.roomCode)!;
    if (room.started && !member.host && !member.spectator) {
      member.connectionId = null;
      member.connected = false;
      member.ready = false;
      member.retired = true;
      member.reconnectToken = '';
      return [
        { recipients: 'room', message: { type: 'pilot-left', pilotId: member.id } },
        this.roster(room.code),
      ];
    }
    const abort = member.host && room.started;
    if (abort) { room.started = false; room.standings = []; }
    const deliveries = this.removeMember(room, member);
    return abort ? [{
      recipients: 'room',
      message: { type: 'race-aborted', reason: 'The race host left. Return to the grid for a restart.' },
    }, ...deliveries] : deliveries;
  }

  private removeMember(room: Room, member: Member): RoomDelivery[] {
    if (member.connectionId) this.connections.delete(member.connectionId);
    room.members.delete(member.id);
    if (room.members.size === 0) { this.rooms.delete(room.code); return []; }
    if (member.host) {
      const next = [...room.members.values()].find((pilot) => pilot.connected && !pilot.spectator && !pilot.retired)
        ?? [...room.members.values()].find((pilot) => !pilot.spectator && !pilot.retired);
      if (!next) {
        const recipients = [...room.members.values()]
          .flatMap((pilot) => pilot.connectionId ? [pilot.connectionId] : []);
        for (const pilot of room.members.values()) if (pilot.connectionId) this.connections.delete(pilot.connectionId);
        this.rooms.delete(room.code);
        return recipients.length > 0
          ? [{ recipients, message: { type: 'error', code: 'ROOM_CLOSED', message: 'The room host left.' } }]
          : [];
      }
      next.host = true;
      next.ready = next.connected;
    }
    return [
      { recipients: 'room', message: { type: 'pilot-left', pilotId: member.id } },
      this.roster(room.code),
    ];
  }

  private addMember(room: Room, connectionId: string, name: string, host: boolean, spectator: boolean): Member {
    const member: Member = {
      id: connectionId, name, host, ready: false, connected: true, spectator, roomCode: room.code,
      connectionId, reconnectToken: this.token(), lastSnapshotSequence: -1, lastSnapshotAtMs: -Infinity,
      chatTimesMs: [], retired: false, raceParticipant: false,
      lastSnapshot: null,
    };
    room.members.set(member.id, member);
    this.connections.set(connectionId, member);
    return member;
  }

  private welcome(room: Room, member: Member): ServerMessage {
    return {
      type: 'welcome', pilotId: member.id, reconnectToken: member.reconnectToken,
      roomCode: room.code, host: member.host, spectator: member.spectator, raceActive: room.started,
      rules: room.rules, pilots: this.publicRoster(room),
      standings: room.standings.map((standing) => ({ ...standing })),
      chat: room.chat.map((message) => ({ ...message })),
    };
  }

  private roster(code: string): RoomDelivery {
    return { recipients: 'room', message: { type: 'roster', pilots: this.publicRoster(this.rooms.get(code)!) } };
  }

  private publicRoster(room: Room): RoomPilot[] {
    return [...room.members.values()].map(({ id, name, ready, host, connected, spectator, retired }) => ({ id, name, ready, host, connected, spectator, retired }));
  }

  private error(id: string, code: string, message: string): RoomDelivery {
    return { recipients: [id], message: { type: 'error', code, message } };
  }

  private discardRetired(room: Room): boolean {
    let removed = false;
    for (const [id, pilot] of room.members) {
      if (!pilot.retired) continue;
      if (pilot.connectionId) this.connections.delete(pilot.connectionId);
      room.members.delete(id);
      removed = true;
    }
    return removed;
  }

  private plausibleSnapshot(member: Member, snapshot: PilotSnapshot, now: number): boolean {
    if (Math.abs(snapshot.clientTimeMs - now) > 2_000) return false;
    const previous = member.lastSnapshot;
    if (!previous) return true;
    const clientDt = (snapshot.clientTimeMs - previous.clientTimeMs) / 1_000;
    const serverDt = Math.max(0, (now - member.lastSnapshotAtMs) / 1_000);
    // A full-page reconnect may reset performance.now(), but reconnect must
    // not reset the position envelope. Only the first resumed sequence may
    // use server elapsed time as its clock baseline.
    if (!(clientDt > 0) && member.lastSnapshotSequence !== -1) return false;
    if (clientDt > serverDt + 1) return false;
    if (!previous.armed || !snapshot.armed || previous.crashed || snapshot.crashed) return true;
    const elapsed = Math.min(2, Math.max(clientDt > 0 ? clientDt : 0, serverDt));
    const distance = Math.hypot(
      snapshot.position[0] - previous.position[0],
      snapshot.position[1] - previous.position[1],
      snapshot.position[2] - previous.position[2],
    );
    // Half a metre tolerates timestamp/network quantization; the slope still
    // exceeds every modeled aircraft's level or terminal speed by a wide margin.
    return distance <= 0.5 + MAX_SNAPSHOT_SPEED_MS * elapsed;
  }

  private newCode(): string {
    return Array.from({ length: 6 }, () => ROOM_ALPHABET[Math.floor(this.random() * ROOM_ALPHABET.length)]).join('');
  }
}
