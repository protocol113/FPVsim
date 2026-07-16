import type { PhysicsParams } from '../physics/params';

export type PhysicsLabVoiceCommand = 'toggle-physics' | 'next-aircraft' | 'undo-decision';

/** Deliberately exact: ordinary flight notes must never trigger a switch. */
export function parsePhysicsLabVoiceCommand(transcript: string): PhysicsLabVoiceCommand | null {
  const phrase = transcript.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (['switch physics', 'toggle physics', 'change physics', 'next physics'].includes(phrase)) {
    return 'toggle-physics';
  }
  if (['switch drone', 'next drone', 'change drone', 'switch aircraft', 'next aircraft'].includes(phrase)) {
    return 'next-aircraft';
  }
  if (['undo decision', 'undo last decision', 'take that back', 'cancel decision'].includes(phrase)) {
    return 'undo-decision';
  }
  return null;
}

export type ExperimentFamilyId = 'momentum' | 'powertrain' | 'rotation' | 'battery' | 'propwash';
export type CandidateLabel = 'A' | 'B';
export type ExperimentPreference = CandidateLabel | 'tie' | 'neither';
export type PreferenceStrength = 'slight' | 'strong';
export type ExperimentProtocolMode = 'feel' | 'evidence';
export type ExperimentTrialKind = 'comparison' | 'sham';

interface KnobTarget {
  key: keyof PhysicsParams;
  index?: number;
  min: number;
  max: number;
}

interface ExperimentKnob {
  id: string;
  label: string;
  targets: KnobTarget[];
  mode: 'log' | 'linear';
  /** Log fraction for multiplicative knobs; absolute SI amount for linear knobs. */
  initialStep: number;
  minimumStep: number;
}

export interface ExperimentFamily {
  id: ExperimentFamilyId;
  label: string;
  question: string;
  maneuver: string;
  knobs: readonly ExperimentKnob[];
}

export interface BlindCandidate {
  id: string;
  label: CandidateLabel;
  /** Sealed from the pilot UI; only the executor and exported journal consume this. */
  params: PhysicsParams;
  polarity: 1 | -1;
}

export interface BlindPair {
  round: number;
  familyId: ExperimentFamilyId;
  candidates: Record<CandidateLabel, BlindCandidate>;
  changed: string[];
  repeatOfRound: number | null;
  /** Sealed validity control. Pilot UI must not reveal sham status. */
  trialKind: ExperimentTrialKind;
  /** Counterbalanced order recommendation; independent of hidden polarity. */
  recommendedStart: CandidateLabel;
}

export interface NoteInterpretation {
  preference: CandidateLabel | 'tie' | 'neither' | 'unclear';
  strength: PreferenceStrength | 'unclear';
  confidence: number;
  summary: string;
  observations: string[];
  followUp: string;
  provider?: string;
}

export interface ExperimentDecision {
  pair: BlindPair;
  preference: ExperimentPreference;
  strength: PreferenceStrength;
  transcript: string;
  candidateNotes: Record<CandidateLabel, string>;
  comparisonTranscript: string;
  interpretation: NoteInterpretation | null;
  telemetry: Partial<Record<CandidateLabel, unknown>>;
  decidedAt: string;
  consistency: 'consistent' | 'inconsistent' | 'unknown' | null;
  validity: 'comparison' | 'sham-no-difference' | 'sham-false-preference';
}

export interface PhysicsExperimentJournal {
  version: 1;
  id: string;
  aircraftId: string;
  familyId: ExperimentFamilyId;
  startedAt: string;
  completedAt: string | null;
  baseline: PhysicsParams;
  center: PhysicsParams;
  decisions: ExperimentDecision[];
  protocol: {
    mode: ExperimentProtocolMode;
    washInMs: number;
    shamEnabled: boolean;
  };
}

export interface ExperimentRoundPlan {
  knobId: string;
  stepMultiplier: number;
  hypothesis?: string;
}

export interface ExperimentProtocolOptions {
  mode: ExperimentProtocolMode;
  washInMs?: number;
  shamFirst?: boolean;
  startingCandidate?: CandidateLabel;
}

export interface PhysicsExperimentCheckpoint {
  journal: PhysicsExperimentJournal;
  steps: number[];
  currentDirection: number[];
  currentPair: BlindPair;
  randomState: number;
}

