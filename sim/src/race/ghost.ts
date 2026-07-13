export type GhostVec3 = readonly [number, number, number];
export type GhostQuat = readonly [number, number, number, number];
/** Normalized roll, pitch, throttle, yaw pilot inputs. */
export type GhostControls = readonly [number, number, number, number];

export interface GhostSample {
  tMs: number;
  position: GhostVec3;
  rotation: GhostQuat;
  /** Optional for transparent playback of legacy pose-only ghosts. */
  controls?: GhostControls;
}

export interface GhostLap {
  version: 1;
  trackId: string;
  environmentId: string;
  aircraftId: string;
  lapMs: number;
  createdAt: string;
  samples: GhostSample[];
}

export interface GhostLinePoint {
  attemptIndex: number;
  referenceIndex: number;
  /** Attempt time minus PB time at the closest same-progress position. */
  deltaMs: number;
  distanceM: number;
}

export const MAX_GHOST_SAMPLES = 6_000;
export const MAX_SAVED_GHOSTS = 16;
export const MAX_GHOSTS_PER_ENVIRONMENT = 6;
export const MAX_LIBRARY_SAMPLES = 24_000;
export const GHOST_LIBRARY_KEY = 'fpvsim-ghost-library-v1';

const finiteTuple = (value: unknown, size: number, magnitude: number): value is number[] =>
  Array.isArray(value) && value.length === size
  && value.every((entry) => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= magnitude);

export function validGhostLap(value: unknown): value is GhostLap {
  if (!value || typeof value !== 'object') return false;
  const ghost = value as Partial<GhostLap>;
  if (ghost.version !== 1 || typeof ghost.trackId !== 'string' || ghost.trackId.length > 80
    || typeof ghost.environmentId !== 'string' || ghost.environmentId.length < 1 || ghost.environmentId.length > 1_000
    || typeof ghost.aircraftId !== 'string' || ghost.aircraftId.length > 40
    || typeof ghost.lapMs !== 'number' || !Number.isFinite(ghost.lapMs) || ghost.lapMs <= 0 || ghost.lapMs > 600_000
    || typeof ghost.createdAt !== 'string' || !Number.isFinite(Date.parse(ghost.createdAt))
    || !Array.isArray(ghost.samples) || ghost.samples.length < 2 || ghost.samples.length > MAX_GHOST_SAMPLES) return false;
  let previous = -1;
  return ghost.samples.every((sample) => {
    const valid = sample && typeof sample === 'object' && typeof sample.tMs === 'number'
      && Number.isFinite(sample.tMs) && sample.tMs >= previous && sample.tMs <= ghost.lapMs! + 100
      && finiteTuple(sample.position, 3, 100_000) && finiteTuple(sample.rotation, 4, 1.001)
      && (sample.controls === undefined || (finiteTuple(sample.controls, 4, 1.001)
        && sample.controls[2] >= 0));
    previous = sample.tMs;
    return valid;
  });
}

export class GhostRecorder {
  private startMs = 0;
  private samples: GhostSample[] = [];
  private recording = false;

  start(atMs: number): void {
    this.startMs = atMs;
    this.samples = [];
    this.recording = true;
  }

  push(atMs: number, position: ArrayLike<number>, rotation: ArrayLike<number>, controls?: ArrayLike<number>): void {
    if (!this.recording || this.samples.length >= MAX_GHOST_SAMPLES) return;
    const tMs = Math.max(0, atMs - this.startMs);
    if (this.samples.length && tMs - this.samples[this.samples.length - 1].tMs < 25) return;
    this.samples.push({
      tMs: Math.round(tMs),
      position: [position[0], position[1], position[2]],
      rotation: [rotation[0], rotation[1], rotation[2], rotation[3]],
      controls: controls ? [controls[0], controls[1], controls[2], controls[3]] : undefined,
    });
  }

  finish(atMs: number, trackId: string, environmentId: string, aircraftId: string): GhostLap | null {
    this.recording = false;
    const lapMs = Math.round(atMs - this.startMs);
    if (lapMs <= 0 || this.samples.length < 2) return null;
    return {
      version: 1, trackId, environmentId, aircraftId, lapMs, createdAt: new Date().toISOString(),
      samples: this.samples.map((sample) => ({
        ...sample, position: [...sample.position], rotation: [...sample.rotation],
        controls: sample.controls ? [...sample.controls] : undefined,
      })),
    };
  }
}

