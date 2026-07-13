import type { PilotStanding, RoomPilot } from './protocol';

export type MultiplayerRaceMode = 'practice' | 'qualify' | 'time-trial' | 'race';

export interface LeaderboardRow {
  pilotId: string;
  name: string;
  rank: number;
  local: boolean;
  finished: boolean;
  dnf: boolean;
  primary: string;
  secondary: string;
}

const time = (ms: number | null): string => ms === null ? '—' : `${(ms / 1_000).toFixed(2)}s`;

export function rankStandings(
  standings: readonly PilotStanding[], mode: MultiplayerRaceMode,
): PilotStanding[] {
  return standings.map((standing) => ({ ...standing })).sort((a, b) => {
    if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
    if (mode === 'qualify') {
      const three = (a.bestThreeMs ?? Infinity) - (b.bestThreeMs ?? Infinity);
      return three || (a.bestLapMs ?? Infinity) - (b.bestLapMs ?? Infinity);
    }
    if (mode === 'practice') return (a.bestLapMs ?? Infinity) - (b.bestLapMs ?? Infinity);
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    if (a.finished) return (a.raceTimeMs ?? Infinity) - (b.raceTimeMs ?? Infinity);
    return b.lap - a.lap || b.nextCheckpoint - a.nextCheckpoint;
  });
}

export function buildLeaderboardRows(
  pilots: readonly RoomPilot[], standings: readonly PilotStanding[],
  mode: MultiplayerRaceMode, localPilotId: string,
): LeaderboardRow[] {
  const names = new Map(pilots.map((pilot) => [pilot.id, pilot.name]));
  const ranked = rankStandings(standings, mode);
  const winnerTime = mode === 'race' || mode === 'time-trial'
    ? ranked.find((standing) => standing.finished && !standing.dnf)?.raceTimeMs ?? null
    : null;
  return ranked.map((standing, index) => {
    let primary: string;
    let secondary = '';
    if (standing.dnf) primary = 'DNF';
    else if (mode === 'qualify') {
      primary = standing.bestThreeMs === null ? '3-LAP —' : `3-LAP ${time(standing.bestThreeMs)}`;
      secondary = `BEST ${time(standing.bestLapMs)}`;
    } else if (mode === 'practice') {
      primary = `BEST ${time(standing.bestLapMs)}`;
      secondary = `LAP ${standing.lap}`;
    } else if (standing.finished) {
      primary = time(standing.raceTimeMs);
      if (winnerTime !== null && index > 0 && standing.raceTimeMs !== null) {
        secondary = `+${((standing.raceTimeMs - winnerTime) / 1_000).toFixed(2)}s`;
      }
    } else {
      primary = `L${standing.lap} · G${standing.nextCheckpoint}`;
      secondary = 'RACING';
    }
    return {
      pilotId: standing.pilotId,
      name: names.get(standing.pilotId) ?? 'Pilot',
      rank: index + 1,
      local: standing.pilotId === localPilotId,
      finished: standing.finished,
      dnf: standing.dnf,
      primary,
      secondary,
    };
  });
}

/** Keep the overlay compact, but never hide the local pilot's result. */
export function visibleLeaderboardRows(rows: readonly LeaderboardRow[], limit = 8): LeaderboardRow[] {
  if (rows.length <= limit) return [...rows];
  const visible = rows.slice(0, limit);
  const local = rows.find((row) => row.local);
  if (local && !visible.some((row) => row.local)) visible[limit - 1] = local;
  return visible;
}