export const EXPERIMENT_FAMILIES: readonly ExperimentFamily[] = [
  {
    id: 'momentum',
    label: 'Momentum & corner bite',
    question: 'How should the aircraft retain and shed translational speed?',
    maneuver: 'Enter fast, chop throttle for one second, then make a hard 180° reversal and accelerate out.',
    knobs: [
      {
        id: 'rotor-drag-xy', label: 'lateral rotor drag', mode: 'log', initialStep: 0.14, minimumStep: 0.018,
        targets: [
          { key: 'rotorDragCoeff', index: 0, min: 0.08, max: 1.6 },
          { key: 'rotorDragCoeff', index: 1, min: 0.08, max: 1.6 },
        ],
      },
      {
        id: 'prop-drag-cap', label: 'throttle-dependent braking', mode: 'log', initialStep: 0.16, minimumStep: 0.02,
        targets: [{ key: 'propDragScaleMax', min: 1, max: 6 }],
      },
      {
        id: 'inflow-unloading', label: 'prop unloading at speed', mode: 'log', initialStep: 0.18, minimumStep: 0.025,
        targets: [{ key: 'cV', min: 2e-6, max: 8e-5 }],
      },
    ],
  },
  {
    id: 'powertrain',
    label: 'Motor response & punch',
    question: 'How quickly should thrust build and arrest after a command?',
    maneuver: 'Hover, punch to full throttle for one second, unload, then make two sharp roll reversals.',
    knobs: [
      {
        id: 'rotor-inertia', label: 'rotor inertia', mode: 'log', initialStep: 0.16, minimumStep: 0.02,
        targets: [{ key: 'rotorInertia', min: 7e-7, max: 3e-4 }],
      },
      {
        id: 'motor-resistance', label: 'motor electrical resistance', mode: 'log', initialStep: 0.12, minimumStep: 0.015,
        targets: [{ key: 'motorResistance', min: 0.015, max: 0.18 }],
      },
      {
        id: 'phase-current', label: 'phase-current ceiling', mode: 'log', initialStep: 0.12, minimumStep: 0.015,
        targets: [{ key: 'maxPhaseCurrent', min: 20, max: 120 }],
      },
    ],
  },
  {
    id: 'rotation',
    label: 'Rotational weight & arrest',
    question: 'How should the aircraft enter, carry, and stop angular motion?',
    maneuver: 'At medium throttle, make matched full roll and pitch doublets, then a fast diagonal reversal.',
    knobs: [
      {
        id: 'roll-inertia', label: 'roll inertia', mode: 'log', initialStep: 0.12, minimumStep: 0.015,
        targets: [{ key: 'inertia', index: 0, min: 2e-4, max: 0.12 }],
      },
      {
        id: 'pitch-inertia', label: 'pitch inertia', mode: 'log', initialStep: 0.12, minimumStep: 0.015,
        targets: [{ key: 'inertia', index: 1, min: 2e-4, max: 0.12 }],
      },
      {
        id: 'rate-damping', label: 'aerodynamic rate damping', mode: 'linear', initialStep: 0.00008, minimumStep: 0.00001,
        targets: [
          { key: 'rateDamping', index: 0, min: 0, max: 0.004 },
          { key: 'rateDamping', index: 1, min: 0, max: 0.004 },
        ],
      },
    ],
  },
  {
    id: 'battery',
    label: 'Battery sag & recovery',
    question: 'How should the pack respond to short and sustained load?',
    maneuver: 'From the freshly reset realistic pack, fly two short punches, one sustained pull, then coast for recovery.',
    knobs: [
      {
        id: 'instant-sag', label: 'instantaneous cell resistance', mode: 'log', initialStep: 0.18, minimumStep: 0.025,
        targets: [{ key: 'cellR0', min: 0.0008, max: 0.008 }],
      },
      {
        id: 'short-polarization', label: 'short-load polarization', mode: 'log', initialStep: 0.18, minimumStep: 0.025,
        targets: [{ key: 'cellR1', min: 0.0002, max: 0.006 }],
      },
      {
        id: 'long-polarization', label: 'sustained-load polarization', mode: 'log', initialStep: 0.18, minimumStep: 0.025,
        targets: [{ key: 'cellR2', min: 0.0004, max: 0.009 }],
      },
    ],
  },
  {
    id: 'propwash',
    label: 'Propwash onset & character',
    question: 'When should disturbed inflow begin and how violent should recovery feel?',
    maneuver: 'Climb, reverse into a vertical descent through the wake, then recover with the same throttle timing.',
    knobs: [
      {
        id: 'propwash-onset', label: 'propwash onset', mode: 'linear', initialStep: 0.08, minimumStep: 0.012,
        targets: [{ key: 'propwashOnset', min: 0.45, max: 1.35 }],
      },
      {
        id: 'propwash-gain', label: 'propwash disturbance strength', mode: 'log', initialStep: 0.2, minimumStep: 0.03,
        targets: [{ key: 'propwashGain', min: 0.025, max: 0.45 }],
      },
      {
        id: 'propwash-band', label: 'propwash frequency character', mode: 'log', initialStep: 0.12, minimumStep: 0.02,
        targets: [
          { key: 'propwashBandLowHz', min: 2, max: 18 },
          { key: 'propwashBandHighHz', min: 18, max: 60 },
        ],
      },
    ],
  },
] as const;

