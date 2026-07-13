import { createHash } from 'node:crypto';
import type { LobbyRules, PilotStanding, RoomPilot } from './src/multiplayer/protocol';

export const MAX_VERIFIED_RECORDS = 5_000;
export const MAX_VERIFIED_RESULTS = 100;

export type VerifiedRaceMode = Exclude<LobbyRules['raceMode'], 'practice'>;

export interface VerifiedLeaderboardRecord {
  id: string;
  configurationHash: string;
  trackHash: string;
  trackName: string;
  aircraft: LobbyRules['aircraft'];
  raceMode: VerifiedRaceMode;
  laps: number;
  pilotName: string;
  recordedAt: string;
  metricMs: number;
  raceTimeMs: number | null;
  bestLapMs: number | null;
  bestThreeMs: number | null;
}

export interface VerifiedHeat {
  rules: LobbyRules;
  trackName: string;
  pilots: readonly RoomPilot[];
  standings: readonly PilotStanding[];
  finishedAtMs: number;
}

function finiteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86_400_000;
}

function cleanName(value: unknown, max: number): string {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validRecord(value: unknown): value is VerifiedLeaderboardRecord {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Partial<VerifiedLeaderboardRecord>;
  return typeof raw.id === 'string' && /^[a-f0-9]{24}$/.test(raw.id)
    && validHash(raw.configurationHash) && validHash(raw.trackHash)
    && cleanName(raw.trackName, 80) === raw.trackName && raw.trackName.length > 0
    && ['justin-5', 'multigp-pro-7', 'aer-elite-11'].includes(raw.aircraft ?? '')
    && ['qualify', 'time-trial', 'race'].includes(raw.raceMode ?? '')
    && Number.isInteger(raw.laps) && raw.laps! >= 1 && raw.laps! <= 99
    && cleanName(raw.pilotName, 24) === raw.pilotName && raw.pilotName.length > 0
    && typeof raw.recordedAt === 'string' && Number.isFinite(Date.parse(raw.recordedAt))
    && finiteTime(raw.metricMs)
    && (raw.raceTimeMs === null || finiteTime(raw.raceTimeMs))
    && (raw.bestLapMs === null || finiteTime(raw.bestLapMs))
    && (raw.bestThreeMs === null || finiteTime(raw.bestThreeMs));
}

function metricFor(rules: LobbyRules, standing: PilotStanding): number | null {
  if (rules.raceMode === 'practice') return null;
  if (rules.raceMode === 'qualify') return standing.bestThreeMs ?? standing.bestLapMs;
  return standing.raceTimeMs;
}

function recordId(record: Omit<VerifiedLeaderboardRecord, 'id'>): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex').slice(0, 24);
}

export function parseConfigurationHash(value: unknown): string | undefined {
  return validHash(value) ? value : undefined;
}

/** Bounded best-per-display-name records, sourced only from relay authority. */
export class VerifiedLeaderboard {
  private records: VerifiedLeaderboardRecord[];

  constructor(stored: unknown = []) {
    this.records = Array.isArray(stored)
      ? stored.filter(validRecord).slice(0, MAX_VERIFIED_RECORDS).map((record) => ({ ...record }))
      : [];
  }

  recordHeat(heat: VerifiedHeat): boolean {
    if (heat.rules.raceMode === 'practice' || !validHash(heat.rules.configurationHash)
      || !validHash(heat.rules.trackHash)) return false;
    const trackName = cleanName(heat.trackName, 80) || 'Shared track';
    const pilots = new Map(heat.pilots.map((pilot) => [pilot.id, cleanName(pilot.name, 24)]));
    const recordedAt = new Date(heat.finishedAtMs).toISOString();
    let changed = false;
    for (const standing of heat.standings) {
      if (!standing.finished || standing.dnf) continue;
      const pilotName = pilots.get(standing.pilotId);
      const metricMs = metricFor(heat.rules, standing);
      if (!pilotName || !finiteTime(metricMs)) continue;
      const data: Omit<VerifiedLeaderboardRecord, 'id'> = {
        configurationHash: heat.rules.configurationHash,
        trackHash: heat.rules.trackHash,
        trackName,
        aircraft: heat.rules.aircraft,
        raceMode: heat.rules.raceMode as VerifiedRaceMode,
        laps: heat.rules.laps,
        pilotName,
        recordedAt,
        metricMs,
        raceTimeMs: finiteTime(standing.raceTimeMs) ? standing.raceTimeMs : null,
        bestLapMs: finiteTime(standing.bestLapMs) ? standing.bestLapMs : null,
        bestThreeMs: finiteTime(standing.bestThreeMs) ? standing.bestThreeMs : null,
      };
      const existing = this.records.find((record) => record.configurationHash === data.configurationHash
        && record.pilotName.toLocaleLowerCase() === pilotName.toLocaleLowerCase());
      if (existing && existing.metricMs <= metricMs) continue;
      if (existing) this.records = this.records.filter((record) => record !== existing);
      this.records.push({ id: recordId(data), ...data });
      changed = true;
    }
    if (changed) {
      this.records.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
      this.records = this.records.slice(0, MAX_VERIFIED_RECORDS);
    }
    return changed;
  }

  list(configurationHash: string): VerifiedLeaderboardRecord[] {
    if (!validHash(configurationHash)) return [];
    return this.records.filter((record) => record.configurationHash === configurationHash)
      .sort((a, b) => a.metricMs - b.metricMs || a.recordedAt.localeCompare(b.recordedAt))
      .slice(0, MAX_VERIFIED_RESULTS).map((record) => ({ ...record }));
  }

  snapshot(): VerifiedLeaderboardRecord[] {
    return this.records.map((record) => ({ ...record }));
  }
}
