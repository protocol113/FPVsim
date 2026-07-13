import { QUALIFYING_DURATION_US, type RaceMode } from '../race/results';
import { checkpointProgressNed, RaceTracker, type RaceDefinition, type RaceEvent } from '../race/tracker';
import type { PilotSnapshot, PilotStanding } from './protocol';
import { rankStandings } from './leaderboard';

interface PilotState {
  tracker: RaceTracker;
  standing: PilotStanding;
  seenArmed: boolean;
  lapsMs: number[];
  expectedStartNed: readonly [number, number, number] | null;
  verifiedGridAtMs: number | null;
}

const GRID_CHECK_WINDOW_MS = 2_000;
const GRID_VERIFICATION_FRESH_MS = 500;

/** Host-derived timing for every multiplayer session mode. */
export class HostRaceAuthority {
  private pilots = new Map<string, PilotState>();
  private startedAtMs = 0;
  private readonly timedDefinition: RaceDefinition;

  constructor(private definition: RaceDefinition, private readonly mode: RaceMode = 'race') {
    this.timedDefinition = mode === 'practice' || mode === 'qualifying'
      ? { ...definition, laps: 9_999, checkpoints: definition.checkpoints }
      : definition;
  }

  begin(
    pilotIds: readonly string[], serverTimeMs: number,
    startPositionsNed: readonly (readonly [number, number, number])[] = [],
  ): void {
    this.pilots.clear();
    this.startedAtMs = serverTimeMs;
    const standingStart = this.mode === 'race' || this.mode === 'time-trial';
    for (const id of pilotIds) {
      const standing: PilotStanding = {
        pilotId: id, lap: 1, nextCheckpoint: 0, finished: false, dnf: false,
        raceTimeMs: null, bestLapMs: null, bestThreeMs: null,
      };
      const state: PilotState = {
        standing, seenArmed: false, lapsMs: [], expectedStartNed: startPositionsNed[this.pilots.size] ?? null,
        verifiedGridAtMs: null,
        tracker: new RaceTracker(this.timedDefinition, (event) => this.accept(standing, event)),
      };
      if (standingStart) state.tracker.beginAt(Math.round(serverTimeMs * 1_000));
      this.pilots.set(id, state);
    }
  }

  update(pilotId: string, snapshot: PilotSnapshot, receivedAtMs = snapshot.clientTimeMs): void {
    const pilot = this.pilots.get(pilotId);
    if (!pilot || snapshot.clientTimeMs < this.startedAtMs - 15_000) return;
    const standingStart = this.mode === 'race' || this.mode === 'time-trial';
    if (snapshot.clientTimeMs < this.startedAtMs) {
      if (standingStart && snapshot.clientTimeMs >= this.startedAtMs - GRID_CHECK_WINDOW_MS) {
        if (pilot.expectedStartNed) {
          const distance = Math.hypot(
            snapshot.position[0] - pilot.expectedStartNed[0],
            snapshot.position[1] - pilot.expectedStartNed[1],
            snapshot.position[2] - pilot.expectedStartNed[2],
          );
          if (distance > 3) {
            pilot.standing.dnf = true;
            pilot.tracker.stop();
            return;
          }
          if (receivedAtMs <= this.startedAtMs) pilot.verifiedGridAtMs = snapshot.clientTimeMs;
        }
        if (checkpointProgressNed(snapshot.position, this.definition.checkpoints[0]) > 0.08) {
          pilot.standing.dnf = true;
          pilot.tracker.stop();
          return;
        }
        // Seed the exact swept-aperture tracker so a line crossing between the
        // final pre-GO and first post-GO packet retains its interpolated time.
        pilot.tracker.update(snapshot.position, Math.round(snapshot.clientTimeMs * 1_000), true);
      }
      return;
    }
    if (standingStart && pilot.expectedStartNed
      && (pilot.verifiedGridAtMs === null
        || this.startedAtMs - pilot.verifiedGridAtMs > GRID_VERIFICATION_FRESH_MS)) {
      pilot.standing.dnf = true;
      pilot.tracker.stop();
      return;
    }
    if (this.mode === 'qualifying'
      && snapshot.clientTimeMs >= this.startedAtMs + QUALIFYING_DURATION_US / 1_000) {
      pilot.standing.finished = true;
      pilot.tracker.stop();
      return;
    }
    if (snapshot.armed) pilot.seenArmed = true;
    if (standingStart && snapshot.crashed) {
      pilot.standing.dnf = true;
      pilot.tracker.stop();
      return;
    }
    if (standingStart && !snapshot.armed
      && (pilot.seenArmed || snapshot.clientTimeMs > this.startedAtMs + 1_000)) {
      pilot.standing.dnf = true;
      pilot.tracker.stop();
      return;
    }
    if (pilot.standing.dnf || pilot.standing.finished) return;
    pilot.tracker.update(snapshot.position, Math.round(snapshot.clientTimeMs * 1_000), snapshot.armed);
  }

  retainPilots(pilotIds: readonly string[]): void {
    const present = new Set(pilotIds);
    for (const [id, pilot] of this.pilots) {
      if (!present.has(id) && !pilot.standing.finished) {
        pilot.standing.dnf = true;
        pilot.tracker.stop();
      }
    }
  }

  standings(): PilotStanding[] {
    const mode = this.mode === 'qualifying' ? 'qualify' : this.mode;
    return rankStandings([...this.pilots.values()].map(({ standing }) => standing), mode);
  }

  private accept(standing: PilotStanding, event: RaceEvent): void {
    if ('nextCheckpoint' in event) standing.nextCheckpoint = event.nextCheckpoint;
    if ('lap' in event) standing.lap = event.lap;
    if (event.type === 'lap') {
      const state = this.pilots.get(standing.pilotId);
      if (state) {
        state.lapsMs.push(event.lapUs / 1_000);
        const last = state.lapsMs.slice(-3);
        if (last.length === 3) {
          const total = last[0] + last[1] + last[2];
          standing.bestThreeMs = Math.min(standing.bestThreeMs ?? Infinity, total);
        }
      }
      standing.lap = Math.min(this.timedDefinition.laps, event.lap + 1);
      standing.bestLapMs = event.bestLapUs / 1_000;
    } else if (event.type === 'finish') {
      standing.finished = true;
      standing.lap = event.laps;
      standing.raceTimeMs = event.raceUs / 1_000;
      standing.bestLapMs = event.bestLapUs / 1_000;
    } else if (event.type === 'holeshot' && event.reactionUs < 0) {
      const state = this.pilots.get(standing.pilotId);
      standing.dnf = true;
      state?.tracker.stop();
    }
  }
}
