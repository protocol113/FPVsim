import { validGhostLap, type GhostLap } from './ghost';

export const VELOCIDRONE_INPUT_TRACE_VERSION = 1 as const;

export interface VelocidroneInputTrace {
  format: 'fpvsim-velocidrone-input-trace';
  version: typeof VELOCIDRONE_INPUT_TRACE_VERSION;
  track: { id: string; name: string };
  environmentId: string;
  aircraftId: string;
  recordedAt: string;
  durationMs: number;
  startPose: {
    /** metres, North/East/Down */
    positionNed: [number, number, number];
    /** body-to-NED quaternion, w/x/y/z */
    rotationWxyz: [number, number, number, number];
  };
  channels: {
    order: ['roll', 'pitch', 'throttle', 'yaw'];
    ranges: { roll: '[-1,1]'; pitch: '[-1,1]'; throttle: '[0,1]'; yaw: '[-1,1]' };
  };
  /** time ms, roll, pitch, throttle, yaw */
  samples: Array<[number, number, number, number, number]>;
}

/** Portable stick trace for a later virtual-controller VelociDrone player. */
export function buildVelocidroneInputTrace(ghost: GhostLap, trackName: string): VelocidroneInputTrace {
  if (!validGhostLap(ghost)) throw new Error('Replay is invalid.');
  const controlled = ghost.samples.filter((sample) => sample.controls !== undefined);
  if (controlled.length < 2) throw new Error('This legacy replay does not contain pilot inputs.');
  const first = controlled[0];
  return {
    format: 'fpvsim-velocidrone-input-trace',
    version: VELOCIDRONE_INPUT_TRACE_VERSION,
    track: { id: ghost.trackId, name: trackName.trim().slice(0, 80) || 'Unnamed track' },
    environmentId: ghost.environmentId,
    aircraftId: ghost.aircraftId,
    recordedAt: ghost.createdAt,
    durationMs: ghost.lapMs,
    startPose: {
      positionNed: [...first.position],
      rotationWxyz: [...first.rotation],
    },
    channels: {
      order: ['roll', 'pitch', 'throttle', 'yaw'],
      ranges: { roll: '[-1,1]', pitch: '[-1,1]', throttle: '[0,1]', yaw: '[-1,1]' },
    },
    samples: controlled.map((sample) => [sample.tMs, ...sample.controls!]),
  };
}
