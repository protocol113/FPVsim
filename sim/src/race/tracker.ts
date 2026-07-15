import type { CourseItem } from '../map/course';
import { itemAxes, localToWorld } from '../map/course-transform';
import type { AuthoredRace } from '../map/track-package';

export interface RaceCheckpoint {
  id: string;
  label: string;
  /** Three.js world-space aperture center. */
  position: [number, number, number];
  /** Horizontal heading retained for a level starting grid. */
  yaw: number;
  /** Full 3D aperture basis in Three world space. */
  right?: [number, number, number];
  up?: [number, number, number];
  forward?: [number, number, number];
  /** Accept either sign change across the aperture plane. */
  bidirectional?: boolean;
  width: number;
  height: number;
}

export interface RaceDefinition {
  name: string;
  laps: number;
  checkpoints: RaceCheckpoint[];
}

export interface GateAccuracy {
  /** Signed aperture offsets normalized so ±1 is the corresponding edge. */
  lateral: number;
  vertical: number;
  radial: number;
}

export type RaceEvent =
  | { type: 'start'; atUs: number; lap: 1; nextCheckpoint: number }
  | { type: 'tone'; atUs: number; lap: 1; nextCheckpoint: 0 }
  | { type: 'holeshot'; atUs: number; lap: 1; reactionUs: number; nextCheckpoint: number }
  | { type: 'checkpoint'; atUs: number; lap: number; checkpoint: number; splitUs: number; nextCheckpoint: number; accuracy: GateAccuracy }
  | { type: 'lap'; atUs: number; lap: number; lapUs: number; raceUs: number; bestLapUs: number; nextCheckpoint: number }
  | { type: 'finish'; atUs: number; laps: number; raceUs: number; bestLapUs: number };

function checkpointAxes(checkpoint: RaceCheckpoint): {
  right: [number, number, number]; up: [number, number, number]; forward: [number, number, number];
} {
  const sin = Math.sin(checkpoint.yaw), cos = Math.cos(checkpoint.yaw);
  return {
    right: checkpoint.right ?? [cos, 0, -sin],
    up: checkpoint.up ?? [0, 1, 0],
    forward: checkpoint.forward ?? [-sin, 0, -cos],
  };
}

function checkpointFromItem(item: CourseItem, index: number): RaceCheckpoint | null {
  if (item.type !== 'gate' && item.type !== 'arch') return null;
  // Explicit authored aperture (e.g. imported flag gates whose crossing zone
  // sits beside the pole) overrides every collider-derived heuristic below.
  if (item.aperture) {
    const axes = itemAxes(item);
    return {
      id: item.id ?? `item-${index}`,
      label: item.type === 'arch' ? 'start / finish' : `gate ${index}`,
      position: localToWorld(item, item.aperture.center),
      yaw: Math.atan2(-axes.forward[0], -axes.forward[2]),
      ...axes,
      bidirectional: item.bidirectional,
      width: item.aperture.width,
      height: item.aperture.height,
    };
  }
  let centerY: number;
  let height: number;
  if (item.type === 'gate') {
    centerY = item.colliders
      .filter((collider) => collider.kind === 'box')
      .reduce((best, collider) => collider.size[1] > best.size[1] ? collider : best).center[1];
    height = item.size;
  } else {
    const tower = item.colliders.find((collider) => collider.kind === 'box' && collider.center[0] !== 0);
    height = tower?.kind === 'box' ? tower.size[1] : item.size * 0.72;
    centerY = height / 2;
  }
  const axes = itemAxes(item);
  const position = localToWorld(item, [0, centerY, 0]);
  return {
    id: item.id ?? `item-${index}`,
    label: item.type === 'arch' ? 'start / finish' : `gate ${index}`,
    position,
    yaw: Math.atan2(-axes.forward[0], -axes.forward[2]),
    ...axes,
    bidirectional: item.bidirectional,
    width: item.size,
    height,
  };
}

export function definitionFromAuthoredRace(
  course: readonly CourseItem[], race: AuthoredRace, name = 'Race',
): RaceDefinition | null {
  const byId = new Map(course.map((item, index) => [item.id, { item, index }]));
  const checkpoints = race.checkpointIds.map((id) => {
    const entry = byId.get(id);
    return entry ? checkpointFromItem(entry.item, entry.index) : null;
  });
  return checkpoints.every((checkpoint): checkpoint is RaceCheckpoint => checkpoint !== null)
    ? { name, laps: race.laps, checkpoints }
    : null;
}

export interface RaceStartPose {
  position: [number, number, number];
  yaw: number;
}