function cloneParams(params: PhysicsParams): PhysicsParams {
  return structuredClone(params);
}

class SeededRandom {
  state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state |= 0;
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

function numericTarget(params: PhysicsParams, target: KnobTarget): number {
  const value = params[target.key] as unknown;
  if (target.index === undefined) return Number(value);
  return Number((value as readonly number[])[target.index]);
}

function writeTarget(params: PhysicsParams, target: KnobTarget, value: number): void {
  const bounded = Math.max(target.min, Math.min(target.max, value));
  if (target.index === undefined) {
    (params as unknown as Record<string, unknown>)[target.key] = bounded;
    return;
  }
  const values = [...(params[target.key] as unknown as readonly number[])];
  values[target.index] = bounded;
  (params as unknown as Record<string, unknown>)[target.key] = values;
}

/** Carry only experiment-controlled deltas onto another aircraft's native
 * loadout. Mass, motors, prop, battery cells, geometry, and camera stay owned
 * by the target aircraft instead of being copied from the reference model. */
export function projectExperimentParams(
  reference: PhysicsParams,
  candidate: PhysicsParams,
  targetBaseline: PhysicsParams,
): PhysicsParams {
  const projected = cloneParams(targetBaseline);
  for (const family of EXPERIMENT_FAMILIES) {
    for (const knob of family.knobs) {
      for (const target of knob.targets) {
        const from = numericTarget(reference, target);
        const to = numericTarget(candidate, target);
        const native = numericTarget(targetBaseline, target);
        writeTarget(projected, target, knob.mode === 'log' && Math.abs(from) > 1e-12
          ? native * (to / from)
          : native + (to - from));
      }
    }
  }
  return projected;
}

function mutate(
  center: PhysicsParams,
  knobs: readonly ExperimentKnob[],
  direction: readonly number[],
  steps: readonly number[],
  polarity: 1 | -1,
  scale = 1,
): PhysicsParams {
  const candidate = cloneParams(center);
  knobs.forEach((knob, i) => {
    const signedStep = direction[i] * steps[i] * polarity * scale;
    for (const target of knob.targets) {
      const current = numericTarget(center, target);
      const next = knob.mode === 'log'
        ? current * Math.exp(signedStep)
        : current + signedStep;
      writeTarget(candidate, target, next);
    }
  });
  return candidate;
}

function id(prefix: string, random: SeededRandom): string {
  return `${prefix}-${Math.floor(random.next() * 0xfffffff).toString(36).padStart(6, '0')}`;
}

/**
 * Episodic, symmetric extremum-seeking controller. It starts with one-factor
 * brackets for identifiability, then moves to simultaneous ± perturbations
 * for SPSA-like sample efficiency. Every sixth round is a hidden repeat.
 */
export class PhysicsExperimentEngine {
  readonly journal: PhysicsExperimentJournal;
  readonly family: ExperimentFamily;
  private readonly random: SeededRandom;
  private readonly steps: number[];
  private readonly plannedKnobIndex: number;
  private currentDirection: number[] = [];
  private currentPairValue: BlindPair;
  private readonly protocol: Required<ExperimentProtocolOptions>;

