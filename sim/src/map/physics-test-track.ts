import { arch, flag, gate, pylon, wall, type CourseItem } from './course';
import type { AuthoredRace } from './track-package';

export const PHYSICS_TEST_TRACK_ID = 'physics-proving-ground-v1';
export const PHYSICS_TEST_TRACK_NAME = 'Physics Proving Ground';

export interface PhysicsTestSector {
  id: string;
  label: string;
  /** Ordered race checkpoint index that completes this sector. */
  endCheckpoint: number;
  focus: string;
}

export const PHYSICS_TEST_SECTORS: readonly PhysicsTestSector[] = [
  { id: 'slalom', label: 'FLAG SLALOM', endCheckpoint: 2, focus: 'yaw authority, carry and lateral drag' },
  { id: 'corkscrew', label: 'CORKSCREW', endCheckpoint: 5, focus: 'coupled rotation, thrust and altitude retention' },
  { id: 'ladder-down', label: 'LADDER DOWN', endCheckpoint: 8, focus: 'descent acceleration and propwash onset' },
  { id: 'ladder-up', label: 'LADDER UP', endCheckpoint: 11, focus: 'recovery, powertrain response and momentum' },
  { id: 'dive', label: 'DIVE', endCheckpoint: 14, focus: 'drag, terminal acceleration and recovery timing' },
  { id: 'hairpin', label: 'HAIRPIN', endCheckpoint: 17, focus: 'braking, reversal and corner exit' },
  { id: 'reverse-dive', label: 'REVERSE DIVE', endCheckpoint: 21, focus: 'vertical thrust, pitch coupling and recovery' },
];

const radians = (degrees: number): number => degrees * Math.PI / 180;
const degrees = (radiansValue: number): number => radiansValue * 180 / Math.PI;

function headingDegrees(from: readonly [number, number], to: readonly [number, number]): number {
  return degrees(Math.atan2(-(to[0] - from[0]), -(to[1] - from[1])));
}

function identify<T extends CourseItem>(item: T, id: string): T {
  item.id = id;
  return item;
}

function elevatedGate(
  id: string, x: number, z: number, yawDegrees: number, centerHeight: number, aperture = 3.2,
): CourseItem {
  const center = Math.max(2.2, aperture / 2 + 0.5);
  const item = gate(x, z, yawDegrees, aperture, center);
  item.position[1] = centerHeight - center;
  item.id = id;
  item.assetId = centerHeight > 3.5 ? 'raised-gate' : 'gate-large';
  return item;
}

/** Gate whose local flight axis pitches up/down while its aperture stays at the requested world point. */
function pitchedGate(
  id: string, x: number, z: number, yawDegrees: number, pitchDegrees: number,
  centerHeight: number, aperture = 3.2,
): CourseItem {
  const localCenter = Math.max(2.2, aperture / 2 + 0.5);
  const item = gate(x, z, yawDegrees, aperture, localCenter);
  const yaw = radians(yawDegrees);
  const pitch = radians(pitchDegrees);
  const sx = Math.sin(pitch / 2), cx = Math.cos(pitch / 2);
  const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
  item.rotation = [cy * sx, sy * cx, -sy * sx, cy * cx];
  const horizontalOffset = localCenter * Math.sin(pitch);
  item.position = [
    x - Math.sin(yaw) * horizontalOffset,
    centerHeight - localCenter * Math.cos(pitch),
    z - Math.cos(yaw) * horizontalOffset,
  ];
  item.id = id;
  item.assetId = 'dive-gate';
  return item;
}

interface GatePoint {
  id: string;
  x: number;
  z: number;
  height: number;
  /** Explicit entry direction for obstacles whose route intentionally doubles back. */
  yaw?: number;
  pitch?: number;
}