/** World-space line-abreast starts, centered behind the start/finish plane. */
export function deriveStartGridPoses(definition: RaceDefinition, grid: AuthoredRace['startGrid']): RaceStartPose[] {
  const start = definition.checkpoints[0];
  const sin = Math.sin(start.yaw);
  const cos = Math.cos(start.yaw);
  return Array.from({ length: grid.slots }, (_, index) => {
    const lateral = (index - (grid.slots - 1) / 2) * grid.spacingM;
    return {
      position: [
        start.position[0] + cos * lateral + sin * grid.setbackM,
        start.position[1] - start.height / 2 + 0.05,
        start.position[2] - sin * lateral + cos * grid.setbackM,
      ],
      yaw: start.yaw,
    };
  });
}

/**
 * Conservative automatic route for legacy/editor tracks without authored race
 * metadata: first arch is start/finish, following gates are the lap, and a
 * second arch begins another circuit rather than silently joining both.
 * Derived snap-structure gates (ids `snap_…`) never join automatically —
 * their append order is arbitrary; racing them requires an authored route.
 */
export function deriveRaceDefinition(course: readonly CourseItem[], name = 'Race'): RaceDefinition | null {
  const start = course.findIndex((item) => item.type === 'arch');
  if (start < 0) return null;
  const checkpoints: RaceCheckpoint[] = [];
  const startCheckpoint = checkpointFromItem(course[start], start);
  if (startCheckpoint) checkpoints.push(startCheckpoint);
  for (let i = start + 1; i < course.length; i++) {
    if (course[i].type === 'arch') break;
    if (course[i].id?.startsWith('snap_')) continue;
    const checkpoint = checkpointFromItem(course[i], i);
    if (checkpoint) checkpoints.push(checkpoint);
  }
  return checkpoints.length >= 2 ? { name, laps: 3, checkpoints } : null;
}

export class RaceTracker {
  private previous = new Float64Array(3);
  private previousUs = 0;
  private hasPrevious = false;
  private running = false;
  private finished = false;
  private nextCheckpoint = 0;
  private lap = 0;
  private raceStartUs = 0;
  private lapStartUs = 0;
  private bestLapUs = Number.POSITIVE_INFINITY;
  private awaitingStartLine = false;

  constructor(private definition: RaceDefinition | null, private readonly emit: (event: RaceEvent) => void) {}

  setDefinition(definition: RaceDefinition | null): void {
    this.definition = definition;
    this.reset();
  }

  /** Begin a standing-start session at an authoritative start tone. */
  beginAt(atUs: number): void {
    if (!this.definition || this.definition.checkpoints.length < 2) return;
    this.running = true;
    this.finished = false;
    this.awaitingStartLine = true;
    this.nextCheckpoint = 0;
    this.lap = 1;
    this.raceStartUs = atUs;
    this.lapStartUs = 0;
    this.bestLapUs = Number.POSITIVE_INFINITY;
    this.emit({ type: 'tone', atUs, lap: 1, nextCheckpoint: 0 });
  }

  stop(): void { this.finished = true; }

  reset(): void {
    this.hasPrevious = false;
    this.running = false;
    this.finished = false;
    this.nextCheckpoint = 0;
    this.lap = 0;
    this.raceStartUs = 0;
    this.lapStartUs = 0;
    this.bestLapUs = Number.POSITIVE_INFINITY;
    this.awaitingStartLine = false;
  }

  /** Called at physics rate with NED position and deterministic virtual time. */
  update(positionNed: ArrayLike<number>, virtualUs: number, armed: boolean): void {
    const current = [positionNed[1], -positionNed[2], -positionNed[0]] as const;
    if (!armed || !this.definition || this.finished) {
      if (!armed && (this.running || this.finished)) this.reset();
      this.setPrevious(current, virtualUs);
      return;
    }
    if (!this.hasPrevious || virtualUs <= this.previousUs) {
      this.setPrevious(current, virtualUs);
      return;
    }

    const checkpoint = this.definition.checkpoints[this.nextCheckpoint];
    const crossing = this.crossing(checkpoint, this.previous, current);
    if (crossing !== null) {
      const atUs = Math.round(this.previousUs + (virtualUs - this.previousUs) * crossing.fraction);
      this.acceptCrossing(atUs, crossing.accuracy);
    }
    this.setPrevious(current, virtualUs);
  }

