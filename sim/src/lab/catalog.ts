import type { PhysicsParams } from '../physics/params';

/**
 * The knob catalog is the complete contract between the strategist AI and the
 * physics engine: every tweak the strategist proposes must reference a knob
 * listed here, expressed as a relative change, and stays inside hard bounds.
 * Relative changes are what make one tweak portable across drone models —
 * "20% more lateral rotor drag" is meaningful on every airframe, while an
 * absolute value is only meaningful on the model it was authored for.
 *
 * Groups are organizational metadata only (labels + a default test maneuver);
 * a round is free to probe any mix of knobs and does not owe every group a
 * trial. Rapid small rounds beat exhaustive slow ones.
 */

export type LabGroupId = 'momentum' | 'powertrain' | 'rotation' | 'battery' | 'propwash';

interface KnobTarget {
  key: keyof PhysicsParams;
  index?: number;
}

export interface LabKnob {
  id: string;
  group: LabGroupId;
  label: string;
  /** Plain-English description of what more/less of this knob feels like. */
  feel: string;
  targets: readonly KnobTarget[];
  /**
   * scale: adjustment is a multiplier (0.8 = -20%, 1.2 = +20%) for params that
   * are never zero. offset: adjustment is an absolute SI amount added, for
   * params that legitimately sit at 0 (a multiplier can never move those).
   */
  mode: 'scale' | 'offset';
  /** Hard physical bounds applied per target after the adjustment. */
  min: number;
  max: number;
  /** Bounds on a single adjustment, so one tweak stays a minimal tweak. */
  adjustmentMin: number;
  adjustmentMax: number;
}

export interface LabGroup {
  id: LabGroupId;
  label: string;
  /** Default maneuver that best exposes this group's knobs. */
  maneuver: string;
}

export const LAB_GROUPS: readonly LabGroup[] = [
  {
    id: 'momentum', label: 'Momentum & corner bite',
    maneuver: 'Enter fast, chop throttle for a second, hard 180 reversal, accelerate out.',
  },
  {
    id: 'powertrain', label: 'Motor response & punch',
    maneuver: 'Hover, punch full throttle one second, unload, two sharp roll flips.',
  },
  {
    id: 'rotation', label: 'Rotational weight & arrest',
    maneuver: 'Medium throttle, matched full roll and pitch doublets, fast diagonal reversal.',
  },
  {
    id: 'battery', label: 'Battery sag & recovery',
    maneuver: 'Fresh pack: two short punches, one sustained pull, then coast and watch recovery.',
  },
  {
    id: 'propwash', label: 'Propwash onset & character',
    maneuver: 'Climb, reverse into a vertical descent through your own wake, recover.',
  },
] as const;

