import { isTerrainSettings, type TerrainSettings } from '../map/terrain';
import type { AircraftProfileId } from '../physics/aircraft-components';
import type { BatteryMode } from '../physics/battery-mode';

export const MULTIPLAYER_PROTOCOL_VERSION = 14;
export const MAX_ROOM_PILOTS = 12;
export const SNAPSHOT_RATE_HZ = 30;
export const MAX_MULTIPLAYER_MESSAGE_BYTES = 262_144;
export const MAX_CHAT_MESSAGE_LENGTH = 240;
export const MAX_CHAT_HISTORY = 50;
export const MAX_SNAPSHOT_SPEED_MS = 80;
export const MAX_SNAPSHOT_ANGULAR_RATE_RAD_S = 30;

export type Vec3Tuple = readonly [number, number, number];
export type QuatTuple = readonly [number, number, number, number];

export interface LobbyRules {
  trackId: string;
  trackHash: string;
  configurationHash: string;
  /** Gzip/base64url TrackPackage. Guests validate before installing it. */
  trackShare: string;
  raceMode: 'practice' | 'qualify' | 'time-trial' | 'race';
  laps: number;
  gridSlots: number;
  aircraft: AircraftProfileId;
  batteryMode: BatteryMode;
  terrain: TerrainSettings;
  damage: {
    enabled: boolean;
    thresholdScale: number;
    severityScale: number;
    opticalScale: number;
  };
  wind: {
    enabled: boolean;
    directionDeg: number;
    speedMs: number;
    gustStrength: number;
    seed: number;
  };
  videoLink: {
    enabled: boolean;
    powerMw: 25 | 100 | 400 | 1000;
    rangeScale: number;
    interference: number;
  };
}

export interface PilotSnapshot {
  sequence: number;
  clientTimeMs: number;
  position: Vec3Tuple;
  rotation: QuatTuple;
  velocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  armed: boolean;
  crashed: boolean;
}

export interface PilotStanding {
  pilotId: string;
  lap: number;
  nextCheckpoint: number;
  finished: boolean;
  dnf: boolean;
  raceTimeMs: number | null;
  bestLapMs: number | null;
  bestThreeMs: number | null;
}

export interface RoomChatMessage {
  id: number;
  pilotId: string;
  pilotName: string;
  text: string;
  serverTimeMs: number;
}

export type ClientMessage =
  | { type: 'create'; version: number; pilotName: string; rules: LobbyRules }
  | { type: 'join'; version: number; roomCode: string; pilotName: string; spectator: boolean }
  | { type: 'resume'; version: number; roomCode: string; pilotId: string; reconnectToken: string }
  | { type: 'ready'; ready: boolean; configurationHash: string }
  | { type: 'rules'; rules: LobbyRules }
  | { type: 'snapshot'; snapshot: PilotSnapshot }
  | { type: 'standings'; standings: PilotStanding[] }
  | { type: 'chat'; text: string }
  | { type: 'start'; serverTimeMs: number }
  | { type: 'abort' }
  | { type: 'remove'; targetPilotId: string }
  | { type: 'leave' }
  | { type: 'ping'; nonce: number; clientTimeMs: number };

export interface RoomPilot {
  id: string;
  name: string;
  ready: boolean;
  host: boolean;
  connected: boolean;
  spectator: boolean;
  /** Preserved for final heat results after explicitly leaving or expiring. */
  retired: boolean;
}