function slerp(a: GhostQuat, inputB: GhostQuat, t: number): GhostQuat {
  let b = inputB;
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (dot < 0) { b = [-b[0], -b[1], -b[2], -b[3]]; dot = -dot; }
  if (dot > 0.9995) {
    const q = a.map((value, i) => value + (b[i] - value) * t);
    const norm = Math.hypot(...q) || 1;
    return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
  }
  const theta = Math.acos(Math.min(1, dot));
  const sin = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sin, wb = Math.sin(t * theta) / sin;
  return [a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb, a[2] * wa + b[2] * wb, a[3] * wa + b[3] * wb];
}

export function sampleGhost(ghost: GhostLap, elapsedMs: number): GhostSample | null {
  if (!validGhostLap(ghost) || elapsedMs < 0 || elapsedMs > ghost.lapMs) return null;
  let low = 0, high = ghost.samples.length - 1;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (ghost.samples[middle].tMs <= elapsedMs) low = middle; else high = middle;
  }
  const a = ghost.samples[low], b = ghost.samples[Math.min(low + 1, ghost.samples.length - 1)];
  const t = b.tMs > a.tMs ? Math.max(0, Math.min(1, (elapsedMs - a.tMs) / (b.tMs - a.tMs))) : 0;
  return {
    tMs: elapsedMs,
    position: [
      a.position[0] + (b.position[0] - a.position[0]) * t,
      a.position[1] + (b.position[1] - a.position[1]) * t,
      a.position[2] + (b.position[2] - a.position[2]) * t,
    ],
    rotation: slerp(a.rotation, b.rotation, t),
    controls: a.controls && b.controls ? [
      a.controls[0] + (b.controls[0] - a.controls[0]) * t,
      a.controls[1] + (b.controls[1] - a.controls[1]) * t,
      a.controls[2] + (b.controls[2] - a.controls[2]) * t,
      a.controls[3] + (b.controls[3] - a.controls[3]) * t,
    ] : a.controls ?? b.controls,
  };
}

/** Spatially align an attempt to a PB without jumping branches at crossovers. */
export function compareGhostLines(reference: GhostLap, attempt: GhostLap): GhostLinePoint[] {
  if (!validGhostLap(reference) || !validGhostLap(attempt)) return [];
  const window = Math.max(16, Math.ceil(reference.samples.length * 0.12));
  let previousReference = 0;
  return attempt.samples.map((sample, attemptIndex) => {
    const expected = Math.round(attemptIndex / Math.max(1, attempt.samples.length - 1)
      * (reference.samples.length - 1));
    const start = Math.max(previousReference, expected - window);
    const end = Math.max(start, Math.min(reference.samples.length - 1, expected + window));
    let bestIndex = start, bestDistanceSquared = Infinity;
    for (let index = start; index <= end; index++) {
      const candidate = reference.samples[index].position;
      const dn = sample.position[0] - candidate[0];
      const de = sample.position[1] - candidate[1];
      const dd = sample.position[2] - candidate[2];
      const distanceSquared = dn * dn + de * de + dd * dd;
      if (distanceSquared < bestDistanceSquared) {
        bestDistanceSquared = distanceSquared; bestIndex = index;
      }
    }
    previousReference = bestIndex;
    return {
      attemptIndex, referenceIndex: bestIndex,
      deltaMs: sample.tMs - reference.samples[bestIndex].tMs,
      distanceM: Math.sqrt(bestDistanceSquared),
    };
  });
}

export function loadGhosts(storage: Pick<Storage, 'getItem'> = localStorage): GhostLap[] {
  try {
    const raw = JSON.parse(storage.getItem(GHOST_LIBRARY_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry): GhostLap[] => {
      if (validGhostLap(entry)) return [entry];
      if (!entry || typeof entry !== 'object' || entry.v !== 1 || !Array.isArray(entry.s)) return [];
      const ghost: GhostLap = {
        version: 1, trackId: entry.t, environmentId: entry.e, aircraftId: entry.a, lapMs: entry.l,
        createdAt: entry.c,
        samples: entry.s.map((sample: unknown) => Array.isArray(sample) && (sample.length === 8 || sample.length === 12) ? ({
          tMs: sample[0], position: [sample[1], sample[2], sample[3]],
          rotation: [sample[4], sample[5], sample[6], sample[7]],
          controls: sample.length === 12 ? [sample[8], sample[9], sample[10], sample[11]] : undefined,
        }) : null).filter((sample: GhostSample | null): sample is GhostSample => sample !== null),
      };
      return validGhostLap(ghost) ? [ghost] : [];
    }).slice(0, MAX_SAVED_GHOSTS);
  } catch { return []; }
}