  constructor(
    familyId: ExperimentFamilyId,
    aircraftId: string,
    baseline: PhysicsParams,
    seed = Date.now(),
    plan?: ExperimentRoundPlan,
    protocol: ExperimentProtocolOptions = { mode: 'feel' },
  ) {
    const family = EXPERIMENT_FAMILIES.find((candidate) => candidate.id === familyId);
    if (!family) throw new Error(`Unknown physics experiment family: ${familyId}`);
    this.family = family;
    this.random = new SeededRandom(seed);
    this.protocol = {
      mode: protocol.mode,
      washInMs: Math.max(0, Math.min(10_000, protocol.washInMs ?? (protocol.mode === 'evidence' ? 1_500 : 0))),
      shamFirst: Boolean(protocol.shamFirst && protocol.mode === 'evidence'),
      startingCandidate: protocol.startingCandidate ?? (this.random.next() < 0.5 ? 'A' : 'B'),
    };
    this.plannedKnobIndex = plan ? family.knobs.findIndex((knob) => knob.id === plan.knobId) : -1;
    const multiplier = Math.max(0.25, Math.min(1.75, plan?.stepMultiplier ?? 1));
    this.steps = family.knobs.map((knob, index) => knob.initialStep * (index === this.plannedKnobIndex ? multiplier : 1));
    this.journal = {
      version: 1,
      id: `physics-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.abs(seed).toString(36)}`,
      aircraftId,
      familyId,
      startedAt: new Date().toISOString(),
      completedAt: null,
      baseline: cloneParams(baseline),
      center: cloneParams(baseline),
      decisions: [],
      protocol: {
        mode: this.protocol.mode,
        washInMs: this.protocol.washInMs,
        shamEnabled: this.protocol.shamFirst,
      },
    };
    this.currentPairValue = this.generatePair(1);
  }

  get currentPair(): BlindPair {
    return this.currentPairValue;
  }

  private directionForRound(round: number): number[] {
    if (round === 1 && this.plannedKnobIndex >= 0) {
      return this.family.knobs.map((_knob, index) => index === this.plannedKnobIndex ? 1 : 0);
    }
    if (round <= this.family.knobs.length) {
      return this.family.knobs.map((_knob, index) => index === round - 1 ? 1 : 0);
    }
    return this.family.knobs.map(() => this.random.next() < 0.5 ? -1 : 1);
  }

  private generatePair(round: number): BlindPair {
    const sham = this.protocol.shamFirst && this.journal.decisions.length === 0;
    const repeatSource = round > 1 && round % 6 === 0
      ? [...this.journal.decisions].reverse().find((decision) => decision.pair.repeatOfRound === null)
      : undefined;
    let plus: PhysicsParams;
    let minus: PhysicsParams;
    let repeatOfRound: number | null = null;
    if (sham) {
      plus = cloneParams(this.journal.center);
      minus = cloneParams(this.journal.center);
      this.currentDirection = [];
    } else if (repeatSource) {
      plus = cloneParams(Object.values(repeatSource.pair.candidates).find((candidate) => candidate.polarity === 1)!.params);
      minus = cloneParams(Object.values(repeatSource.pair.candidates).find((candidate) => candidate.polarity === -1)!.params);
      repeatOfRound = repeatSource.pair.round;
      this.currentDirection = [];
    } else {
      this.currentDirection = this.directionForRound(round);
      plus = mutate(this.journal.center, this.family.knobs, this.currentDirection, this.steps, 1);
      minus = mutate(this.journal.center, this.family.knobs, this.currentDirection, this.steps, -1);
    }
    const swap = this.random.next() < 0.5;
    const make = (label: CandidateLabel, polarity: 1 | -1, params: PhysicsParams): BlindCandidate => ({
      id: id(`r${round}${polarity > 0 ? 'p' : 'm'}`, this.random), label, polarity, params,
    });
    const candidates: Record<CandidateLabel, BlindCandidate> = swap
      ? { A: make('A', -1, minus), B: make('B', 1, plus) }
      : { A: make('A', 1, plus), B: make('B', -1, minus) };
    return {
      round,
      familyId: this.family.id,
      candidates,
      changed: this.family.knobs.filter((_knob, i) => repeatOfRound !== null || this.currentDirection[i] !== 0)
        .map((knob) => knob.label),
      repeatOfRound,
      trialKind: sham ? 'sham' : 'comparison',
      recommendedStart: round % 2 === 1
        ? this.protocol.startingCandidate
        : (this.protocol.startingCandidate === 'A' ? 'B' : 'A'),
    };
  }