export const LAB_KNOBS: readonly LabKnob[] = [
  {
    id: 'lateral-drag', group: 'momentum', label: 'lateral rotor drag',
    feel: 'higher bites harder into corners and sheds speed faster; lower carries more momentum',
    targets: [{ key: 'rotorDragCoeff', index: 0 }, { key: 'rotorDragCoeff', index: 1 }],
    mode: 'scale', min: 0.08, max: 1.6, adjustmentMin: 0.6, adjustmentMax: 1.6,
  },
  {
    id: 'throttle-braking', group: 'momentum', label: 'throttle-dependent braking',
    feel: 'higher makes high-RPM flight scrub more speed; lower feels slipperier at power',
    targets: [{ key: 'propDragScaleMax' }],
    mode: 'scale', min: 1, max: 6, adjustmentMin: 0.6, adjustmentMax: 1.6,
  },
  {
    id: 'inflow-unloading', group: 'momentum', label: 'prop unloading at speed',
    feel: 'higher loses more thrust in fast forward flight and steep climbs',
    targets: [{ key: 'cV' }],
    mode: 'scale', min: 2e-6, max: 8e-5, adjustmentMin: 0.5, adjustmentMax: 2,
  },
  {
    id: 'rotor-inertia', group: 'powertrain', label: 'rotor inertia',
    feel: 'higher makes RPM changes lazier (softer punch, mushier stops); lower snappier',
    targets: [{ key: 'rotorInertia' }],
    mode: 'scale', min: 7e-7, max: 3e-4, adjustmentMin: 0.6, adjustmentMax: 1.7,
  },
  {
    id: 'motor-resistance', group: 'powertrain', label: 'motor electrical resistance',
    feel: 'higher blunts torque everywhere, especially near top speed',
    targets: [{ key: 'motorResistance' }],
    mode: 'scale', min: 0.015, max: 0.18, adjustmentMin: 0.7, adjustmentMax: 1.4,
  },
  {
    id: 'phase-current-cap', group: 'powertrain', label: 'phase-current ceiling',
    feel: 'higher allows harder acceleration and braking when the limiter engages',
    targets: [{ key: 'maxPhaseCurrent' }],
    mode: 'scale', min: 20, max: 120, adjustmentMin: 0.7, adjustmentMax: 1.4,
  },
  {
    id: 'roll-inertia', group: 'rotation', label: 'roll inertia',
    feel: 'higher makes roll starts/stops heavier with more carry-through',
    targets: [{ key: 'inertia', index: 0 }],
    mode: 'scale', min: 2e-4, max: 0.12, adjustmentMin: 0.7, adjustmentMax: 1.4,
  },
  {
    id: 'pitch-inertia', group: 'rotation', label: 'pitch inertia',
    feel: 'higher makes pitch starts/stops heavier with more carry-through',
    targets: [{ key: 'inertia', index: 1 }],
    mode: 'scale', min: 2e-4, max: 0.12, adjustmentMin: 0.7, adjustmentMax: 1.4,
  },
  {
    id: 'rate-damping', group: 'rotation', label: 'aerodynamic rate damping',
    feel: 'higher resists sustained rotation, like flying through thicker air',
    targets: [{ key: 'rateDamping', index: 0 }, { key: 'rateDamping', index: 1 }],
    mode: 'offset', min: 0, max: 0.004, adjustmentMin: -0.001, adjustmentMax: 0.001,
  },
  {
    id: 'instant-sag', group: 'battery', label: 'instant cell resistance',
    feel: 'higher slams the voltage down the moment you load the pack',
    targets: [{ key: 'cellR0' }],
    mode: 'scale', min: 0.0008, max: 0.008, adjustmentMin: 0.5, adjustmentMax: 2,
  },
  {
    id: 'short-sag', group: 'battery', label: 'short-load polarization',
    feel: 'higher deepens sag during brief punches and the bounce-back after',
    targets: [{ key: 'cellR1' }],
    mode: 'scale', min: 0.0002, max: 0.006, adjustmentMin: 0.5, adjustmentMax: 2,
  },
  {
    id: 'sustained-sag', group: 'battery', label: 'sustained-load polarization',
    feel: 'higher drags voltage down over long pulls with a slow recovery tail',
    targets: [{ key: 'cellR2' }],
    mode: 'scale', min: 0.0004, max: 0.009, adjustmentMin: 0.5, adjustmentMax: 2,
  },
  {
    id: 'propwash-onset', group: 'propwash', label: 'propwash onset threshold',
    feel: 'higher delays the shakes until a steeper/faster descent',
    targets: [{ key: 'propwashOnset' }],
    mode: 'scale', min: 0.45, max: 1.35, adjustmentMin: 0.7, adjustmentMax: 1.5,
  },
  {
    id: 'propwash-gain', group: 'propwash', label: 'propwash strength',
    feel: 'higher makes wake recovery more violent',
    targets: [{ key: 'propwashGain' }],
    mode: 'scale', min: 0.025, max: 0.45, adjustmentMin: 0.5, adjustmentMax: 2,
  },
  {
    id: 'propwash-band', group: 'propwash', label: 'propwash frequency character',
    feel: 'shifts the disturbance between slow lurching and fast buzzing',
    targets: [{ key: 'propwashBandLowHz' }, { key: 'propwashBandHighHz' }],
    mode: 'scale', min: 2, max: 60, adjustmentMin: 0.6, adjustmentMax: 1.6,
  },
] as const;

export interface LabAdjustment {
  knob: string;
  /** Multiplier for scale knobs. */
  scale?: number;
  /** Absolute SI delta for offset knobs. */
  offset?: number;
}

export interface LabTweak {
  hypothesis: string;
  expectedFeel: string;
  adjustments: readonly LabAdjustment[];
  /** Optional strategist-supplied maneuver; falls back to the group default. */
  maneuver?: string;
}

export function labKnob(knobId: string): LabKnob {
  const knob = LAB_KNOBS.find((candidate) => candidate.id === knobId);
  if (!knob) throw new Error(`unknown knob: ${knobId}`);
  return knob;
}

export function labGroup(id: LabGroupId): LabGroup {
  const group = LAB_GROUPS.find((candidate) => candidate.id === id);
  if (!group) throw new Error(`unknown knob group: ${id}`);
  return group;
}

/** The maneuver that best exposes a tweak: strategist override or the default
 * maneuver of the first adjusted knob's group. */
