import { RaceTracker, type RaceDefinition, type RaceEvent } from '../race/tracker';
import type { PilotSnapshot, PilotStanding } from './protocol';

interface PilotState { tracker: RaceTracker; standing: PilotStanding }

export class HostRaceAuthority {
  private pilots = new Map<string, PilotState>();
  private startedAtMs = 0;

  constructor(private definition: RaceDefinition) {}

  begin(pilotIds: readonly string[], serverTimeMs: number): void {
    this.pilots.clear();
    this.startedAtMs = serverTimeMs;
    for (const id of pilotIds) {
      const standing: PilotStanding = {
        pilotId: id, lap: 1, nextCheckpoint: 0, finished: false, raceTimeMs: null, bestLapMs: null,
      };
      const tracker = new RaceTracker(this.definition, (event) => this.accept(standing, event));
      tracker.beginAt(Math.round(serverTimeMs * 1_000));
      this.pilots.set(id, { tracker, standing });
    }
  }

  update(pilotId: string, snapshot: PilotSnapshot): void {
    const pilot = this.pilots.get(pilotId);
    if (!pilot || snapshot.clientTimeMs < this.startedAtMs - 500) return;
    pilot.tracker.update(snapshot.position, Math.round(snapshot.clientTimeMs * 1_000), snapshot.armed);
  }

  standings(): PilotStanding[] {
    return [...this.pilots.values()].map(({ standing }) => ({ ...standing })).sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished) return (a.raceTimeMs ?? Infinity) - (b.raceTimeMs ?? Infinity);
      if (a.lap !== b.lap) return b.lap - a.lap;
      return b.nextCheckpoint - a.nextCheckpoint;
    });
  }

  private accept(standing: PilotStanding, event: RaceEvent): void {
    if ('nextCheckpoint' in event) standing.nextCheckpoint = event.nextCheckpoint;
    if ('lap' in event) standing.lap = event.lap;
    if (event.type === 'lap') {
      standing.lap = Math.min(this.definition.laps, event.lap + 1);
      standing.bestLapMs = event.bestLapUs / 1_000;
    } else if (event.type === 'finish') {
      standing.finished = true;
      standing.lap = event.laps;
      standing.raceTimeMs = event.raceUs / 1_000;
      standing.bestLapMs = event.bestLapUs / 1_000;
    }
  }
}
