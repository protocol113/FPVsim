import type { PhysicsParams } from '../physics/params';
import { applyTweak, applyTweaks, tweakManeuver, tweakProblem, type LabTweak } from './catalog';

/**
 * One round = a short strategist-authored list of blind trials, each flown on
 * every drone model, then one composite validation per model that liked
 * anything. The pilot only ever sees "A" and "B"; which side carries the tweak
 * is sealed here and re-randomized per model so a hunch formed on one model
 * cannot unblind the next.
 */

export type LabSide = 'A' | 'B';
export type LabVerdict = 'A' | 'B' | 'same' | 'neither';
export type LabPhase = 'trial' | 'composite' | 'done';

export interface LabTrial {
  id: string;
  tweak: LabTweak;
  /** Restrict to specific model ids; omitted = every model. */
  models?: readonly string[];
}

export interface LabRoundPlan {
  round: number;
  source: 'default' | 'strategist';
  summary?: string;
  questionsForPilot?: readonly string[];
  trials: readonly LabTrial[];
}

export interface LabSideNotes {
  A: string[];
  B: string[];
  comparison: string[];
}

export interface LabVerdictRecord {
  modelId: string;
  /** Which side secretly carried the tweak (or composite). */
  tweakSide: LabSide;
  verdict: LabVerdict | 'skipped';
  /** True when the pilot preferred the tweak side; null for same/neither/skipped. */
  likedTweak: boolean | null;
  flown: LabSide[];
  notes: LabSideNotes;
  telemetry: Partial<Record<LabSide, unknown>>;
  decidedAt: string;
}

export interface LabTrialResult {
  trial: LabTrial;
  maneuver: string;
  verdicts: LabVerdictRecord[];
}

export interface LabCompositeResult {
  modelId: string;
  likedTweaks: LabTweak[];
  record: LabVerdictRecord;
}

export interface LabAccepted {
  /** 'composite' = the combined liked tweaks won; 'baseline' = kept prior physics. */
  source: 'composite' | 'baseline';
  likedTweakCount: number;
  params: PhysicsParams;
}

export interface LabRoundJournal {
  version: 1;
  kind: 'lab-round';
  id: string;
  round: number;
  startedAt: string;
  completedAt: string | null;
  plan: LabRoundPlan;
  modelIds: string[];
  baselines: Record<string, PhysicsParams>;
  trials: LabTrialResult[];
  composites: LabCompositeResult[];
  accepted: Record<string, LabAccepted>;
}

export interface LabStepView {
  phase: LabPhase;
  round: number;
  /** 1-based index of the current step and total steps in its phase. */
  stepNumber: number;
  stepCount: number;
  modelId: string;
  /** 1-based position of the model within the current step's model list. */
  modelNumber: number;
  modelCount: number;
  maneuver: string;
  flown: LabSide[];
  /** Models in this step still awaiting a verdict (current one first). */
  pendingModels: string[];
}

export interface LabEngineCheckpoint {
  journal: LabRoundJournal;
  randomState: number;
  phase: LabPhase;
  trialIndex: number;
  compositeQueue: string[];
  currentModelId: string;
  currentTweakSide: LabSide;
  flown: LabSide[];
  notes: LabSideNotes;
  telemetry: Partial<Record<LabSide, unknown>>;
}