  checkpoint(): PhysicsExperimentCheckpoint {
    return {
      journal: structuredClone(this.journal),
      steps: [...this.steps],
      currentDirection: [...this.currentDirection],
      currentPair: structuredClone(this.currentPairValue),
      randomState: this.random.state,
    };
  }

  restore(checkpoint: PhysicsExperimentCheckpoint): void {
    if (checkpoint.journal.id !== this.journal.id || checkpoint.journal.familyId !== this.journal.familyId) {
      throw new Error('experiment checkpoint does not belong to this engine');
    }
    Object.assign(this.journal, structuredClone(checkpoint.journal));
    this.steps.splice(0, this.steps.length, ...checkpoint.steps);
    this.currentDirection = [...checkpoint.currentDirection];
    this.currentPairValue = structuredClone(checkpoint.currentPair);
    this.random.state = checkpoint.randomState;
  }

  decide(
    preference: ExperimentPreference,
    strength: PreferenceStrength,
    transcript = '',
    interpretation: NoteInterpretation | null = null,
    telemetry: Partial<Record<CandidateLabel, unknown>> = {},
    voiceNotes: { candidateNotes: Record<CandidateLabel, string>; comparisonTranscript: string } = {
      candidateNotes: { A: '', B: '' }, comparisonTranscript: '',
    },
  ): BlindPair {
    const pair = this.currentPairValue;
    let consistency: ExperimentDecision['consistency'] = null;
    if (pair.trialKind === 'sham') {
      consistency = preference === 'tie' ? 'consistent' : 'inconsistent';
    } else if (pair.repeatOfRound !== null) {
      const original = this.journal.decisions.find((decision) => decision.pair.round === pair.repeatOfRound);
      if (original && (preference === 'A' || preference === 'B') && (original.preference === 'A' || original.preference === 'B')) {
        const preferredPolarity = pair.candidates[preference].polarity;
        const originalPolarity = original.pair.candidates[original.preference].polarity;
        consistency = preferredPolarity === originalPolarity ? 'consistent' : 'inconsistent';
      } else {
        consistency = 'unknown';
      }
    } else if (preference === 'A' || preference === 'B') {
      const winnerPolarity = pair.candidates[preference].polarity;
      const learningScale = strength === 'strong' ? 0.55 : 0.3;
      this.journal.center = mutate(
        this.journal.center, this.family.knobs, this.currentDirection, this.steps, winnerPolarity, learningScale,
      );
      const shrink = strength === 'strong' ? 0.96 : 0.9;
      this.steps.forEach((step, i) => {
        if (this.currentDirection[i] !== 0) this.steps[i] = Math.max(this.family.knobs[i].minimumStep, step * shrink);
      });
    } else {
      const shrink = preference === 'tie' ? 0.68 : 0.9;
      this.steps.forEach((step, i) => {
        if (this.currentDirection[i] !== 0) this.steps[i] = Math.max(this.family.knobs[i].minimumStep, step * shrink);
      });
    }

    this.journal.decisions.push({
      pair: structuredClone(pair), preference, strength, transcript, interpretation: interpretation ? structuredClone(interpretation) : null,
      candidateNotes: structuredClone(voiceNotes.candidateNotes),
      comparisonTranscript: voiceNotes.comparisonTranscript,
      telemetry: structuredClone(telemetry), decidedAt: new Date().toISOString(), consistency,
      validity: pair.trialKind === 'sham'
        ? (preference === 'tie' ? 'sham-no-difference' : 'sham-false-preference')
        : 'comparison',
    });
    const nextRound = pair.round + 1;
    this.currentPairValue = this.generatePair(nextRound);
    return this.currentPairValue;
  }

  finish(): PhysicsExperimentJournal {
    this.journal.completedAt = new Date().toISOString();
    return structuredClone(this.journal);
  }
}