export function tweakManeuver(tweak: LabTweak): string {
  if (tweak.maneuver?.trim()) return tweak.maneuver.trim();
  const first = tweak.adjustments[0];
  return first ? labGroup(labKnob(first.knob).group).maneuver : 'Fly your usual test line.';
}

/** True when any adjusted knob belongs to the battery group (the comparison
 * then runs on a fresh realistic pack instead of an infinite one). */
export function tweakTouchesBattery(tweak: LabTweak): boolean {
  return tweak.adjustments.some((adjustment) => labKnob(adjustment.knob).group === 'battery');
}

function readTarget(params: PhysicsParams, target: KnobTarget): number {
  const value = params[target.key] as unknown;
  return target.index === undefined ? Number(value) : Number((value as readonly number[])[target.index]);
}

function writeTarget(params: PhysicsParams, target: KnobTarget, value: number): void {
  if (target.index === undefined) {
    (params as unknown as Record<string, unknown>)[target.key] = value;
    return;
  }
  const list = [...(params[target.key] as unknown as readonly number[])];
  list[target.index] = value;
  (params as unknown as Record<string, unknown>)[target.key] = list;
}

/** Explains why a tweak is invalid, or null when it is executable. */
export function tweakProblem(tweak: LabTweak): string | null {
  if (!tweak.adjustments.length) return 'tweak has no adjustments';
  if (tweak.adjustments.length > 3) return 'tweak changes more than 3 knobs; keep tweaks minimal';
  const seen = new Set<string>();
  for (const adjustment of tweak.adjustments) {
    let knob: LabKnob;
    try {
      knob = labKnob(adjustment.knob);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    if (seen.has(knob.id)) return `knob ${knob.id} is adjusted twice in one tweak`;
    seen.add(knob.id);
    const amount = knob.mode === 'scale' ? adjustment.scale : adjustment.offset;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      return `knob ${knob.id} needs a finite ${knob.mode === 'scale' ? 'scale' : 'offset'}`;
    }
    if (amount < knob.adjustmentMin || amount > knob.adjustmentMax) {
      return `knob ${knob.id} adjustment ${amount} is outside [${knob.adjustmentMin}, ${knob.adjustmentMax}]`;
    }
    if (knob.mode === 'scale' && amount === 1) return `knob ${knob.id} scale of 1 changes nothing`;
    if (knob.mode === 'offset' && amount === 0) return `knob ${knob.id} offset of 0 changes nothing`;
  }
  return null;
}

/**
 * Applies a relative tweak to any model's baseline, clamped to hard bounds.
 * Never mutates the input.
 */
export function applyTweak(baseline: PhysicsParams, tweak: LabTweak): PhysicsParams {
  const problem = tweakProblem(tweak);
  if (problem) throw new Error(problem);
  const next = structuredClone(baseline);
  for (const adjustment of tweak.adjustments) {
    const knob = labKnob(adjustment.knob);
    for (const target of knob.targets) {
      const current = readTarget(next, target);
      const raw = knob.mode === 'scale' ? current * (adjustment.scale as number) : current + (adjustment.offset as number);
      writeTarget(next, target, Math.min(knob.max, Math.max(knob.min, raw)));
    }
  }
  return next;
}

export function applyTweaks(baseline: PhysicsParams, tweaks: readonly LabTweak[]): PhysicsParams {
  return tweaks.reduce((params, tweak) => applyTweak(params, tweak), structuredClone(baseline));
}

/**
 * Built-in first-round tweaks so the lab is fully usable before the strategist
 * has any journal to reason from (or with no strategist installed at all).
 * Three quick probes across the most feel-defining knobs.
 */
export const DEFAULT_ROUND_TWEAKS: readonly LabTweak[] = [
  {
    hypothesis: 'Sim quads commonly under-model translational drag; more corner bite may read as more real.',
    expectedFeel: 'Corners bite harder and speed washes off sooner after a throttle chop.',
    adjustments: [{ knob: 'lateral-drag', scale: 1.2 }],
  },
  {
    hypothesis: 'Instant-feeling motors are a classic sim tell; slightly lazier RPM changes may feel more physical.',
    expectedFeel: 'Punch builds a touch later and throttle chops feel less like an on/off switch.',
    adjustments: [{ knob: 'rotor-inertia', scale: 1.25 }],
  },
  {
    hypothesis: 'Default propwash may be too polite compared to a real descent through wake.',
    expectedFeel: 'Dropping through your own wash shakes harder and demands a real recovery.',
    adjustments: [{ knob: 'propwash-gain', scale: 1.35 }],
  },
];