export type ServerMessage =
  | { type: 'welcome'; pilotId: string; reconnectToken: string; roomCode: string; host: boolean; spectator: boolean; raceActive: boolean; rules: LobbyRules; pilots: RoomPilot[]; standings: PilotStanding[]; chat: RoomChatMessage[] }
  | { type: 'roster'; pilots: RoomPilot[] }
  | { type: 'rules'; rules: LobbyRules }
  | { type: 'snapshot'; pilotId: string; snapshot: PilotSnapshot }
  | { type: 'standings'; standings: PilotStanding[] }
  | { type: 'chat'; message: RoomChatMessage }
  | { type: 'start'; serverTimeMs: number }
  | { type: 'race-aborted'; reason: string }
  | { type: 'removed'; reason: string }
  | { type: 'pilot-left'; pilotId: string }
  | { type: 'pong'; nonce: number; clientTimeMs: number; serverTimeMs: number }
  | { type: 'error'; code: string; message: string };

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function finite(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function integer(value: unknown, min: number, max: number): value is number {
  return finite(value, min, max) && Number.isInteger(value);
}

function text(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function tuple(value: unknown, length: 3 | 4, magnitude: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every((v) => finite(v, -magnitude, magnitude));
}

export function cleanPilotName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

/** Plain-text room chat: remove controls/bidi overrides, collapse spacing, and bound storage/broadcast cost. */
export function cleanChatText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CHAT_MESSAGE_LENGTH);
}

export function normalizeRoomCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, 6);
}

export function isLobbyRules(value: unknown): value is LobbyRules {
  const v = object(value);
  if (!v) return false;
  const terrain = object(v.terrain);
  const damage = object(v.damage);
  const wind = object(v.wind);
  const videoLink = object(v.videoLink);
  return text(v.trackId, 1, 64)
    && typeof v.trackHash === 'string' && /^[a-f0-9]{64}$/.test(v.trackHash)
    && typeof v.configurationHash === 'string' && /^[a-f0-9]{64}$/.test(v.configurationHash)
    && typeof v.trackShare === 'string' && v.trackShare.length >= 16 && v.trackShare.length <= 200_000
    && /^[a-zA-Z0-9_-]+$/.test(v.trackShare)
    && ['practice', 'qualify', 'time-trial', 'race'].includes(String(v.raceMode))
    && integer(v.laps, 1, 99)
    && integer(v.gridSlots, 1, MAX_ROOM_PILOTS)
    && ['justin-5', 'multigp-pro-7', 'aer-elite-11', 'ozr-5x'].includes(String(v.aircraft))
    && ['realistic', 'ideal', 'lap-two'].includes(String(v.batteryMode))
    && Boolean(terrain) && isTerrainSettings(terrain)
    && Boolean(damage) && typeof damage!.enabled === 'boolean'
    && finite(damage!.thresholdScale, 1, 4)
    && finite(damage!.severityScale, 0, 1)
    && finite(damage!.opticalScale, 0, 1)
    && Boolean(wind) && typeof wind!.enabled === 'boolean'
    && finite(wind!.directionDeg, 0, 360)
    && finite(wind!.speedMs, 0, 25)
    && finite(wind!.gustStrength, 0, 1)
    && integer(wind!.seed, -0x80000000, 0x7fffffff)
    && Boolean(videoLink) && typeof videoLink!.enabled === 'boolean'
    && [25, 100, 400, 1000].includes(Number(videoLink!.powerMw))
    && finite(videoLink!.rangeScale, 0.25, 2)
    && finite(videoLink!.interference, 0, 1);
}

export function isPilotSnapshot(value: unknown): value is PilotSnapshot {
  const v = object(value);
  if (!v) return false;
  if (!integer(v.sequence, 0, 0x7fffffff) || !finite(v.clientTimeMs, 0, 1e15)) return false;
  if (!tuple(v.position, 3, 100_000) || !tuple(v.rotation, 4, 1.001)) return false;
  if (!tuple(v.velocity, 3, 1_000) || !tuple(v.angularVelocity, 3, 1_000)) return false;
  if (typeof v.armed !== 'boolean' || typeof v.crashed !== 'boolean') return false;
  const q = v.rotation;
  const normSquared = q.reduce((sum, component) => sum + component * component, 0);
  return normSquared >= 0.81 && normSquared <= 1.21
    && Math.hypot(...v.velocity) <= MAX_SNAPSHOT_SPEED_MS
    && Math.hypot(...v.angularVelocity) <= MAX_SNAPSHOT_ANGULAR_RATE_RAD_S;
}

