import type { PhysicsParams } from '../physics/params';
import { DEFAULT_ROUND_TWEAKS, tweakTouchesBattery } from './catalog';
import {
  LabEngine, type LabRoundJournal, type LabRoundPlan, type LabSide, type LabStepView, type LabVerdict,
} from './engine';
import { labApi, type LabServerState, type LabStatus } from './client';
import { NoteRecorder, UtteranceRecorder, type MicState } from './mic';
import { CommandListener } from './speech';
import {
  isNoteEnd, parseAnswerControl, parseLabUtterance, stripTrailingNoteEnd,
  LAB_VOICE_HELP, type LabVoiceCommand,
} from './voice';
import type { LabDevSuggestion } from './plan-validate';

/**
 * Physics Lab: hands-free blind A/B discovery of realistic physics.
 *
 * Blinding rule: while a round is live, the pilot sees only the maneuver and
 * the A/B labels — never the hypothesis, the adjusted knobs, or which side
 * carries the tweak. Strategist reasoning is revealed in the idle panel
 * between rounds, where it can no longer bias a verdict.
 */

export interface LabUiOptions {
  getBaseline: (modelId: string) => PhysicsParams;
  getActiveModelId: () => string;
  getModels: () => ReadonlyArray<{ id: string; label: string }>;
  /** Reset-based switch: disarm, reset to start, load the model. */
  selectModel: (modelId: string) => void;
  canStart: () => string | null;
  applyParams: (params: PhysicsParams, changed: string[]) => void;
  resetFlight: () => void;
  /** Damage/crash off; battery realistic-and-fresh or infinite. Safe to re-call per trial. */
  enterControlledEnvironment: (realisticBattery: boolean) => void;
  restoreControlledEnvironment: () => void;
  onOpen: () => void;
  toast: (message: string, durationMs?: number) => void;
}