const START: readonly [number, number] = [0, 14];
const GATES: readonly GatePoint[] = [
  { id: 'physics_gate_01', x: 0, z: -8, height: 2.3 },
  { id: 'physics_gate_02', x: 0, z: -50, height: 2.3 },

  // Three adjacent gates. The first two share an entry side, forcing an
  // over-the-top corkscrew to re-enter gate 04. Gate 05 faces the opposite way
  // so the pilot finishes with the requested 180 rather than a third screw.
  { id: 'physics_gate_03', x: 12, z: -62, height: 2.6, yaw: 0 },
  { id: 'physics_gate_04', x: 17, z: -62, height: 2.6, yaw: 0 },
  { id: 'physics_gate_05', x: 22, z: -62, height: 2.6, yaw: 180 },

  // True ladders: three apertures share one horizontal position and entry side.
  // The pilot must spiral around the stack while changing elevation to re-enter
  // each successive gate from the common front side.
  { id: 'physics_gate_06', x: 38, z: -46, height: 9.6, yaw: 180 },
  { id: 'physics_gate_07', x: 38, z: -46, height: 6.0, yaw: 180 },
  { id: 'physics_gate_08', x: 38, z: -46, height: 2.4, yaw: 180 },
  { id: 'physics_gate_09', x: 20, z: -22, height: 2.4, yaw: 180 },
  { id: 'physics_gate_10', x: 20, z: -22, height: 6.0, yaw: 180 },
  { id: 'physics_gate_11', x: 20, z: -22, height: 9.6, yaw: 180 },

  { id: 'physics_gate_12', x: -2, z: -17, height: 9.2 },
  { id: 'physics_gate_13', x: -16, z: -8, height: 7.0, pitch: -42 },
  { id: 'physics_gate_14', x: -24, z: 2, height: 2.5 },

  { id: 'physics_gate_15', x: -7, z: 8, height: 2.4 },
  { id: 'physics_gate_16', x: 14, z: 7, height: 2.4 },
  { id: 'physics_gate_17', x: 3, z: 14, height: 2.4 },

  { id: 'physics_gate_18', x: -7, z: 22, height: 2.4 },
  { id: 'physics_gate_19', x: -18, z: 30, height: 2.4 },
  { id: 'physics_gate_20', x: -13, z: 30, height: 6.0, pitch: 42 },
  { id: 'physics_gate_21', x: -8, z: 22, height: 9.0 },
];

function gateCourse(): CourseItem[] {
  return GATES.map((point, index) => {
    const previous = index === 0 ? START : [GATES[index - 1].x, GATES[index - 1].z] as const;
    const next = index + 1 < GATES.length
      ? [GATES[index + 1].x, GATES[index + 1].z] as const
      : START;
    const yaw = point.yaw ?? headingDegrees(previous, next);
    return point.pitch === undefined
      ? elevatedGate(point.id, point.x, point.z, yaw, point.height)
      : pitchedGate(point.id, point.x, point.z, yaw, point.pitch, point.height);
  });
}

const startArch = identify(arch(START[0], START[1], 0, 8, 5.8), 'physics_start_arch');

export const PHYSICS_TEST_COURSE: CourseItem[] = [
  startArch,
  ...gateCourse(),

  // Alternating flag offsets require an actual slalom line between the two
  // timing gates instead of permitting a straight acceleration run.
  ...[
    [-0.75, -16], [0.75, -24], [-0.75, -32], [0.75, -40],
  ].map(([x, z], index) => identify(flag(x, z, index % 2 ? 180 : 0, 3.4), `physics_flag_${index + 1}`)),

  // Race-field references make the high-load reversals readable at speed.
  identify(pylon(16, 14, 6), 'physics_hairpin_pylon'),
  identify(wall(18, 12, 90, 8, 2.5), 'physics_hairpin_wall'),
  identify(wall(-25, 0, -42, 7, 2.5), 'physics_dive_wall'),
];

export const PHYSICS_TEST_RACE: AuthoredRace = {
  laps: 3,
  checkpointIds: [startArch.id!, ...GATES.map((point) => point.id)],
  startGrid: { slots: 1, spacingM: 2.5, setbackM: 5 },
};

export function physicsTestSectorAt(checkpoint: number): PhysicsTestSector | null {
  return PHYSICS_TEST_SECTORS.find((sector) => sector.endCheckpoint === checkpoint) ?? null;
}