function compactGhosts(ghosts: readonly GhostLap[]): unknown[] {
  return ghosts.map((entry) => ({
    v: 1, t: entry.trackId, e: entry.environmentId, a: entry.aircraftId, l: entry.lapMs, c: entry.createdAt,
    s: entry.samples.map((sample) => [
      sample.tMs,
      ...sample.position.map((value) => Math.round(value * 1_000) / 1_000),
      ...sample.rotation.map((value) => Math.round(value * 100_000) / 100_000),
      ...(sample.controls?.map((value) => Math.round(value * 1_000) / 1_000) ?? []),
    ]),
  }));
}

function persistGhosts(
  ghosts: readonly GhostLap[], storage: Pick<Storage, 'getItem' | 'setItem'>,
): GhostLap[] {
  const current = loadGhosts(storage);
  try { storage.setItem(GHOST_LIBRARY_KEY, JSON.stringify(compactGhosts(ghosts))); return [...ghosts]; }
  catch { return current; }
}

const environmentKey = (ghost: GhostLap): string => `${ghost.environmentId}\u0000${ghost.aircraftId}`;
const replayKey = (ghost: GhostLap): string => `${environmentKey(ghost)}\u0000${ghost.createdAt}\u0000${ghost.lapMs}`;

/** Compatible attempts, newest first. The fastest is selected separately. */
export function compatibleGhosts(
  ghosts: readonly GhostLap[], environmentId: string, aircraftId: string,
): GhostLap[] {
  return ghosts.filter((ghost) => ghost.environmentId === environmentId && ghost.aircraftId === aircraftId)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Retain fastest-per-environment first, then newest attempts. Both count and
 * total samples are bounded so localStorage failure is not the pruning policy.
 */
export function retainGhostLibrary(ghosts: readonly GhostLap[]): GhostLap[] {
  const valid = ghosts.filter(validGhostLap);
  const groups = new Map<string, GhostLap[]>();
  for (const ghost of valid) {
    const group = groups.get(environmentKey(ghost)) ?? [];
    if (!group.some((entry) => replayKey(entry) === replayKey(ghost))) group.push(ghost);
    groups.set(environmentKey(ghost), group);
  }
  const fastest: GhostLap[] = [];
  const recent: GhostLap[] = [];
  for (const group of groups.values()) {
    const best = [...group].sort((a, b) => a.lapMs - b.lapMs)[0];
    fastest.push(best);
    recent.push(...group.filter((ghost) => ghost !== best)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, MAX_GHOSTS_PER_ENVIRONMENT - 1));
  }
  fastest.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  recent.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const retained: GhostLap[] = [];
  let samples = 0;
  for (const ghost of [...fastest, ...recent]) {
    if (retained.length >= MAX_SAVED_GHOSTS || samples + ghost.samples.length > MAX_LIBRARY_SAMPLES) continue;
    retained.push(ghost); samples += ghost.samples.length;
  }
  return retained;
}

export function storeGhostLap(
  ghost: GhostLap, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): GhostLap[] {
  if (!validGhostLap(ghost)) return loadGhosts(storage);
  return persistGhosts(retainGhostLibrary([ghost, ...loadGhosts(storage)]), storage);
}

export function removeGhostLap(
  ghost: GhostLap, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): GhostLap[] {
  return persistGhosts(loadGhosts(storage).filter((entry) => replayKey(entry) !== replayKey(ghost)), storage);
}

export function storeBestGhost(
  ghost: GhostLap, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): GhostLap[] {
  if (!validGhostLap(ghost)) return loadGhosts(storage);
  const current = loadGhosts(storage);
  const existing = current.find((entry) => entry.environmentId === ghost.environmentId && entry.aircraftId === ghost.aircraftId);
  if (existing && existing.lapMs <= ghost.lapMs) return current;
  const next = [ghost, ...current.filter((entry) => entry.environmentId !== ghost.environmentId || entry.aircraftId !== ghost.aircraftId)]
    .slice(0, MAX_SAVED_GHOSTS);
  return persistGhosts(next, storage);
}

export function bestGhost(ghosts: readonly GhostLap[], environmentId: string, aircraftId: string): GhostLap | null {
  return ghosts.filter((ghost) => ghost.environmentId === environmentId && ghost.aircraftId === aircraftId)
    .sort((a, b) => a.lapMs - b.lapMs)[0] ?? null;
}