interface ActivityEvent {
  at: string;
  message: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, className = '', text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void, className = ''): HTMLButtonElement {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

const verdictLabel = (verdict: LabVerdict): string =>
  verdict === 'same' ? 'no difference' : verdict === 'neither' ? 'neither (both wrong)' : `${verdict} better`;

export class PhysicsLab {
  private readonly options: LabUiOptions;
  private readonly toggle: HTMLButtonElement;
  private readonly hud: HTMLButtonElement;
  private readonly panel: HTMLDivElement;
  private status: LabStatus | null = null;
  private serverState: LabServerState | null = null;
  private engine: LabEngine | null = null;
  private activeSide: LabSide | null = null;
  private pendingModelId: string | null = null;
  private mic: UtteranceRecorder | null = null;
  private commandListener: CommandListener | null = null;
  private noteRecorder: NoteRecorder | null = null;
  private voiceEngine: 'webspeech' | 'whisper' | 'off' = 'off';
  private micState: MicState = 'off';
  private transcribing = 0;
  private noteMode = false;
  private noteBuffer: string[] = [];
  private noteTimeout: ReturnType<typeof setTimeout> | null = null;
  private answerFlow: { questions: string[]; index: number; buffer: string[]; submitted: number } | null = null;
  private activity: ActivityEvent[] = [];
  private devSuggestions: LabDevSuggestion[] = [];
  private unsavedJournal: LabRoundJournal | null = null;
  private planPending = false;
  private noteDraft = '';
  private sessionTelemetry: Partial<Record<LabSide, unknown>> = {};
  private raceSectors: Partial<Record<LabSide, unknown[]>> = {};
  /** Wall-clock spans of when each blind side was live — lets the server
   * attribute streamed blackbox log windows to A or B. */
  private sideSpans: Partial<Record<LabSide, Array<{ from: string; to: string | null }>>> = {};
  private hudPromptTimer: ReturnType<typeof setTimeout> | null = null;
  private hudPromptVisible = false;

  constructor(options: LabUiOptions) {
    this.options = options;
    this.toggle = button('PHYSICS LAB', () => this.open());
    this.toggle.id = 'physics-lab-toggle';
    this.hud = button('', () => this.open());
    this.hud.id = 'physics-lab-hud';
    this.panel = el('div');
    this.panel.id = 'physics-lab-panel';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Physics Lab');
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.panel.classList.contains('open')) this.close();
    });
    document.body.append(this.toggle, this.hud, this.panel);
    this.render();
    void this.boot();
  }

  // ---- lifecycle ----

  private async boot(): Promise<void> {
    try {
      [this.status, this.serverState] = await Promise.all([labApi.status(), labApi.state()]);
    } catch {
      this.status = null;
    }
    this.applyAcceptedForModel(this.options.getActiveModelId());
    this.render();
  }

  get active(): boolean {
    return this.engine !== null;
  }

  private addActivity(message: string): void {
    this.activity = [...this.activity, { at: new Date().toISOString(), message }].slice(-40);
  }

  // ---- accepted-baseline handling (free flight) ----

  private applyAcceptedForModel(modelId: string): void {
    if (this.engine) return;
    const accepted = this.serverState?.accepted[modelId];
    if (accepted) {
      this.options.applyParams(structuredClone(accepted.params), [`lab round ${accepted.round} physics`]);
    }
    this.renderHud();
  }

  private async revertAccepted(modelId: string): Promise<void> {
    try {
      const result = await labApi.revertAccepted(modelId);
      if (this.serverState) this.serverState.accepted = result.accepted;
      if (modelId === this.options.getActiveModelId()) {
        this.options.applyParams(this.options.getBaseline(modelId), ['stock physics restored']);
      }
      this.addActivity(`${modelId}: reverted to stock physics`);
      this.options.toast(`${modelId} reverted to stock physics`, 4000);
      this.render();
    } catch (error) {
      this.options.toast(`revert failed: ${error instanceof Error ? error.message : String(error)}`, 6000);
    }
  }

  // ---- round control ----

  private buildDefaultPlan(round: number): LabRoundPlan {
    return {
      round,
      source: 'default',
      summary: 'Built-in first-round probes across the most feel-defining knobs.',
      trials: DEFAULT_ROUND_TWEAKS.map((tweak, index) => ({ id: `t${index + 1}`, tweak })),
    };
  }

  private startSideFor(view: LabStepView): LabSide {
    return (view.stepNumber + view.modelNumber) % 2 === 0 ? 'B' : 'A';
  }

  private async startRound(): Promise<void> {
    if (this.engine) { this.open(); return; }
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    const round = (this.serverState?.lastCompletedRound ?? 0) + 1;
    const plan = this.serverState?.nextPlan ?? this.buildDefaultPlan(round);
    const modelIds = this.options.getModels().map((model) => model.id);
    try {
      this.engine = new LabEngine(
        { ...plan, round },
        modelIds,
        (modelId) => structuredClone(
          this.serverState?.accepted[modelId]?.params ?? this.options.getBaseline(modelId),
        ) as PhysicsParams,
        Date.now(),
      );
    } catch (error) {
      this.options.toast(`round could not start: ${error instanceof Error ? error.message : String(error)}`, 8000);
      return;
    }
    this.endAnswerFlow(false);
    this.unsavedJournal = null;
    this.activity = [];
    if (this.planPending) {
      this.options.toast(
        `strategist is still thinking — flying the ${plan.source === 'strategist' ? 'previous strategist plan' : 'built-in trials'}; a fresh plan comes at round end`,
        7000,
      );
      this.addActivity('round started while strategist was thinking · late plan will be superseded');
    }
    this.addActivity(`round ${round} started · ${plan.trials.length} trials · ${plan.source} plan`);
    await this.startListening();
    this.applyEnvironmentForStep();
    this.syncToCurrentStep(true);
    void this.persistCheckpoint();
    this.close();
    this.options.toast(
      `round ${round} · ${plan.trials.length} blind trials × ${modelIds.length} models · say "${'switch'}" or press Space`,
      7000,
    );
    this.render();
  }

  private async resumeRound(): Promise<void> {
    const checkpoint = this.serverState?.checkpoint;
    if (!checkpoint || this.engine) return;
    const block = this.options.canStart();
    if (block) { this.options.toast(block, 5000); return; }
    try {
      this.engine = LabEngine.resume(structuredClone(checkpoint));
    } catch (error) {
      this.options.toast(`resume failed: ${error instanceof Error ? error.message : String(error)}`, 7000);
      return;
    }
    this.addActivity(`round ${this.engine.journal.round} resumed`);
    await this.startListening();
    this.applyEnvironmentForStep();
    this.syncToCurrentStep(true);
    this.close();
    this.render();
  }

  private endRound(discard: boolean): void {
    if (!this.engine) return;
    if (discard) this.addActivity('round abandoned · verdicts discarded');
    this.engine = null;
    this.activeSide = null;
    this.pendingModelId = null;
    this.sessionTelemetry = {};
    this.raceSectors = {};
    this.sideSpans = {};
    this.stopListening();
    this.options.restoreControlledEnvironment();
    this.applyAcceptedForModel(this.options.getActiveModelId());
    if (!this.serverState?.accepted[this.options.getActiveModelId()]) {
      this.options.applyParams(this.options.getBaseline(this.options.getActiveModelId()), ['baseline restored']);
    }
    this.options.resetFlight();
    void labApi.saveCheckpoint(null);
    this.render();
  }

  private async finishRound(): Promise<void> {
    if (!this.engine?.done) return;
    const journal = this.engine.journal;
    const likedByModel = journal.modelIds
      .map((id) => `${id}: ${journal.accepted[id]?.source === 'composite' ? 'new physics accepted' : 'baseline kept'}`)
      .join(' · ');
    this.addActivity(`round ${journal.round} complete · ${likedByModel}`);
    try {
      await labApi.saveJournal(structuredClone(journal));
      this.unsavedJournal = null;
      this.serverState = await labApi.state();
    } catch (error) {
      this.unsavedJournal = structuredClone(journal);
      this.options.toast(`journal not saved yet: ${error instanceof Error ? error.message : String(error)}`, 8000);
    }
    this.engine = null;
    this.activeSide = null;
    this.stopListening();
    this.options.restoreControlledEnvironment();
    this.applyAcceptedForModel(this.options.getActiveModelId());
    this.options.resetFlight();
    this.options.toast(`round ${journal.round} complete · ${likedByModel}`, 9000);
    this.render();
    if (!this.unsavedJournal) void this.requestNextPlan(journal.round + 1);
  }

  private async retrySaveJournal(): Promise<void> {
    if (!this.unsavedJournal) return;
    try {
      await labApi.saveJournal(this.unsavedJournal);
      const round = this.unsavedJournal.round;
      this.unsavedJournal = null;
      this.serverState = await labApi.state();
      this.applyAcceptedForModel(this.options.getActiveModelId());
      this.render();
      void this.requestNextPlan(round + 1);
    } catch (error) {
      this.options.toast(`journal save failed again: ${error instanceof Error ? error.message : String(error)}`, 8000);
    }
  }

  private async requestNextPlan(round: number): Promise<void> {
    if (!this.status?.strategist || this.planPending) return;
    this.planPending = true;
    this.render();
    this.options.toast(`strategist (${this.status.strategistModel}) is designing round ${round}…`, 6000);
    try {
      const result = await labApi.requestPlan(this.options.getModels().map((model) => model.id), round);
      if (this.serverState) {
        this.serverState.nextPlan = result.plan;
        this.serverState.nextPlanMeta = result.meta;
      }
      this.devSuggestions = result.devSuggestions;
      if (this.engine) {
        this.addActivity('strategist plan arrived mid-round · it will be refreshed with this round\'s results');
      } else {
        this.addActivity(`strategist plan ready · ${result.plan.trials.length} trials for round ${round}`);
        this.options.toast(`strategist plan ready · round ${round} has ${result.plan.trials.length} trials`, 7000);
      }
    } catch (error) {
      this.addActivity('strategist unavailable · next round will use safe defaults');
      this.options.toast(
        `strategist unavailable: ${error instanceof Error ? error.message : String(error)}`, 8000,
      );
    }
    this.planPending = false;
    this.render();
  }

  private async persistCheckpoint(): Promise<void> {
    if (!this.engine || this.engine.done) return;
    try {
      await labApi.saveCheckpoint(this.engine.checkpoint());
    } catch { /* resumable state is best-effort */ }
  }

  // ---- step navigation ----

  private applyEnvironmentForStep(): void {
    if (!this.engine) return;
    const view = this.engine.view();
    const trial = view.phase === 'trial' ? this.engine.journal.trials[view.stepNumber - 1] : null;
    this.options.enterControlledEnvironment(trial ? tweakTouchesBattery(trial.trial.tweak) : false);
  }

  /** Align aircraft + physics with the engine's current step. */
  private syncToCurrentStep(announceManeuver: boolean): void {
    if (!this.engine) return;
    const view = this.engine.view();
    this.sessionTelemetry = {};
    this.raceSectors = {};
    this.sideSpans = {};
    if (view.modelId !== this.options.getActiveModelId()) {
      this.pendingModelId = view.modelId;
      this.activeSide = null;
      this.options.selectModel(view.modelId);
      return;
    }
    this.loadSide(this.startSideFor(view), false);
    if (announceManeuver) this.showManeuver();
  }

  aircraftApplied(modelId: string): void {
    if (!this.engine) {
      this.applyAcceptedForModel(modelId);
      return;
    }
    if (this.pendingModelId !== modelId) return;
    this.pendingModelId = null;
    const view = this.engine.view();
    this.loadSide(this.startSideFor(view), false);
    this.showManeuver();
  }

  private loadSide(side: LabSide, preserveFlight: boolean): void {
    if (!this.engine) return;
    const view = this.engine.view();
    const params = this.engine.paramsFor(side, view.modelId);
    this.closeOpenSpans();
    (this.sideSpans[side] ??= []).push({ from: new Date().toISOString(), to: null });
    this.activeSide = side;
    this.engine.markFlown(side);
    this.pushTelemetry();
    this.options.applyParams(params, [`blind ${side}`]);
    if (!preserveFlight) this.options.resetFlight();
    this.renderHud();
  }

  toggleSide(): void {
    if (!this.engine) {
      this.options.toast('start a Physics Lab round before A/B switching', 4000);
      return;
    }
    if (this.pendingModelId) return;
    const next: LabSide = this.activeSide === 'A' ? 'B' : 'A';
    this.loadSide(next, true);
    this.options.toast(`flying ${next} · live switch`, 2200);
  }

  nextModel(): void {
    if (!this.engine) {
      this.options.toast('start a Physics Lab round before cycling models', 4000);
      return;
    }
    if (this.pendingModelId) return;
    const next = this.engine.nextModelId();
    if (!next) {
      this.options.toast('this trial runs on a single model', 3500);
      return;
    }
    this.flushOpenNote();
    this.engine.switchModel(next);
    this.pendingModelId = next;
    this.activeSide = null;
    this.sessionTelemetry = {};
    this.raceSectors = {};
    this.sideSpans = {};
    const label = this.options.getModels().find((model) => model.id === next)?.label ?? next;
    this.options.selectModel(next);
    this.options.toast(`switching to ${label} · reset to start · disarmed`, 4500);
  }

  private verdict(verdict: LabVerdict): void {
    if (!this.engine || this.pendingModelId) return;
    if (!this.engine.bothFlown) {
      this.options.toast('fly both A and B on this model before a verdict', 4500);
      return;
    }
    const previous = this.engine.view();
    this.flushOpenNote();
    this.closeOpenSpans();
    this.pushTelemetry();
    this.flushNoteDraft();
    this.engine.verdict(verdict);
    this.addActivity(`${previous.modelId} · ${previous.phase === 'composite' ? 'combined' : `trial ${previous.stepNumber}`}: ${verdictLabel(verdict)}`);
    this.options.toast(`recorded: ${verdictLabel(verdict)} on ${previous.modelId}`, 3500);
    this.afterAdvance(previous);
  }

  private nextTest(): void {
    if (!this.engine || this.pendingModelId) return;
    const previous = this.engine.view();
    this.flushOpenNote();
    this.flushNoteDraft();
    this.engine.skipRemainingModels();
    this.addActivity(`${previous.phase === 'composite' ? 'combined' : `trial ${previous.stepNumber}`}: remaining models skipped`);
    this.afterAdvance(previous);
  }

  private afterAdvance(previous: LabStepView): void {
    if (!this.engine) return;
    if (this.engine.done) {
      void this.finishRound();
      return;
    }
    const view = this.engine.view();
    void this.persistCheckpoint();
    const newStep = view.phase !== previous.phase || view.stepNumber !== previous.stepNumber;
    if (newStep) {
      this.applyEnvironmentForStep();
      if (view.phase === 'composite') {
        this.options.toast(`all trials done · combined validation ${view.stepNumber}/${view.stepCount}`, 6000);
      }
    }
    this.syncToCurrentStep(newStep);
    this.render();
  }

  private undo(): void {
    if (!this.engine || this.engine.done) {
      this.options.toast('nothing to undo', 3000);
      return;
    }
    if (!this.engine.undo()) {
      this.options.toast('nothing to undo', 3000);
      return;
    }
    this.addActivity('last action undone');
    this.applyEnvironmentForStep();
    this.syncToCurrentStep(false);
    void this.persistCheckpoint();
    this.options.toast('undone · comparison restored', 4000);
    this.render();
  }

  private showManeuver(): void {
    if (!this.engine) return;
    this.hudPromptVisible = true;
    if (this.hudPromptTimer) clearTimeout(this.hudPromptTimer);
    this.hudPromptTimer = setTimeout(() => {
      this.hudPromptVisible = false;
      this.hudPromptTimer = null;
      this.renderHud();
    }, 7000);
    this.renderHud();
  }

  // ---- telemetry ----

  recordTelemetry(summary: unknown): void {
    if (!this.engine || !this.activeSide) return;
    this.sessionTelemetry[this.activeSide] = structuredClone(summary);
    this.pushTelemetry();
  }

  recordRaceMetric(metric: unknown): void {
    if (!this.engine || !this.activeSide) return;
    const sectors = this.raceSectors[this.activeSide] ?? [];
    this.raceSectors[this.activeSide] = [...sectors, structuredClone(metric)].slice(-100);
    this.pushTelemetry();
  }

  private pushTelemetry(): void {
    if (!this.engine) return;
    const now = new Date().toISOString();
    for (const side of ['A', 'B'] as LabSide[]) {
      const spans = this.sideSpans[side];
      if (!spans?.length) continue;
      this.engine.recordTelemetry(side, {
        session: this.sessionTelemetry[side],
        raceSectors: this.raceSectors[side] ?? [],
        flightSpans: spans.map((span) => ({ from: span.from, to: span.to ?? now })),
      });
    }
  }

  private closeOpenSpans(): void {
    const now = new Date().toISOString();
    for (const spans of Object.values(this.sideSpans)) {
      const open = spans?.find((span) => span.to === null);
      if (open) open.to = now;
    }
  }

  // ---- voice ----

  /**
   * Two engines, picked at round start:
   * - 'webspeech' (preferred): the browser's streaming recognizer parses
   *   commands within ~a second. Notes are recorded as one audio clip and
   *   attached from the streaming text instantly; the clip is transcribed
   *   locally in the background for the archive.
   * - 'whisper' (fallback): the original VAD-chunked record → MacWhisper loop,
   *   used when Web Speech is unavailable or forced via
   *   localStorage 'fpvsim-lab-voice-engine' = 'whisper'.
   */
  private async startListening(): Promise<void> {
    const forced = localStorage.getItem('fpvsim-lab-voice-engine');
    if (forced !== 'whisper' && CommandListener.available()) {
      this.commandListener = new CommandListener({
        onFinal: (transcript) => this.handleCommandPhrase(transcript),
        onState: (listening) => {
          if (this.voiceEngine !== 'webspeech') return;
          if (this.micState !== 'paused') this.micState = listening ? 'idle' : 'off';
          this.renderHud();
        },
        onFatal: (message) => {
          this.commandListener = null;
          this.voiceEngine = 'off';
          this.options.toast(`${message} · trying local transcription instead`, 6000);
          void this.startWhisperLoop();
        },
      });
      try {
        this.commandListener.start();
        this.voiceEngine = 'webspeech';
        return;
      } catch {
        this.commandListener = null;
      }
    }
    await this.startWhisperLoop();
  }

  private async startWhisperLoop(): Promise<void> {
    if (!this.status?.transcriber) {
      this.voiceEngine = 'off';
      this.options.toast('voice unavailable (no Web Speech, no MacWhisper) · buttons still work', 6000);
      return;
    }
    this.mic ??= new UtteranceRecorder({
      onUtterance: (blob) => { void this.handleUtterance(blob); },
      onState: (state) => { this.micState = state; this.renderHud(); },
      silenceMs: 800,
    });
    try {
      await this.mic.start();
      this.voiceEngine = 'whisper';
    } catch (error) {
      this.voiceEngine = 'off';
      this.options.toast(
        `microphone unavailable: ${error instanceof Error ? error.message : String(error)} · voice off`, 7000,
      );
    }
  }

  private stopListening(): void {
    this.flushOpenNote();
    this.commandListener?.stop();
    this.commandListener = null;
    this.mic?.dispose();
    this.mic = null;
    this.noteRecorder?.dispose();
    this.noteRecorder = null;
    this.micState = 'off';
    this.voiceEngine = 'off';
  }

  private pauseListening(): void {
    if (this.voiceEngine === 'webspeech') this.commandListener?.stop();
    else this.mic?.pause();
    this.micState = 'paused';
    this.options.toast('listening paused · resume from the panel', 5000);
    this.renderHud();
  }

  private resumeListening(): void {
    if (this.micState !== 'paused') return;
    this.micState = 'idle';
    if (this.voiceEngine === 'webspeech') this.commandListener?.start();
    else this.mic?.resume();
    this.renderHud();
  }

  /** Web Speech path: streaming final phrases arrive here. */
  private handleCommandPhrase(transcript: string): void {
    if (this.answerFlow) {
      this.handleAnswerPhrase(transcript);
      return;
    }
    if (this.noteMode) {
      if (isNoteEnd(transcript) || parseLabUtterance(transcript)?.kind === 'note-end') {
        void this.closeNote(true);
      } else {
        this.noteBuffer.push(transcript);
        this.armNoteTimeout();
        this.renderHud();
      }
      return;
    }
    const command = parseLabUtterance(transcript);
    if (command) {
      this.addActivity(`voice: “${transcript}” → ${command.kind}`);
      this.runVoiceCommand(command);
    } else {
      this.addActivity(`ignored (not a command): “${transcript.slice(0, 70)}”`);
      this.options.toast('not a command · say “take note” to dictate a note', 2500);
    }
    if (this.panel.classList.contains('open')) this.render();
  }

  /** MacWhisper fallback path: one VAD-chunked utterance at a time. */
  private async handleUtterance(blob: Blob): Promise<void> {
    this.transcribing += 1;
    this.renderHud();
    try {
      const transcript = await labApi.transcribe(blob);
      if (this.answerFlow) {
        this.handleAnswerPhrase(transcript);
        return;
      }
      if (this.noteMode) {
        if (isNoteEnd(transcript)) {
          void this.closeNote(true);
          return;
        }
        // "…felt mushy, end note" often arrives as ONE utterance — detect the
        // trailing close phrase, keep the content, and close immediately.
        const stripped = stripTrailingNoteEnd(transcript);
        if (stripped !== transcript.trimEnd()) {
          if (stripped) this.noteBuffer.push(stripped);
          void this.closeNote(true);
        } else {
          this.noteBuffer.push(transcript);
          this.armNoteTimeout();
          this.addActivity(`note +“${transcript.slice(0, 70)}”`);
          this.options.toast('added to note · say “end note” to save', 2500);
        }
        return;
      }
      const command = parseLabUtterance(transcript);
      if (command) {
        this.addActivity(`voice: “${transcript}” → ${command.kind}`);
        this.runVoiceCommand(command);
      } else {
        this.addActivity(`ignored (not a command): “${transcript.slice(0, 70)}”`);
        this.options.toast('not a command · say “take note” to dictate a note', 3000);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/empty/i.test(message)) this.options.toast(`voice transcription failed: ${message}`, 6000);
    } finally {
      this.transcribing = Math.max(0, this.transcribing - 1);
      this.renderHud();
      if (this.panel.classList.contains('open')) this.render();
    }
  }

  private beginNoteMode(): void {
    if (!this.engine) {
      this.options.toast('start a round before taking a note', 4000);
      return;
    }
    if (this.noteMode) return;
    this.noteMode = true;
    this.noteBuffer = [];
    this.armNoteTimeout();
    if (this.voiceEngine === 'webspeech') {
      this.noteRecorder ??= new NoteRecorder();
      // Streaming text is the primary note source; the clip is the archive.
      void this.noteRecorder.start().catch(() => undefined);
    }
    this.addActivity('note mode opened');
    this.options.toast('taking a note · speak freely · say “end note” to save', 6000);
    this.renderHud();
  }

  /** Explicit close ("end note" or timeout): save stream text, archive audio. */
  private async closeNote(save: boolean): Promise<void> {
    if (!this.noteMode) return;
    if (this.noteTimeout) clearTimeout(this.noteTimeout);
    this.noteTimeout = null;
    this.noteMode = false;
    const parts = this.noteBuffer;
    this.noteBuffer = [];
    let text = stripTrailingNoteEnd(parts.join(' ').trim());
    const clip = this.noteRecorder ? await this.noteRecorder.stop() : null;
    if (!save) {
      if (text) this.addActivity(`note discarded on timeout: ${text.slice(0, 70)}`);
      this.renderHud();
      return;
    }
    if (clip && this.status?.transcriber) {
      if (text) {
        // Stream text already attached below; archive audio + local transcript.
        void labApi.transcribe(clip).catch(() => undefined);
      } else {
        // Recognition missed the dictation — fall back to the local transcript.
        try {
          text = stripTrailingNoteEnd(await labApi.transcribe(clip));
        } catch { /* nothing recoverable */ }
      }
    }
    if (text && this.engine) {
      this.engine.addNote(this.activeSide ?? 'comparison', text);
      this.addActivity(`note saved (${this.activeSide ?? 'general'}): ${text.slice(0, 70)}`);
      this.options.toast('note saved', 3000);
    } else if (save) {
      this.options.toast('note was empty · say “take note” to retry', 4000);
    }
    this.renderHud();
    if (this.panel.classList.contains('open')) this.render();
  }

  /**
   * Synchronous flush before verdicts, skips, and model switches: the note
   * must attach to the comparison it was spoken during, so we save the
   * streaming text immediately and let the audio archive in the background.
   */
  private flushOpenNote(): void {
    if (!this.noteMode) return;
    if (this.noteTimeout) clearTimeout(this.noteTimeout);
    this.noteTimeout = null;
    this.noteMode = false;
    const text = stripTrailingNoteEnd(this.noteBuffer.join(' ').trim());
    this.noteBuffer = [];
    const recorder = this.noteRecorder;
    if (recorder) {
      void recorder.stop().then((clip) => {
        if (clip && this.status?.transcriber) void labApi.transcribe(clip).catch(() => undefined);
      });
    }
    if (text && this.engine) {
      this.engine.addNote(this.activeSide ?? 'comparison', text);
      this.addActivity(`note saved (${this.activeSide ?? 'general'}): ${text.slice(0, 70)}`);
    }
    this.renderHud();
  }

  private armNoteTimeout(): void {
    if (this.noteTimeout) clearTimeout(this.noteTimeout);
    // A stuck note mode would silently eat commands; save what we have and
    // fall back to the command channel after prolonged silence.
    this.noteTimeout = setTimeout(() => {
      this.noteTimeout = null;
      void this.closeNote(this.noteBuffer.length > 0);
    }, 45_000);
  }

  private runVoiceCommand(command: LabVoiceCommand): void {
    switch (command.kind) {
      case 'toggle': this.toggleSide(); break;
      case 'next-model': this.nextModel(); break;
      case 'next-test': this.nextTest(); break;
      case 'verdict': this.verdict(command.verdict); break;
      case 'undo': this.undo(); break;
      case 'pause': this.pauseListening(); break;
      case 'resume': this.resumeListening(); break;
      case 'maneuver': this.showManeuver(); break;
      case 'note-start': this.beginNoteMode(); break;
      case 'note-end': void this.closeNote(true); break;
    }
  }

  private flushNoteDraft(): void {
    const draft = this.noteDraft.trim();
    if (draft && this.engine) {
      this.engine.addNote(this.activeSide ?? 'comparison', draft);
      this.addActivity(`typed note: ${draft.slice(0, 80)}`);
    }
    this.noteDraft = '';
  }


  // ---- strategist question flow ----

  private unansweredQuestions(): string[] {
    const questions = this.serverState?.nextPlan?.questionsForPilot ?? [];
    const answered = new Set((this.serverState?.pilotAnswers ?? []).map((entry) => entry.question));
    return questions.filter((question) => !answered.has(question));
  }

  private beginAnswerFlow(): void {
    const questions = this.unansweredQuestions();
    if (!questions.length || this.engine) return;
    this.answerFlow = { questions, index: 0, buffer: [], submitted: 0 };
    if (this.voiceEngine === 'off') void this.startListening();
    this.addActivity(`answering ${questions.length} strategist question${questions.length === 1 ? '' : 's'}`);
    this.options.toast('dictate your answer · say “submit” to save it · “skip” / “cancel” also work', 7000);
    this.render();
  }

  private handleAnswerPhrase(transcript: string): void {
    const flow = this.answerFlow;
    if (!flow) return;
    const control = parseAnswerControl(transcript);
    if (control === 'submit') {
      void this.submitCurrentAnswer();
    } else if (control === 'skip') {
      this.addActivity(`question skipped: ${flow.questions[flow.index].slice(0, 60)}`);
      this.advanceAnswerFlow();
    } else if (control === 'cancel') {
      this.endAnswerFlow(false);
      this.options.toast('question flow cancelled', 3500);
    } else {
      flow.buffer.push(transcript);
      this.render();
    }
  }

  private async submitCurrentAnswer(): Promise<void> {
    const flow = this.answerFlow;
    if (!flow) return;
    const answer = flow.buffer.join(' ').trim();
    if (!answer) {
      this.options.toast('say your answer first, then “submit”', 4000);
      return;
    }
    const question = flow.questions[flow.index];
    const round = this.serverState?.nextPlan?.round ?? 0;
    try {
      const result = await labApi.submitAnswer(round, question, answer);
      if (this.serverState) this.serverState.pilotAnswers = result.pilotAnswers;
      flow.submitted += 1;
      this.addActivity(`answer saved: ${answer.slice(0, 70)}`);
      this.options.toast('answer saved', 2500);
      this.advanceAnswerFlow();
    } catch (error) {
      this.options.toast(`answer not saved: ${error instanceof Error ? error.message : String(error)}`, 6000);
    }
  }

  private advanceAnswerFlow(): void {
    const flow = this.answerFlow;
    if (!flow) return;
    flow.buffer = [];
    flow.index += 1;
    if (flow.index < flow.questions.length) {
      this.render();
      return;
    }
    this.endAnswerFlow(flow.submitted > 0);
  }

  /** Close the flow; with answers in hand, have the strategist re-plan the
   * pending round so they actually shape the next trials. */
  private endAnswerFlow(replan: boolean): void {
    const round = this.serverState?.nextPlan?.round;
    this.answerFlow = null;
    if (!this.engine) this.stopListening();
    this.render();
    if (replan && round && this.status?.strategist) {
      this.options.toast('answers saved · strategist is re-planning the round with them', 6000);
      void this.requestNextPlan(round);
    }
  }

  private renderAnswerFlow(): HTMLElement {
    const flow = this.answerFlow!;
    const root = el('div');
    root.append(el('div', 'lab-question',
      `STRATEGIST QUESTION ${flow.index + 1} OF ${flow.questions.length}`));
    const card = el('div', 'lab-maneuver');
    card.append(el('b', '', 'THE STRATEGIST ASKS'), document.createTextNode(flow.questions[flow.index]));
    root.append(card);
    const field = el('label', 'lab-field',
      this.voiceEngine !== 'off'
        ? 'YOUR ANSWER · dictate, then say “submit” (or “skip” / “cancel”)'
        : 'YOUR ANSWER (voice unavailable — type it)');
    const textarea = el('textarea');
    textarea.value = flow.buffer.join(' ');
    textarea.placeholder = 'Answer in plain feel language…';
    textarea.addEventListener('input', () => { flow.buffer = [textarea.value]; });
    field.append(textarea);
    root.append(field);
    const actions = el('div', 'lab-votes');
    actions.append(
      button('SUBMIT', () => { void this.submitCurrentAnswer(); }),
      button('SKIP', () => { this.addActivity('question skipped'); this.advanceAnswerFlow(); }),
      button('CANCEL', () => { this.endAnswerFlow(false); }),
    );
    root.append(actions);
    root.append(el('div', 'lab-question',
      this.micState === 'idle' ? 'listening…' : this.micState === 'paused' ? 'mic paused' : ''));
    return root;
  }

  // ---- rendering ----

  open(): void {
    this.options.onOpen();
    this.panel.classList.add('open');
    this.render();
  }

  close(): void {
    this.panel.classList.remove('open');
  }

  private modelLabel(id: string): string {
    return this.options.getModels().find((model) => model.id === id)?.label ?? id;
  }

  private renderHud(): void {
    if (!this.engine) {
      const accepted = this.serverState?.accepted[this.options.getActiveModelId()];
      if (accepted || this.planPending) {
        const rows: HTMLElement[] = [];
        if (accepted) rows.push(el('span', 'lab-hud-heading', `LAB PHYSICS · ROUND ${accepted.round}`));
        if (this.planPending) rows.push(el('span', 'lab-hud-controls lab-thinking', 'STRATEGIST THINKING'));
        else rows.push(el('span', 'lab-hud-controls', 'accepted physics active · click to open the lab'));
        this.hud.replaceChildren(...rows);
        this.hud.classList.add('open');
      } else {
        this.hud.classList.remove('open');
      }
      return;
    }
    const view = this.engine.view();
    const phase = view.phase === 'composite'
      ? `COMBINED ${view.stepNumber}/${view.stepCount}`
      : `TRIAL ${view.stepNumber}/${view.stepCount}`;
    const mic = this.noteMode
      ? `MIC ✎ NOTE (${this.noteBuffer.length} part${this.noteBuffer.length === 1 ? '' : 's'}) · say “end note” to save`
      : this.micState === 'paused' ? 'MIC ∅ paused'
        : this.voiceEngine === 'webspeech'
          ? (this.micState === 'idle' ? 'MIC ⚡ commands' : 'MIC …')
          : this.voiceEngine === 'whisper'
            ? (this.transcribing ? 'MIC ◌ transcribing'
              : this.micState === 'hearing' ? 'MIC ● hearing'
                : this.micState === 'idle' ? 'MIC ○ commands' : 'MIC …')
            : 'MIC OFF';
    const heading = el('span', 'lab-hud-heading',
      `R${view.round} · ${phase} · ${this.modelLabel(view.modelId).toUpperCase()} (${view.modelNumber}/${view.modelCount})`);
    const focus = el('span', 'lab-hud-focus',
      this.pendingModelId ? `SWITCHING MODEL…` : `FLYING ${this.activeSide ?? '—'} · flown: ${view.flown.join(' ') || 'none'}`);
    const prompt = el('span', `lab-hud-prompt${this.hudPromptVisible ? ' visible' : ''}`, `TRY · ${view.maneuver}`);
    const controls = el('span', 'lab-hud-controls',
      `${mic} · SPACE/RADIO switch A/B · M next drone · ${LAB_VOICE_HELP}`);
    this.hud.replaceChildren(heading, focus, prompt, controls);
    this.hud.classList.add('open');
  }

  private render(): void {
    this.renderHud();
    this.panel.replaceChildren(this.engine ? this.renderActivePanel() : this.renderIdlePanel());
  }

  private renderHead(title: string, subtitle: string): HTMLElement {
    const head = el('div', 'lab-head');
    const left = el('div');
    left.append(el('b', '', title), el('span', '', subtitle));
    const close = button('×', () => this.close());
    close.id = 'lab-close';
    close.setAttribute('aria-label', 'Close Physics Lab');
    head.append(left, close);
    return head;
  }

  private renderActivity(): HTMLElement {
    const list = el('div', 'lab-activity');
    for (const event of [...this.activity].reverse().slice(0, 12)) {
      list.append(el('div', '', `${event.at.slice(11, 19)} · ${event.message}`));
    }
    return list;
  }

  private renderIdlePanel(): HTMLElement {
    const root = el('div');
    root.append(this.renderHead('PHYSICS LAB', 'blind A/B physics discovery'));

    const status = el('div', `lab-status${this.status?.transcriber && this.status.strategist ? ' ready' : ''}`);
    status.append(
      el('b', '', this.status
        ? `voice ${this.status.transcriber ? 'ready' : 'missing (MacWhisper)'} · strategist ${this.status.strategist ? `${this.status.strategist} · ${this.status.strategistModel}` : 'missing'}`
        : 'lab bridge unavailable (dev server only)'),
      el('span', '', 'Each trial: baseline vs one sealed tweak, flown on every model. Space/radio switches A/B live. M jumps to the next model (reset, disarmed). Verdicts by voice or buttons.'),
    );
    root.append(status);

    if (this.unsavedJournal) {
      root.append(button(`RETRY SAVING ROUND ${this.unsavedJournal.round} JOURNAL`, () => { void this.retrySaveJournal(); }, 'lab-primary'));
    }

    const nextRound = (this.serverState?.lastCompletedRound ?? 0) + 1;
    const plan = this.serverState?.nextPlan;
    if (this.serverState?.checkpoint) {
      root.append(button(
        `RESUME ROUND ${(this.serverState.checkpoint.journal as LabRoundJournal | undefined)?.round ?? ''}`.trim(),
        () => { void this.resumeRound(); }, 'lab-primary',
      ));
    }
    root.append(button(
      plan
        ? `START ROUND ${nextRound} · ${plan.trials.length} STRATEGIST TRIALS`
        : `START ROUND ${nextRound} · DEFAULT TRIALS`,
      () => { void this.startRound(); }, 'lab-primary',
    ));

    if (this.answerFlow) {
      root.append(this.renderAnswerFlow());
      return root;
    }
    if (plan) {
      const card = el('div', 'lab-interpretation');
      card.append(el('b', '', `strategist plan · ${this.serverState?.nextPlanMeta?.model ?? ''}`));
      card.append(el('div', '', plan.summary ?? ''));
      const unanswered = this.unansweredQuestions();
      if (unanswered.length) {
        card.append(button(
          `ANSWER ${unanswered.length} STRATEGIST QUESTION${unanswered.length === 1 ? '' : 'S'} · VOICE OR TYPE`,
          () => this.beginAnswerFlow(), 'lab-primary',
        ));
      } else {
        for (const question of plan.questionsForPilot ?? []) card.append(el('div', '', `✓ ${question}`));
      }
      root.append(card);
    } else if (this.status?.strategist && !this.planPending) {
      const actions = el('div', 'lab-note-actions');
      actions.append(button('ASK STRATEGIST FOR A PLAN', () => { void this.requestNextPlan(nextRound); }));
      root.append(actions);
    }
    if (this.planPending) {
      root.append(el('div', 'lab-question lab-thinking',
        `strategist (${this.status?.strategistModel ?? 'AI'}) is designing the next round`));
    }

    if (this.devSuggestions.length) {
      const card = el('div', 'lab-interpretation');
      card.append(el('b', '', 'strategist suggestions for the developer'));
      for (const suggestion of this.devSuggestions.slice(0, 4)) {
        card.append(el('div', '', `• ${suggestion.proposal}`));
      }
      root.append(card);
    }

    const accepted = Object.entries(this.serverState?.accepted ?? {});
    if (accepted.length) {
      const card = el('div', 'lab-maneuver');
      card.append(el('b', '', 'ACCEPTED PHYSICS (applied in free flight)'));
      for (const [modelId, entry] of accepted) {
        const row = el('div', 'lab-note-actions');
        row.append(
          el('span', '', `${this.modelLabel(modelId)} · round ${entry.round}`),
          button('revert to stock', () => { void this.revertAccepted(modelId); }),
        );
        card.append(row);
      }
      root.append(card);
    }

    root.append(this.renderActivity());
    return root;
  }

  private renderActivePanel(): HTMLElement {
    const engine = this.engine!;
    const view = engine.view();
    const root = el('div');
    root.append(this.renderHead(
      view.phase === 'composite' ? 'COMBINED VALIDATION' : `TRIAL ${view.stepNumber} OF ${view.stepCount}`,
      `round ${view.round} · ${this.modelLabel(view.modelId)} (${view.modelNumber}/${view.modelCount})`,
    ));
    root.append(el('div', 'lab-question', view.phase === 'composite'
      ? 'A/B = everything this model liked vs the physics it started the round with.'
      : 'One side is baseline, one carries a sealed tweak. Which feels more like a real quad?'));
    const maneuver = el('div', 'lab-maneuver');
    maneuver.append(el('b', '', 'FLY THE SAME TEST ON BOTH'), document.createTextNode(view.maneuver));
    root.append(maneuver);

    const candidates = el('div', 'lab-candidates');
    for (const side of ['A', 'B'] as const) {
      const flown = view.flown.includes(side);
      const node = button('', () => this.loadSide(side, true), flown ? 'flown' : '');
      node.append(el('b', '', side), el('span', '', this.activeSide === side ? 'FLYING' : flown ? 'FLOWN' : 'LOAD'));
      candidates.append(node);
    }
    root.append(candidates);

    const votes = el('div', 'lab-votes');
    votes.append(
      button('A BETTER', () => this.verdict('A')),
      button('B BETTER', () => this.verdict('B')),
      button('SAME', () => this.verdict('same')),
      button('NEITHER', () => this.verdict('neither')),
    );
    root.append(votes);

    const nav = el('div', 'lab-note-actions');
    nav.append(
      button(`M · NEXT DRONE (${view.pendingModels.length - 1 > 0 ? `${view.pendingModels.length - 1} waiting` : 'wraps'})`, () => this.nextModel()),
      button('NEXT TEST · SKIP REMAINING MODELS', () => this.nextTest()),
      button('UNDO', () => this.undo()),
    );
    root.append(nav);

    const noteField = el('label', 'lab-field', 'PILOT NOTE (say “take note” … “end note” to dictate)');
    const textarea = el('textarea');
    textarea.value = this.noteDraft;
    textarea.placeholder = 'Optional typed note — tagged to the side you are flying…';
    textarea.addEventListener('input', () => { this.noteDraft = textarea.value; });
    noteField.append(textarea);
    root.append(noteField);

    const micRow = el('div', 'lab-note-actions');
    if (this.voiceEngine !== 'off') {
      const engineLabel = this.voiceEngine === 'webspeech' ? 'web speech (streaming)' : 'MacWhisper (local)';
      micRow.append(
        el('span', '', this.micState === 'paused' ? `paused · ${engineLabel}` : `listening · ${engineLabel}`),
        this.micState === 'paused'
          ? button('RESUME LISTENING', () => { this.resumeListening(); this.render(); })
          : button('PAUSE LISTENING', () => { this.pauseListening(); this.render(); }),
      );
    } else {
      micRow.append(el('span', '', 'voice off · buttons only'));
    }
    root.append(micRow);

    const foot = el('div', 'lab-foot');
    foot.append(button('END ROUND · DISCARD REMAINING', () => this.endRound(true)));
    root.append(foot);
    root.append(this.renderActivity());
    return root;
  }
}