class SeededRandom {
  state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || 1;
  }

  next(): number {
    this.state |= 0;
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

const emptyNotes = (): LabSideNotes => ({ A: [], B: [], comparison: [] });

export class LabEngine {
  readonly journal: LabRoundJournal;
  private readonly random: SeededRandom;
  private phase: LabPhase = 'trial';
  private trialIndex = 0;
  private compositeQueue: string[] = [];
  private currentModelId: string;
  private currentTweakSide: LabSide;
  private flown: LabSide[] = [];
  private notes: LabSideNotes = emptyNotes();
  private telemetry: Partial<Record<LabSide, unknown>> = {};
  private undoStack: LabEngineCheckpoint[] = [];

  constructor(
    plan: LabRoundPlan,
    modelIds: readonly string[],
    baselineFor: (modelId: string) => PhysicsParams,
    seed: number,
    startedAt = new Date().toISOString(),
  ) {
    if (!plan.trials.length) throw new Error('a round needs at least one trial');
    if (!modelIds.length) throw new Error('a round needs at least one model');
    for (const trial of plan.trials) {
      const problem = tweakProblem(trial.tweak);
      if (problem) throw new Error(`trial ${trial.id}: ${problem}`);
      if (trial.models && !trial.models.some((id) => modelIds.includes(id))) {
        throw new Error(`trial ${trial.id} restricts to models that are not loaded`);
      }
    }
    this.random = new SeededRandom(seed);
    const baselines: Record<string, PhysicsParams> = {};
    for (const id of modelIds) baselines[id] = structuredClone(baselineFor(id));
    this.journal = {
      version: 1,
      kind: 'lab-round',
      id: `lab-round-${plan.round}-${startedAt.replace(/[:.]/g, '-')}`,
      round: plan.round,
      startedAt,
      completedAt: null,
      plan: structuredClone(plan) as LabRoundPlan,
      modelIds: [...modelIds],
      baselines,
      trials: plan.trials.map((trial) => ({
        trial: structuredClone(trial) as LabTrial,
        maneuver: tweakManeuver(trial.tweak),
        verdicts: [],
      })),
      composites: [],
      accepted: {},
    };
    this.currentModelId = this.stepModels()[0];
    this.currentTweakSide = this.random.next() < 0.5 ? 'A' : 'B';
  }

  // ---- current step introspection ----

  private currentTrial(): LabTrialResult | null {
    return this.phase === 'trial' ? this.journal.trials[this.trialIndex] ?? null : null;
  }

  /** Models participating in the current step, in play order. */
  private stepModels(): string[] {
    if (this.phase === 'composite') return [...this.compositeQueue];
    const trial = this.journal.trials[this.trialIndex];
    const restricted = trial?.trial.models;
    return this.journal.modelIds.filter((id) => !restricted || restricted.includes(id));
  }

  private verdictedModels(): Set<string> {
    if (this.phase === 'composite') {
      return new Set(this.journal.composites.map((composite) => composite.modelId));
    }
    const trial = this.currentTrial();
    return new Set(trial?.verdicts.map((record) => record.modelId) ?? []);
  }

  private pendingModels(): string[] {
    const done = this.verdictedModels();
    const pending = this.stepModels().filter((id) => !done.has(id));
    return [
      ...(pending.includes(this.currentModelId) ? [this.currentModelId] : []),
      ...pending.filter((id) => id !== this.currentModelId),
    ];
  }

  view(): LabStepView {
    const models = this.stepModels();
    const trial = this.currentTrial();
    return {
      phase: this.phase,
      round: this.journal.round,
      stepNumber: this.phase === 'composite'
        ? this.journal.composites.length + 1
        : Math.min(this.trialIndex + 1, this.journal.trials.length),
      stepCount: this.phase === 'composite' ? this.compositeQueue.length : this.journal.trials.length,
      modelId: this.currentModelId,
      modelNumber: Math.max(1, models.indexOf(this.currentModelId) + 1),
      modelCount: models.length,
      maneuver: this.phase === 'composite'
        ? 'Fly your full representative test line on both. A/B = everything this model liked vs the physics you started the round with.'
        : trial?.maneuver ?? '',
      flown: [...this.flown],
      pendingModels: this.pendingModels(),
    };
  }

  get done(): boolean {
    return this.phase === 'done';
  }

  /** Sealed: which side carries the tweak. Only the executor and journal use this. */
  paramsFor(side: LabSide, modelId: string): PhysicsParams {
    const baseline = this.journal.baselines[modelId];
    if (!baseline) throw new Error(`model ${modelId} is not part of this round`);
    if (this.phase === 'done') return structuredClone(this.acceptedFor(modelId));
    if (side !== this.currentTweakSide) return structuredClone(baseline);
    if (this.phase === 'composite') {
      return applyTweaks(baseline, this.likedTweaksFor(modelId));
    }
    const trial = this.currentTrial();
    if (!trial) return structuredClone(baseline);
    return applyTweak(baseline, trial.trial.tweak);
  }

  private likedTweaksFor(modelId: string): LabTweak[] {
    return this.journal.trials
      .filter((result) => result.verdicts.some(
        (record) => record.modelId === modelId && record.likedTweak === true,
      ))
      .map((result) => structuredClone(result.trial.tweak) as LabTweak);
  }

  private acceptedFor(modelId: string): PhysicsParams {
    return this.journal.accepted[modelId]?.params ?? this.journal.baselines[modelId];
  }

  // ---- pilot actions ----

  markFlown(side: LabSide): void {
    if (!this.flown.includes(side)) this.flown.push(side);
  }

  addNote(side: LabSide | 'comparison', text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const tagged = `[${this.currentModelId}] ${trimmed}`;
    if (side === 'comparison') this.notes.comparison.push(tagged);
    else this.notes[side].push(tagged);
  }

  recordTelemetry(side: LabSide, summary: unknown): void {
    this.telemetry[side] = structuredClone(summary);
  }

  switchModel(modelId: string): void {
    if (this.phase === 'done') return;
    if (!this.stepModels().includes(modelId)) {
      throw new Error(`model ${modelId} is not part of the current step`);
    }
    if (modelId === this.currentModelId) return;
    this.currentModelId = modelId;
    // Fresh blind assignment and per-model scratch state on every model hop.
    this.currentTweakSide = this.random.next() < 0.5 ? 'A' : 'B';
    this.flown = [];
    this.telemetry = {};
  }

  /** Next model in the current step's order, wrapping; null when solo. */
  nextModelId(): string | null {
    const models = this.stepModels();
    if (models.length < 2) return null;
    const index = models.indexOf(this.currentModelId);
    return models[(Math.max(0, index) + 1) % models.length];
  }

  get bothFlown(): boolean {
    return this.flown.includes('A') && this.flown.includes('B');
  }

  verdict(verdict: LabVerdict, decidedAt = new Date().toISOString()): void {
    if (this.phase === 'done') throw new Error('round is complete');
    if (!this.bothFlown) throw new Error('fly both A and B before a verdict');
    this.pushUndo();
    this.commitRecord(verdict, decidedAt);
    this.advance(decidedAt);
  }

  /** Skip every model in the current step that has no verdict yet ("next test"). */
  skipRemainingModels(decidedAt = new Date().toISOString()): void {
    if (this.phase === 'done') return;
    this.pushUndo();
    for (const modelId of this.pendingModels()) {
      this.currentModelId = modelId;
      this.commitRecord('skipped', decidedAt);
    }
    this.advance(decidedAt);
  }

  undo(): boolean {
    const checkpoint = this.undoStack.pop();
    if (!checkpoint) return false;
    this.restore(checkpoint, false);
    return true;
  }

  // ---- internals ----

  private commitRecord(verdict: LabVerdict | 'skipped', decidedAt: string): void {
    const record: LabVerdictRecord = {
      modelId: this.currentModelId,
      tweakSide: this.currentTweakSide,
      verdict,
      likedTweak: verdict === 'A' || verdict === 'B' ? verdict === this.currentTweakSide : null,
      flown: [...this.flown],
      notes: structuredClone(this.notes),
      telemetry: structuredClone(this.telemetry),
      decidedAt,
    };
    if (this.phase === 'composite') {
      this.journal.composites.push({
        modelId: this.currentModelId,
        likedTweaks: this.likedTweaksFor(this.currentModelId),
        record,
      });
    } else {
      this.currentTrial()?.verdicts.push(record);
    }
    this.notes = emptyNotes();
    this.flown = [];
    this.telemetry = {};
  }

  private advance(now: string): void {
    const pending = this.pendingModels();
    if (pending.length) {
      this.currentModelId = pending[0];
      this.currentTweakSide = this.random.next() < 0.5 ? 'A' : 'B';
      return;
    }
    if (this.phase === 'trial') {
      if (this.trialIndex + 1 < this.journal.trials.length) {
        this.trialIndex += 1;
        this.currentModelId = this.stepModels()[0];
        this.currentTweakSide = this.random.next() < 0.5 ? 'A' : 'B';
        return;
      }
      this.compositeQueue = this.journal.modelIds.filter((id) => this.likedTweaksFor(id).length > 0);
      if (this.compositeQueue.length) {
        this.phase = 'composite';
        this.currentModelId = this.compositeQueue[0];
        this.currentTweakSide = this.random.next() < 0.5 ? 'A' : 'B';
        return;
      }
      this.complete(now);
      return;
    }
    this.complete(now);
  }

  private complete(now: string): void {
    for (const modelId of this.journal.modelIds) {
      const composite = this.journal.composites.find((entry) => entry.modelId === modelId);
      const liked = this.likedTweaksFor(modelId);
      const compositeWon = composite
        ? composite.record.verdict === composite.record.tweakSide
        : false;
      this.journal.accepted[modelId] = {
        source: compositeWon ? 'composite' : 'baseline',
        likedTweakCount: liked.length,
        params: compositeWon
          ? applyTweaks(this.journal.baselines[modelId], liked)
          : structuredClone(this.journal.baselines[modelId]),
      };
    }
    this.journal.completedAt = now;
    this.phase = 'done';
  }

  private pushUndo(): void {
    this.undoStack.push(this.checkpoint());
    if (this.undoStack.length > 12) this.undoStack.shift();
  }

  checkpoint(): LabEngineCheckpoint {
    return {
      journal: structuredClone(this.journal),
      randomState: this.random.state,
      phase: this.phase,
      trialIndex: this.trialIndex,
      compositeQueue: [...this.compositeQueue],
      currentModelId: this.currentModelId,
      currentTweakSide: this.currentTweakSide,
      flown: [...this.flown],
      notes: structuredClone(this.notes),
      telemetry: structuredClone(this.telemetry),
    };
  }

  restore(checkpoint: LabEngineCheckpoint, clearUndo = true): void {
    if (checkpoint.journal.id !== this.journal.id) {
      throw new Error('checkpoint does not belong to this round');
    }
    Object.assign(this.journal, structuredClone(checkpoint.journal));
    this.random.state = checkpoint.randomState;
    this.phase = checkpoint.phase;
    this.trialIndex = checkpoint.trialIndex;
    this.compositeQueue = [...checkpoint.compositeQueue];
    this.currentModelId = checkpoint.currentModelId;
    this.currentTweakSide = checkpoint.currentTweakSide;
    this.flown = [...checkpoint.flown];
    this.notes = structuredClone(checkpoint.notes);
    this.telemetry = structuredClone(checkpoint.telemetry);
    if (clearUndo) this.undoStack = [];
  }

  /** Rebuild a live engine from a persisted checkpoint (page reload resume). */
  static resume(checkpoint: LabEngineCheckpoint): LabEngine {
    const engine = new LabEngine(
      checkpoint.journal.plan,
      checkpoint.journal.modelIds,
      (modelId) => checkpoint.journal.baselines[modelId],
      checkpoint.randomState,
      checkpoint.journal.startedAt,
    );
    engine.restore({ ...structuredClone(checkpoint), journal: structuredClone(checkpoint.journal) });
    return engine;
  }
}