function isStanding(value: unknown): value is PilotStanding {
  const v = object(value);
  return Boolean(v) && text(v!.pilotId, 1, 64) && integer(v!.lap, 0, 9_999)
    && integer(v!.nextCheckpoint, 0, 199) && typeof v!.finished === 'boolean' && typeof v!.dnf === 'boolean'
    && (v!.raceTimeMs === null || finite(v!.raceTimeMs, 0, 86_400_000))
    && (v!.bestLapMs === null || finite(v!.bestLapMs, 0, 86_400_000))
    && (v!.bestThreeMs === null || finite(v!.bestThreeMs, 0, 86_400_000));
}

export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MAX_MULTIPLAYER_MESSAGE_BYTES) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const v = object(parsed);
  if (!v || typeof v.type !== 'string') return null;
  switch (v.type) {
    case 'create': {
      const name = typeof v.pilotName === 'string' ? cleanPilotName(v.pilotName) : '';
      return v.version === MULTIPLAYER_PROTOCOL_VERSION && name && isLobbyRules(v.rules)
        ? { type: 'create', version: v.version, pilotName: name, rules: v.rules }
        : null;
    }
    case 'join': {
      const name = typeof v.pilotName === 'string' ? cleanPilotName(v.pilotName) : '';
      const code = typeof v.roomCode === 'string' ? normalizeRoomCode(v.roomCode) : '';
      return v.version === MULTIPLAYER_PROTOCOL_VERSION && name && code.length === 6
        && typeof v.spectator === 'boolean'
        ? { type: 'join', version: v.version, roomCode: code, pilotName: name, spectator: v.spectator }
        : null;
    }
    case 'resume': {
      const code = typeof v.roomCode === 'string' ? normalizeRoomCode(v.roomCode) : '';
      return v.version === MULTIPLAYER_PROTOCOL_VERSION && code.length === 6
        && text(v.pilotId, 8, 80) && typeof v.reconnectToken === 'string'
        && /^[a-f0-9]{32,128}$/.test(v.reconnectToken)
        ? {
          type: 'resume', version: v.version, roomCode: code,
          pilotId: v.pilotId, reconnectToken: v.reconnectToken,
        } : null;
    }
    case 'ready': return typeof v.ready === 'boolean' && typeof v.configurationHash === 'string'
      && /^[a-f0-9]{64}$/.test(v.configurationHash)
      ? { type: 'ready', ready: v.ready, configurationHash: v.configurationHash } : null;
    case 'rules': return isLobbyRules(v.rules) ? { type: 'rules', rules: v.rules } : null;
    case 'snapshot': return isPilotSnapshot(v.snapshot) ? { type: 'snapshot', snapshot: v.snapshot } : null;
    case 'standings': return Array.isArray(v.standings) && v.standings.length <= MAX_ROOM_PILOTS
      && v.standings.every(isStanding) ? { type: 'standings', standings: v.standings } : null;
    case 'chat': {
      const chat = typeof v.text === 'string' ? cleanChatText(v.text) : '';
      return chat ? { type: 'chat', text: chat } : null;
    }
    case 'start': return finite(v.serverTimeMs, 0, 1e15) ? { type: 'start', serverTimeMs: v.serverTimeMs } : null;
    case 'abort': return { type: 'abort' };
    case 'remove': return text(v.targetPilotId, 8, 80) ? { type: 'remove', targetPilotId: v.targetPilotId } : null;
    case 'leave': return { type: 'leave' };
    case 'ping': return integer(v.nonce, 0, 0x7fffffff) && finite(v.clientTimeMs, 0, 1e15)
      ? { type: 'ping', nonce: v.nonce, clientTimeMs: v.clientTimeMs }
      : null;
    default: return null;
  }
}

export function encodeMessage(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}
