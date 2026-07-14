import type { AircraftProfileId } from '../physics/aircraft-components';

export interface VerifiedRecord {
  id: string;
  configurationHash: string;
  trackHash: string;
  trackName: string;
  aircraft: AircraftProfileId;
  raceMode: 'qualify' | 'time-trial' | 'race';
  laps: number;
  pilotName: string;
  recordedAt: string;
  metricMs: number;
  raceTimeMs: number | null;
  bestLapMs: number | null;
  bestThreeMs: number | null;
}

function endpoint(): string {
  const configured = import.meta.env.VITE_COMMUNITY_URL as string | undefined;
  if (!configured) return `${location.origin}/api/leaderboard`;
  const url = new URL(configured, location.href);
  url.pathname = url.pathname.replace(/\/api\/tracks\/?$/, '/api/leaderboard');
  url.search = ''; url.hash = '';
  return url.toString().replace(/\/$/, '');
}

function finiteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86_400_000;
}

function validRecord(value: unknown, configurationHash: string): value is VerifiedRecord {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<VerifiedRecord>;
  return typeof row.id === 'string' && /^[a-f0-9]{24}$/.test(row.id)
    && row.configurationHash === configurationHash
    && typeof row.trackHash === 'string' && /^[a-f0-9]{64}$/.test(row.trackHash)
    && typeof row.trackName === 'string' && row.trackName.length > 0 && row.trackName.length <= 80
    && ['justin-5', 'multigp-pro-7', 'aer-elite-11', 'ozr-5x'].includes(row.aircraft ?? '')
    && ['qualify', 'time-trial', 'race'].includes(row.raceMode ?? '')
    && Number.isInteger(row.laps) && row.laps! >= 1 && row.laps! <= 99
    && typeof row.pilotName === 'string' && row.pilotName.length > 0 && row.pilotName.length <= 24
    && typeof row.recordedAt === 'string' && Number.isFinite(Date.parse(row.recordedAt))
    && finiteTime(row.metricMs)
    && (row.raceTimeMs === null || finiteTime(row.raceTimeMs))
    && (row.bestLapMs === null || finiteTime(row.bestLapMs))
    && (row.bestThreeMs === null || finiteTime(row.bestThreeMs));
}

export async function listVerifiedRecords(configurationHash: string): Promise<VerifiedRecord[]> {
  if (!/^[a-f0-9]{64}$/.test(configurationHash)) throw new Error('invalid race configuration');
  const url = new URL(endpoint());
  url.searchParams.set('configurationHash', configurationHash);
  const response = await fetch(url);
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
    ? (body as { error: string }).error : `leaderboard service returned ${response.status}`);
  if (!body || typeof body !== 'object' || !Array.isArray((body as { records?: unknown }).records)) {
    throw new Error('leaderboard service returned invalid data');
  }
  return (body as { records: unknown[] }).records
    .filter((record): record is VerifiedRecord => validRecord(record, configurationHash)).slice(0, 100);
}
