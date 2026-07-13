import {
  MAX_ROOM_PILOTS,
  type ClientMessage,
  type LobbyRules,
  type RoomPilot,
  type ServerMessage,
} from './protocol';

export interface RoomDelivery {
  recipients: 'room' | readonly string[];
  except?: string;
  message: ServerMessage;
}

interface Member extends RoomPilot {
  roomCode: string;
  lastSnapshotSequence: number;
  lastSnapshotAtMs: number;
}

interface Room {
  code: string;
  rules: LobbyRules;
  members: Map<string, Member>;
  started: boolean;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class MultiplayerRooms {
  private readonly rooms = new Map<string, Room>();
  private readonly members = new Map<string, Member>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly random: () => number = Math.random,
  ) {}

  handle(id: string, message: ClientMessage): RoomDelivery[] {
    const member = this.members.get(id);
    if (!member && message.type !== 'create' && message.type !== 'join' && message.type !== 'ping') {
      return [this.error(id, 'NOT_IN_ROOM', 'Create or join a room first.')];
    }

    switch (message.type) {
      case 'create': return this.create(id, message.pilotName, message.rules);
      case 'join': return this.join(id, message.roomCode, message.pilotName);
      case 'leave': return this.leave(id);
      case 'ready': {
        const room = this.rooms.get(member!.roomCode)!;
        if (message.ready && message.configurationHash !== room.rules.configurationHash) {
          return [this.error(id, 'CONFIG_MISMATCH', 'Install the current room setup before readying.')];
        }
        member!.ready = message.ready;
        return [this.roster(member!.roomCode)];
      }
      case 'rules': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can change room rules.')];
        const room = this.rooms.get(member!.roomCode)!;
        room.rules = message.rules;
        for (const pilot of room.members.values()) pilot.ready = pilot.host;
        return [
          { recipients: 'room', message: { type: 'rules', rules: room.rules } },
          this.roster(room.code),
        ];
      }
      case 'start': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can start the race.')];
        const room = this.rooms.get(member!.roomCode)!;
        if ([...room.members.values()].some((pilot) => !pilot.ready)) {
          return [this.error(id, 'NOT_READY', 'Every pilot must be ready before the start.')];
        }
        const earliest = this.now() + 1_500;
        const startAt = Math.max(earliest, Math.min(message.serverTimeMs, this.now() + 15_000));
        room.started = true;
        return [{ recipients: 'room', message: { type: 'start', serverTimeMs: startAt } }];
      }
      case 'snapshot': {
        const now = this.now();
        if (message.snapshot.sequence <= member!.lastSnapshotSequence) return [];
        if (now - member!.lastSnapshotAtMs < 12) return [];
        member!.lastSnapshotSequence = message.snapshot.sequence;
        member!.lastSnapshotAtMs = now;
        return [{
          recipients: 'room', except: id,
          message: { type: 'snapshot', pilotId: id, snapshot: message.snapshot },
        }];
      }
      case 'standings': {
        if (!member!.host) return [this.error(id, 'HOST_ONLY', 'Only the host can publish standings.')];
        const room = this.rooms.get(member!.roomCode)!;
        if (message.standings.length > 0 && message.standings.every((standing) => standing.finished || standing.dnf)) {
          room.started = false;
        }
        return [{ recipients: 'room', message: { type: 'standings', standings: message.standings } }];
      }
      case 'ping': return [{
        recipients: [id],
        message: { type: 'pong', nonce: message.nonce, clientTimeMs: message.clientTimeMs, serverTimeMs: this.now() },
      }];
    }
  }

  disconnect(id: string): RoomDelivery[] {
    return this.leave(id);
  }

  roomCount(): number { return this.rooms.size; }

  private create(id: string, name: string, rules: LobbyRules): RoomDelivery[] {
    if (this.members.has(id)) return [this.error(id, 'ALREADY_IN_ROOM', 'Leave the current room first.')];
    let code = '';
    do { code = this.newCode(); } while (this.rooms.has(code));
    const room: Room = { code, rules, members: new Map(), started: false };
    this.rooms.set(code, room);
    const member = this.addMember(room, id, name, true);
    member.ready = true;
    return [{ recipients: [id], message: this.welcome(room, member) }];
  }

  private join(id: string, code: string, name: string): RoomDelivery[] {
    if (this.members.has(id)) return [this.error(id, 'ALREADY_IN_ROOM', 'Leave the current room first.')];
    const room = this.rooms.get(code);
    if (!room) return [this.error(id, 'ROOM_NOT_FOUND', 'That room no longer exists.')];
    if (room.members.size >= Math.min(MAX_ROOM_PILOTS, room.rules.gridSlots)) {
      return [this.error(id, 'ROOM_FULL', 'Every starting-grid slot in that room is occupied.')];
    }
    const member = this.addMember(room, id, name, false);
    return [
      { recipients: [id], message: this.welcome(room, member) },
      this.roster(code),
    ];
  }

  private leave(id: string): RoomDelivery[] {
    const member = this.members.get(id);
    if (!member) return [];
    const room = this.rooms.get(member.roomCode)!;
    room.members.delete(id);
    this.members.delete(id);
    if (room.members.size === 0) {
      this.rooms.delete(room.code);
      return [];
    }
    const abort = member.host && room.started;
    if (member.host) {
      const nextHost = room.members.values().next().value as Member;
      nextHost.host = true;
      nextHost.ready = true;
    }
    if (abort) {
      room.started = false;
      for (const pilot of room.members.values()) pilot.ready = pilot.host;
    }
    return [
      { recipients: 'room', message: { type: 'pilot-left', pilotId: id } },
      ...(abort ? [{
        recipients: 'room' as const,
        message: { type: 'race-aborted' as const, reason: 'The race host disconnected. Return to the grid for a restart.' },
      }] : []),
      this.roster(room.code),
    ];
  }

  private addMember(room: Room, id: string, name: string, host: boolean): Member {
    const member: Member = {
      id, name, host, ready: false, roomCode: room.code,
      lastSnapshotSequence: -1, lastSnapshotAtMs: -Infinity,
    };
    room.members.set(id, member);
    this.members.set(id, member);
    return member;
  }

  private welcome(room: Room, member: Member): ServerMessage {
    return {
      type: 'welcome', pilotId: member.id, roomCode: room.code, host: member.host,
      rules: room.rules, pilots: this.publicRoster(room),
    };
  }

  private roster(code: string): RoomDelivery {
    return { recipients: 'room', message: { type: 'roster', pilots: this.publicRoster(this.rooms.get(code)!) } };
  }

  private publicRoster(room: Room): RoomPilot[] {
    return [...room.members.values()].map(({ id, name, ready, host }) => ({ id, name, ready, host }));
  }

  private error(id: string, code: string, message: string): RoomDelivery {
    return { recipients: [id], message: { type: 'error', code, message } };
  }

  private newCode(): string {
    return Array.from({ length: 6 }, () => ROOM_ALPHABET[Math.floor(this.random() * ROOM_ALPHABET.length)]).join('');
  }
}