  private acceptCrossing(atUs: number, accuracy: GateAccuracy): void {
    const definition = this.definition!;
    if (!this.running) {
      this.running = true;
      this.lap = 1;
      this.raceStartUs = this.lapStartUs = atUs;
      this.nextCheckpoint = definition.checkpoints.length === 1 ? 0 : 1;
      this.emit({ type: 'start', atUs, lap: 1, nextCheckpoint: this.nextCheckpoint });
      return;
    }

    if (this.awaitingStartLine && this.nextCheckpoint === 0) {
      this.awaitingStartLine = false;
      this.lapStartUs = atUs;
      this.nextCheckpoint = 1;
      this.emit({
        type: 'holeshot', atUs, lap: 1, reactionUs: atUs - this.raceStartUs,
        nextCheckpoint: this.nextCheckpoint,
      });
      return;
    }

    if (this.nextCheckpoint !== 0) {
      const crossed = this.nextCheckpoint;
      this.nextCheckpoint = crossed + 1 < definition.checkpoints.length ? crossed + 1 : 0;
      this.emit({
        type: 'checkpoint', atUs, lap: this.lap, checkpoint: crossed,
        splitUs: atUs - this.lapStartUs, nextCheckpoint: this.nextCheckpoint, accuracy,
      });
      return;
    }

    const lapUs = atUs - this.lapStartUs;
    this.bestLapUs = Math.min(this.bestLapUs, lapUs);
    const completedLap = this.lap;
    const raceUs = atUs - this.raceStartUs;
    this.nextCheckpoint = definition.checkpoints.length === 1 ? 0 : 1;
    this.emit({
      type: 'lap', atUs, lap: completedLap, lapUs, raceUs,
      bestLapUs: this.bestLapUs, nextCheckpoint: this.nextCheckpoint,
    });
    if (completedLap >= definition.laps) {
      this.finished = true;
      this.emit({ type: 'finish', atUs, laps: completedLap, raceUs, bestLapUs: this.bestLapUs });
    } else {
      this.lap++;
      this.lapStartUs = atUs;
    }
  }

  private crossing(checkpoint: RaceCheckpoint, from: ArrayLike<number>, to: ArrayLike<number>): {
    fraction: number; accuracy: GateAccuracy;
  } | null {
    const axes = checkpointAxes(checkpoint);
    const relative = (point: ArrayLike<number>, axis: ArrayLike<number>): number =>
      (point[0] - checkpoint.position[0]) * axis[0]
      + (point[1] - checkpoint.position[1]) * axis[1]
      + (point[2] - checkpoint.position[2]) * axis[2];
    const d0 = relative(from, axes.forward);
    const d1 = relative(to, axes.forward);
    const forwardCrossing = d0 <= 0 && d1 > 0;
    const reverseCrossing = d0 >= 0 && d1 < 0;
    if (!forwardCrossing && !(checkpoint.bidirectional && reverseCrossing)) return null;
    const fraction = -d0 / (d1 - d0);
    const x = from[0] + (to[0] - from[0]) * fraction - checkpoint.position[0];
    const y = from[1] + (to[1] - from[1]) * fraction - checkpoint.position[1];
    const z = from[2] + (to[2] - from[2]) * fraction - checkpoint.position[2];
    const lateral = x * axes.right[0] + y * axes.right[1] + z * axes.right[2];
    const vertical = x * axes.up[0] + y * axes.up[1] + z * axes.up[2];
    const normalizedLateral = lateral / (checkpoint.width / 2);
    const normalizedVertical = vertical / (checkpoint.height / 2);
    return Math.abs(normalizedLateral) <= 1 && Math.abs(normalizedVertical) <= 1
      ? {
        fraction,
        accuracy: {
          lateral: normalizedLateral,
          vertical: normalizedVertical,
          radial: Math.hypot(normalizedLateral, normalizedVertical),
        },
      } : null;
  }

  private setPrevious(position: ArrayLike<number>, virtualUs: number): void {
    this.previous[0] = position[0]; this.previous[1] = position[1]; this.previous[2] = position[2];
    this.previousUs = virtualUs;
    this.hasPrevious = true;
  }
}

/** Signed gate-plane progress: negative behind, positive past forward. */
export function checkpointProgressNed(positionNed: ArrayLike<number>, checkpoint: RaceCheckpoint): number {
  const forward = checkpointAxes(checkpoint).forward;
  const worldX = positionNed[1];
  const worldY = -positionNed[2];
  const worldZ = -positionNed[0];
  return (worldX - checkpoint.position[0]) * forward[0]
    + (worldY - checkpoint.position[1]) * forward[1]
    + (worldZ - checkpoint.position[2]) * forward[2];
}
